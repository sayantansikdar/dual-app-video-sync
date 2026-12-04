import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  applyCommand,
  CommandError,
  expectedPosition,
  initialState,
  isNewerState,
  stateVideo,
  type Command,
  type PlaybackState,
} from '../shared/playback.js';
import {
  browserName,
  CLOSE_REPLACED,
  isValidClientId,
  MAX_MESSAGE_BYTES,
  type ClientMessage,
  type DisplayReport,
  type DisplayStatus,
  type Role,
  type ServerMessage,
} from '../shared/protocol.js';
import { BUILTIN_VIDEOS, getBuiltinVideo, type VideoInfo } from '../shared/videos.js';
import type { MediaLibrary } from './media.js';
import { parseClientMessage } from '../shared/validate.js';
import { Limits } from './rateLimit.js';
import type { BusEvent, Store } from './store.js';

const HEARTBEAT_MS = 10_000;
const HELLO_TIMEOUT_MS = 10_000;
const STATE_REFRESH_MS = 5_000;
/** Reports are fanned out on every message but persisted at most this often. */
const PERSIST_EVERY_MS = 3_000;
/** A "connected" Display silent for this long lost its instance without a close event. */
const STALE_AFTER_MS = 15_000;
/** Offline Displays are dropped from the list after this long. */
const FORGET_OFFLINE_AFTER_MS = 30 * 60_000;
const CAS_ATTEMPTS = 8;
/** Invalid or rate-limited messages tolerated per connection before closing it. */
const MAX_REJECTED = 200;

interface Conn {
  id: string;
  ws: WebSocket;
  role: Role | null;
  clientId: string | null;
  alive: boolean;
  /** Browser family only ("Chrome"); the full user agent is not kept. */
  browser: string;
  limits: ReturnType<typeof Limits.forConnection>;
  /** Rejected messages on this connection (invalid or rate limited). */
  rejected: number;
  lastRejectNoticeAt: number;
  /** Messages are handled strictly in order, one at a time, per connection. */
  queue: Promise<void>;
  status: DisplayStatus | null;
  lastPersistAt: number;
  helloTimer: NodeJS.Timeout | null;
}

export class Hub {
  private state: PlaybackState | null = null;
  private readonly conns = new Map<string, Conn>();
  private readonly timers: NodeJS.Timeout[] = [];
  private unsubscribe: (() => void) | null = null;
  readonly ready: Promise<void>;

  constructor(
    readonly store: Store,
    private readonly now: () => number = Date.now,
    readonly media: MediaLibrary | null = null,
  ) {
    this.ready = this.init();
  }

  private async init() {
    await this.media?.ready;
    this.unsubscribe = this.store.subscribe((e) => this.onBus(e));
    await this.refreshState();
    this.timers.push(
      setInterval(() => this.heartbeat(), HEARTBEAT_MS),
      // Pub/sub is fire-and-forget: a message lost while the subscriber was
      // reconnecting would otherwise leave this instance stale forever.
      setInterval(() => void this.refreshState().catch(() => {}), STATE_REFRESH_MS),
    );
    for (const t of this.timers) t.unref();
  }

  /** Built-in clips first, then uploads (newest first). */
  catalog(): VideoInfo[] {
    return [...BUILTIN_VIDEOS, ...(this.media?.list() ?? [])];
  }

  private lookupVideo = (id: string): VideoInfo | undefined => getBuiltinVideo(id) ?? this.media?.get(id);

  /** ID of the video currently on air (never evicted or deleted). */
  async onAirVideoId(): Promise<string> {
    return (await this.loadState()).videoId;
  }

  /** Tells every instance's controllers that uploads changed. */
  async catalogChanged() {
    await this.store.publish({ kind: 'catalog' });
  }

  /** Loads the stored state, creating it on first use. */
  private async loadState(): Promise<PlaybackState> {
    const stored = await this.store.getState();
    if (stored) {
      // States stored before `video` was embedded carry only an ID.
      if (!stored.video) {
        const video = stateVideo(stored);
        if (video) return { ...stored, video };
      }
      return stored;
    }
    const fresh = initialState(this.now());
    if (await this.store.createState(fresh)) return fresh;
    return (await this.store.getState()) ?? fresh; // another instance won the race
  }

  private async refreshState() {
    const latest = await this.loadState();
    this.adoptState(latest);
  }

  /** Accepts a state only if it is newer, then pushes it to local sockets. */
  private adoptState(next: PlaybackState) {
    if (!isNewerState(next, this.state)) return;
    this.state = next;
    this.broadcast({ type: 'state', state: next });
  }

  async snapshot() {
    await this.ready;
    return {
      serverTime: this.now(),
      storeMode: this.store.mode,
      state: await this.loadState(),
      displays: await this.listDisplays(),
    };
  }

  // ---------------------------------------------------------------- sockets

  handleConnection(ws: WebSocket, userAgent = '') {
    const conn: Conn = {
      id: randomUUID(),
      ws,
      role: null,
      clientId: null,
      alive: true,
      browser: browserName(userAgent),
      queue: Promise.resolve(),
      limits: Limits.forConnection(),
      rejected: 0,
      lastRejectNoticeAt: 0,
      status: null,
      lastPersistAt: 0,
      helloTimer: null,
    };
    this.conns.set(conn.id, conn);
    conn.helloTimer = setTimeout(() => {
      if (!conn.role) ws.close(4000, 'hello timeout');
    }, HELLO_TIMEOUT_MS);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('error', () => {});
    ws.on('close', () => this.onClose(conn));
    ws.on('message', (data, isBinary) => {
      conn.alive = true;
      if (!conn.limits.messages.take('msg').ok) return this.reject(conn, 'rate limited');
      if (isBinary) return this.reject(conn, 'binary frames are not accepted');
      const raw = data.toString();
      if (raw.length > MAX_MESSAGE_BYTES) return this.reject(conn, 'message too large');
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return this.reject(conn, 'invalid message');
      }
      // Only objects built by the strict schema are ever handled.
      const msg = parseClientMessage(json);
      if (!msg) {
        // A connection that cannot even introduce itself correctly is closed.
        if (!conn.role && (json as { type?: unknown })?.type === 'hello') return conn.ws.close(4000, 'invalid hello');
        return this.reject(conn, 'invalid message');
      }
      // Clock pings are answered immediately, never queued behind storage I/O:
      // queueing would delay the reply asymmetrically and bias the offset.
      if (msg.type === 'ping') {
        this.send(conn, { type: 'pong', t0: msg.t0, serverTime: this.now() });
        return;
      }
      conn.queue = conn.queue
        .then(() => this.onMessage(conn, msg))
        .catch((err) => {
          console.error('[hub] message failed', err);
          this.send(conn, { type: 'error', error: 'internal error' });
        });
    });
  }

  private async onMessage(conn: Conn, msg: ClientMessage) {
    await this.ready;
    if (msg.type === 'hello') return this.onHello(conn, msg);
    if (!conn.role) return this.send(conn, { type: 'error', error: 'send hello first' });

    if (conn.role === 'display') {
      if (msg.type === 'report') return this.onReport(conn, msg.report);
      return;
    }

    switch (msg.type) {
      case 'command':
        return this.onCommand(conn, msg.commandId, msg.command);
      case 'resync':
      case 'identify':
        if (isValidClientId(msg.clientId)) await this.store.publish({ kind: msg.type, clientId: msg.clientId });
        return;
      case 'forget':
        if (isValidClientId(msg.clientId)) {
          await this.store.removeDisplay(msg.clientId);
          await this.store.publish({ kind: 'display-removed', clientId: msg.clientId });
        }
        return;
    }
  }

  private async onHello(conn: Conn, msg: Extract<ClientMessage, { type: 'hello' }>) {
    if (conn.role) return; // hello is once per connection
    if (msg.role !== 'controller' && msg.role !== 'display') {
      return conn.ws.close(4000, 'bad role');
    }
    if (!isValidClientId(msg.clientId)) return conn.ws.close(4000, 'bad client id');
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.role = msg.role;
    conn.clientId = msg.clientId;
    if (msg.userAgent) conn.browser = browserName(msg.userAgent);

    const state = await this.loadState();
    this.adoptState(state);

    if (conn.role === 'display') {
      const now = this.now();
      conn.status = {
        clientId: msg.clientId,
        connId: conn.id,
        connected: true,
        connectedAt: now,
        lastSeen: now,
        disconnectedAt: null,
        browser: conn.browser,
        report: null,
        driftMs: null,
      };
      conn.lastPersistAt = now;
      await this.store.saveDisplay(conn.status);
      await this.store.publish({ kind: 'display', status: conn.status });
      // Any other socket claiming this ID (a duplicated tab, or this tab's own
      // half-open old socket) is told to step aside.
      await this.store.publish({ kind: 'replaced', clientId: msg.clientId, connId: conn.id });
    }

    this.send(conn, {
      type: 'welcome',
      connId: conn.id,
      serverTime: this.now(),
      state: this.state ?? state,
      displays: conn.role === 'controller' ? await this.listDisplays() : [],
      videos: conn.role === 'controller' ? this.catalog() : [],
      storeMode: this.store.mode,
    });
  }

  private async onCommand(conn: Conn, commandId: string, command: Command) {
    const limited = conn.limits.commands.take('cmd');
    if (!limited.ok) {
      return this.send(conn, { type: 'ack', commandId, ok: false, error: 'Too many commands, slow down.' });
    }
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const current = await this.loadState();
      let next: PlaybackState;
      try {
        next = applyCommand(current, command, this.now(), conn.clientId, this.lookupVideo);
      } catch (err) {
        if (err instanceof CommandError) return this.send(conn, { type: 'ack', commandId, ok: false, error: err.message });
        throw err;
      }
      if (next === current) {
        // No-op (e.g. Play while already playing). Make sure this controller
        // has the latest state, then acknowledge.
        this.adoptState(current);
        this.send(conn, { type: 'state', state: this.state ?? current });
        return this.send(conn, { type: 'ack', commandId, ok: true, version: current.version });
      }
      if (await this.store.compareAndSetState(current.version, next)) {
        await this.store.publish({ kind: 'state', state: next });
        return this.send(conn, { type: 'ack', commandId, ok: true, version: next.version });
      }
      // Lost the race to a concurrent command: re-read and re-apply on top of it.
    }
    this.send(conn, { type: 'ack', commandId, ok: false, error: 'state was busy, please retry' });
  }

  private async onReport(conn: Conn, report: DisplayReport) {
    if (!conn.status) return;
    const now = this.now();
    conn.status = {
      ...conn.status,
      connected: true,
      lastSeen: now,
      report,
      driftMs: this.computeDrift(report, now),
    };
    await this.store.publish({ kind: 'display', status: conn.status });
    if (now - conn.lastPersistAt >= PERSIST_EVERY_MS) {
      conn.lastPersistAt = now;
      await this.store.saveDisplay(conn.status);
    }
  }

  /**
   * Drift against the authoritative timeline, evaluated at the instant the
   * Display sampled its position (in server time), so network latency between
   * sampling and arrival does not show up as drift.
   */
  private computeDrift(report: DisplayReport, now: number): number | null {
    const state = this.state;
    if (!state || report.videoId !== state.videoId) return null;
    if (report.playerState === 'loading' || report.playerState === 'error') return null;
    // Guard against a Display whose clock sync is broken.
    const at = Math.abs(report.sampledAt - now) < 5_000 ? report.sampledAt : now;
    return Math.round(report.positionMs - expectedPosition(state, at));
  }

  private async onClose(conn: Conn) {
    this.conns.delete(conn.id);
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    if (conn.role !== 'display' || !conn.status) return;
    // Wait for in-flight messages so a late report cannot resurrect it.
    await conn.queue;
    const at = this.now();
    try {
      if (await this.store.markDisconnected(conn.status.clientId, conn.id, at)) {
        await this.store.publish({
          kind: 'display',
          status: { ...conn.status, connected: false, disconnectedAt: at },
        });
      }
    } catch (err) {
      console.error('[hub] failed to record disconnect', err);
    }
  }

  // ---------------------------------------------------------------- bus

  private onBus(event: BusEvent) {
    switch (event.kind) {
      case 'state':
        return this.adoptState(event.state);
      case 'display':
        return this.broadcast({ type: 'display', status: event.status }, 'controller');
      case 'display-removed':
        return this.broadcast({ type: 'display-removed', clientId: event.clientId }, 'controller');
      case 'replaced':
        for (const c of this.conns.values()) {
          if (c.role === 'display' && c.clientId === event.clientId && c.id !== event.connId) {
            c.ws.close(CLOSE_REPLACED, 'client id connected elsewhere');
          }
        }
        return;
      case 'catalog':
        return this.broadcast({ type: 'catalog', videos: this.catalog() }, 'controller');
      case 'resync':
      case 'identify':
        for (const c of this.conns.values()) {
          if (c.role === 'display' && c.clientId === event.clientId) this.send(c, { type: event.kind });
        }
        return;
    }
  }

  // ---------------------------------------------------------------- helpers

  private async listDisplays(): Promise<DisplayStatus[]> {
    const now = this.now();
    const stored = await this.store.listDisplays();
    // The store is written at most every PERSIST_EVERY_MS; Displays connected to
    // this instance have a fresher status in memory, so theirs wins. Displays on
    // other instances come from the store (and are kept live over the bus).
    const live = new Map<string, DisplayStatus>();
    for (const c of this.conns.values()) {
      if (c.role === 'display' && c.status) live.set(c.status.clientId, c.status);
    }
    const all = stored.map((d) => {
      const fresh = live.get(d.clientId);
      live.delete(d.clientId);
      return fresh && fresh.connId === d.connId ? { ...fresh } : d;
    });
    all.push(...[...live.values()].map((d) => ({ ...d })));
    const keep: DisplayStatus[] = [];
    for (const d of all) {
      if (d.connected && now - d.lastSeen > STALE_AFTER_MS) {
        d.connected = false;
        d.disconnectedAt = d.lastSeen;
      }
      if (!d.connected && now - (d.disconnectedAt ?? d.lastSeen) > FORGET_OFFLINE_AFTER_MS) {
        await this.store.removeDisplay(d.clientId);
        continue;
      }
      keep.push(d);
    }
    return keep.sort((a, b) => a.clientId.localeCompare(b.clientId));
  }

  private heartbeat() {
    for (const c of this.conns.values()) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        /* socket already closing */
      }
    }
  }

  /**
   * Drops a bad or excess message. The client hears about it at most once a
   * second; a connection that keeps misbehaving is closed (policy violation).
   */
  private reject(conn: Conn, reason: string) {
    conn.rejected++;
    if (conn.rejected > MAX_REJECTED) {
      conn.ws.close(1008, 'too many invalid or excess messages');
      return;
    }
    const now = this.now();
    if (now - conn.lastRejectNoticeAt >= 1000) {
      conn.lastRejectNoticeAt = now;
      this.send(conn, { type: 'error', error: reason });
    }
  }

  private send(conn: Conn, msg: ServerMessage) {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: ServerMessage, role?: Role) {
    const data = JSON.stringify(msg);
    for (const c of this.conns.values()) {
      if (!c.role || (role && c.role !== role)) continue;
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
    }
  }

  async close() {
    for (const t of this.timers) clearInterval(t);
    this.unsubscribe?.();
    for (const c of this.conns.values()) c.ws.terminate();
    this.conns.clear();
  }
}
