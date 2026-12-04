import { ClockSync } from '../../shared/clock.js';
import {
  CLOSE_REPLACED,
  WS_PATH,
  type ClientMessage,
  type Role,
  type ServerMessage,
} from '../../shared/protocol.js';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'replaced' | 'closed';

export interface RealtimeOptions {
  role: Role;
  clientId: string;
  onMessage: (msg: ServerMessage) => void;
  onConnectionChange?: (state: ConnectionState) => void;
  onClockSample?: () => void;
}

const PING_INTERVAL_MS = 3_000;
/**
 * A ping that gets no message back for this long means the socket is dead even
 * if it still says OPEN. Measured from the unanswered ping, not from the last
 * message, because background tabs may only run timers once a minute.
 */
const WATCHDOG_MS = 10_000;
const BACKOFF_BASE_MS = 250;
const BACKOFF_MAX_MS = 5_000;

/**
 * The realtime server. Same origin by default (local dev, or the Node server
 * serving the built app); VITE_WS_URL points a statically hosted frontend
 * (GitHub Pages) at a separately hosted server.
 */
export function wsUrl(): string {
  const override = import.meta.env.VITE_WS_URL as string | undefined;
  if (override) return override;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${WS_PATH}`;
}

/** HTTP origin of the realtime server, for /api/health and /api/state. */
export function serverHttpOrigin(): string {
  const url = new URL(wsUrl());
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  return url.origin;
}

/**
 * A WebSocket that keeps itself alive: exponential backoff with jitter on
 * reconnect, an application-level watchdog for half-open sockets, immediate
 * retry when the browser comes back online or the tab becomes visible, and a
 * continuously refreshed clock offset to the server.
 *
 * Hosts restart, proxies drop idle sockets and free instances sleep, so
 * reconnecting is routine, not exceptional: callers keep working from the last
 * known state and clock offset while disconnected.
 */
export class RealtimeClient {
  readonly clock = new ClockSync();
  connection: ConnectionState = 'connecting';
  /** Times the socket has been (re)established. */
  connectCount = 0;

  private ws: WebSocket | null = null;
  private attempt = 0;
  private unansweredPingSince = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private burstTimers: number[] = [];
  private stopped = false;

  constructor(private readonly opts: RealtimeOptions) {}

  start() {
    this.stopped = false;
    window.addEventListener('online', this.retryNow);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.pingTimer = window.setInterval(() => this.tick(), PING_INTERVAL_MS);
    this.connect();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener('online', this.retryNow);
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.burstTimers.forEach(clearTimeout);
    this.ws?.close(1000, 'bye');
    this.ws = null;
    this.setConnection('closed');
  }

  /** Server clock estimate. Works offline from the last known offset. */
  serverNow(): number {
    return Date.now() + this.clock.offsetMs;
  }

  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private connect() {
    if (this.stopped) return;
    this.setConnection(this.connectCount === 0 && this.attempt === 0 ? 'connecting' : 'reconnecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.unansweredPingSince = 0;
      this.clock.startFresh();
      ws.send(
        JSON.stringify({
          type: 'hello',
          role: this.opts.role,
          clientId: this.opts.clientId,
          userAgent: navigator.userAgent.slice(0, 512),
        } satisfies ClientMessage),
      );
      this.pingBurst();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.unansweredPingSince = 0;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === 'pong') {
        if (this.clock.addSample(msg.t0, msg.serverTime, Date.now())) this.opts.onClockSample?.();
        return;
      }
      if (msg.type === 'welcome') {
        this.attempt = 0;
        this.connectCount++;
        this.setConnection('open');
      }
      this.opts.onMessage(msg);
    };

    ws.onclose = (ev) => {
      // Ignore events from sockets we already replaced.
      if (this.ws !== ws) return;
      this.ws = null;
      if (ev.code === CLOSE_REPLACED) {
        this.setConnection('replaced');
        return;
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      /* onclose follows and handles it */
    };
  }

  /** Opens a fresh connection now, e.g. after "take over" on a replaced Display. */
  reconnect() {
    if (this.stopped) return;
    this.ws?.close();
    this.ws = null;
    this.attempt = 0;
    this.connect();
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    this.setConnection('reconnecting');
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.attempt);
    const delay = exp * (0.7 + Math.random() * 0.6);
    this.attempt++;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private retryNow = () => {
    if (this.stopped || this.connection === 'replaced') return;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.attempt = 0;
    this.connect();
  };

  private onVisibility = () => {
    if (document.visibilityState !== 'visible') return;
    this.retryNow();
    this.pingBurst();
  };

  private tick() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (this.unansweredPingSince && Date.now() - this.unansweredPingSince > WATCHDOG_MS) {
      // Half-open socket (laptop sleep, NAT timeout, instance gone): drop it.
      this.ws = null;
      ws.close();
      this.scheduleReconnect();
      return;
    }
    this.ping();
  }

  /** Several quick samples so a fresh connection gets a tight offset fast. */
  private pingBurst() {
    this.burstTimers.forEach(clearTimeout);
    this.burstTimers = [0, 120, 240, 360, 480].map((d) => window.setTimeout(() => this.ping(), d));
  }

  private ping() {
    if (this.send({ type: 'ping', t0: Date.now() }) && !this.unansweredPingSince) {
      this.unansweredPingSince = Date.now();
    }
  }

  private setConnection(state: ConnectionState) {
    if (this.connection === state) return;
    this.connection = state;
    this.opts.onConnectionChange?.(state);
  }
}
