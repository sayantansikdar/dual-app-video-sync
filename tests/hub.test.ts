// Integration tests: real WebSockets against two Hub instances that share one
// store, i.e. the same topology as two Vercel Function instances sharing Redis.
// The controller connects to instance A and the displays to instance B, so
// every assertion below crosses the "instance boundary" through the bus.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { expectedPosition, type PlaybackState } from '../shared/playback.js';
import { CLOSE_REPLACED, type ClientMessage, type DisplayReport, type ServerMessage } from '../shared/protocol.js';
import { Hub } from '../server/hub.js';
import { attachRealtime } from '../server/realtime.js';
import { MemoryStore } from '../server/store.js';

// Functional tests run many requests from one IP; rate limits get their own tests.
for (const k of ['RATE_UPLOAD', 'RATE_MUTATE', 'RATE_READ', 'RATE_MEDIA', 'RATE_WS_CONNECT', 'RATE_WS_MESSAGE', 'RATE_WS_COMMAND']) {
  process.env[k] = '100000/1';
}

interface Instance {
  hub: Hub;
  server: Server;
  url: string;
}

async function startInstance(store: MemoryStore): Promise<Instance> {
  const hub = new Hub(store);
  await hub.ready;
  const server = createServer((_req, res) => res.writeHead(404).end());
  attachRealtime(server, () => hub);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { hub, server, url: `ws://127.0.0.1:${port}/api/ws` };
}

class TestClient {
  readonly messages: ServerMessage[] = [];
  closeCode: number | null = null;
  private waiters: (() => void)[] = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      this.messages.push(JSON.parse(raw.toString()));
      this.waiters.forEach((w) => w());
    });
    ws.on('close', (code) => {
      this.closeCode = code;
      this.waiters.forEach((w) => w());
    });
  }

  static async connect(url: string): Promise<TestClient> {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    return new TestClient(ws);
  }

  send(msg: ClientMessage | Record<string, unknown> | string) {
    this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  async hello(role: 'controller' | 'display', clientId: string) {
    this.send({ type: 'hello', role, clientId });
    return this.waitFor((m) => m.type === 'welcome');
  }

  /** Resolves with the first message (after `from`) matching the predicate. */
  waitFor<T extends ServerMessage>(pred: (m: ServerMessage) => boolean, timeoutMs = 2000, from = 0): Promise<T> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const hit = this.messages.slice(from).find(pred);
        if (hit) {
          clearTimeout(timer);
          this.waiters = this.waiters.filter((w) => w !== check);
          resolve(hit as T);
        }
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== check);
        reject(new Error(`timed out; got: ${this.messages.map((m) => m.type).join(',')}`));
      }, timeoutMs);
      this.waiters.push(check);
      check();
    });
  }

  waitForClose(timeoutMs = 2000): Promise<number> {
    return new Promise((resolve, reject) => {
      if (this.closeCode != null) return resolve(this.closeCode);
      const timer = setTimeout(() => reject(new Error('no close')), timeoutMs);
      this.ws.once('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  latestState(): PlaybackState | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.type === 'state' || m.type === 'welcome') return m.state;
    }
    return undefined;
  }

  close() {
    this.ws.close();
  }
}

function report(over: Partial<DisplayReport>): DisplayReport {
  return {
    videoId: 'sync-pattern',
    appliedVersion: 0,
    playerState: 'playing',
    positionMs: 0,
    sampledAt: Date.now(),
    playbackRate: 1,
    localDriftMs: null,
    seekCount: 0,
    rateCorrectionMs: 0,
    lastCorrection: null,
    clockOffsetMs: 0,
    rttMs: 5,
    muted: true,
    visible: true,
    error: null,
    ...over,
  };
}

let store: MemoryStore;
let a: Instance;
let b: Instance;
let clients: TestClient[];

beforeEach(async () => {
  store = new MemoryStore();
  a = await startInstance(store);
  b = await startInstance(store);
  clients = [];
});

afterEach(async () => {
  clients.forEach((c) => c.close());
  for (const inst of [a, b]) {
    await inst.hub.close();
    await new Promise((r) => inst.server.close(r));
  }
});

async function client(inst: Instance) {
  const c = await TestClient.connect(inst.url);
  clients.push(c);
  return c;
}

describe('hub across two instances', () => {
  it('answers clock pings immediately with server time', async () => {
    const c = await client(a);
    const t0 = Date.now();
    c.send({ type: 'ping', t0 });
    const pong = await c.waitFor<Extract<ServerMessage, { type: 'pong' }>>((m) => m.type === 'pong');
    expect(pong.t0).toBe(t0);
    expect(Math.abs(pong.serverTime - Date.now())).toBeLessThan(1000);
  });

  it('fans a command from a controller on A out to a display on B', async () => {
    const ctl = await client(a);
    const disp = await client(b);
    await ctl.hello('controller', 'ctl-1');
    const welcome = await disp.hello('display', 'd-1');
    expect(welcome.type === 'welcome' && welcome.state.version).toBe(0);

    // The controller learns about the display even though it lives on B.
    await ctl.waitFor((m) => m.type === 'display' && m.status.clientId === 'd-1' && m.status.connected);

    ctl.send({ type: 'command', commandId: 'c1', command: { action: 'play' } });
    const ack = await ctl.waitFor((m) => m.type === 'ack' && m.commandId === 'c1');
    expect(ack).toMatchObject({ ok: true, version: 1 });
    await disp.waitFor((m) => m.type === 'state' && m.state.version === 1 && m.state.status === 'playing');
  });

  it('computes drift for a display report against the authoritative timeline', async () => {
    const ctl = await client(a);
    const disp = await client(b);
    await ctl.hello('controller', 'ctl-1');
    await disp.hello('display', 'd-1');
    ctl.send({ type: 'command', commandId: 'c1', command: { action: 'play' } });
    await disp.waitFor((m) => m.type === 'state' && m.state.version === 1);
    const state = disp.latestState()!;

    const sampledAt = state.anchorServerTime + 2000;
    const expected = expectedPosition(state, sampledAt);
    const from = ctl.messages.length;
    disp.send({ type: 'report', report: report({ appliedVersion: 1, positionMs: expected + 180, sampledAt }) });
    const msg = await ctl.waitFor(
      (m) => m.type === 'display' && m.status.report?.appliedVersion === 1,
      2000,
      from,
    );
    expect(msg.type === 'display' && msg.status.driftMs).toBe(180);
  });

  it('serialises concurrent commands from controllers on both instances (CAS)', async () => {
    const ca = await client(a);
    const cb = await client(b);
    await ca.hello('controller', 'ctl-a');
    await cb.hello('controller', 'ctl-b');
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = `s${i}`;
      ids.push(id);
      (i % 2 ? cb : ca).send({ type: 'command', commandId: id, command: { action: 'seek', positionMs: i * 1000 } });
    }
    const acks = await Promise.all(
      ids.map((id, i) => (i % 2 ? cb : ca).waitFor((m) => m.type === 'ack' && m.commandId === id)),
    );
    const versions = acks.map((m) => (m.type === 'ack' && m.ok ? m.version : -1)).sort((x, y) => x - y);
    expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect((await store.getState())?.version).toBe(10);
  });

  it('rejects bad commands with an error ack and does not change state', async () => {
    const ctl = await client(a);
    await ctl.hello('controller', 'ctl-1');
    ctl.send({ type: 'command', commandId: 'bad', command: { action: 'load', videoId: 'missing' } });
    const ack = await ctl.waitFor((m) => m.type === 'ack' && m.commandId === 'bad');
    expect(ack).toMatchObject({ ok: false });
    expect((await store.getState())?.version).toBe(0);
  });

  it('ignores commands from displays and messages before hello', async () => {
    const early = await client(a);
    early.send({ type: 'command', commandId: 'x', command: { action: 'play' } });
    await early.waitFor((m) => m.type === 'error');

    const disp = await client(b);
    await disp.hello('display', 'd-1');
    disp.send({ type: 'command', commandId: 'y', command: { action: 'play' } });
    disp.send('not json');
    await disp.waitFor((m) => m.type === 'error');
    expect((await store.getState())?.version).toBe(0);
  });

  it('rejects invalid client IDs', async () => {
    const c = await client(a);
    c.send({ type: 'hello', role: 'display', clientId: '../../etc' });
    expect(await c.waitForClose()).toBe(4000);
  });

  it('marks a display offline on disconnect', async () => {
    const ctl = await client(a);
    const disp = await client(b);
    await ctl.hello('controller', 'ctl-1');
    await disp.hello('display', 'd-1');
    disp.close();
    await ctl.waitFor((m) => m.type === 'display' && m.status.clientId === 'd-1' && !m.status.connected);
    const [stored] = await store.listDisplays();
    expect(stored.connected).toBe(false);
  });

  it('newest connection wins for a duplicated client ID, and the old close does not mark it offline', async () => {
    const ctl = await client(a);
    await ctl.hello('controller', 'ctl-1');
    const first = await client(a);
    await first.hello('display', 'd-dup');
    const second = await client(b);
    await second.hello('display', 'd-dup');

    expect(await first.waitForClose()).toBe(CLOSE_REPLACED);
    // Give the old socket's close handler time to run.
    await new Promise((r) => setTimeout(r, 100));
    const [stored] = await store.listDisplays();
    expect(stored.connected).toBe(true);
    expect(second.closeCode).toBeNull();
  });

  it('routes resync and identify to the right display on another instance', async () => {
    const ctl = await client(a);
    const d1 = await client(b);
    const d2 = await client(b);
    await ctl.hello('controller', 'ctl-1');
    await d1.hello('display', 'd-1');
    await d2.hello('display', 'd-2');
    ctl.send({ type: 'resync', clientId: 'd-2' });
    ctl.send({ type: 'identify', clientId: 'd-2' });
    await d2.waitFor((m) => m.type === 'resync');
    await d2.waitFor((m) => m.type === 'identify');
    await new Promise((r) => setTimeout(r, 50));
    expect(d1.messages.some((m) => m.type === 'resync' || m.type === 'identify')).toBe(false);
  });

  it('forget removes an offline display for every controller', async () => {
    const c1 = await client(a);
    const c2 = await client(b);
    await c1.hello('controller', 'ctl-1');
    await c2.hello('controller', 'ctl-2');
    const disp = await client(b);
    await disp.hello('display', 'd-gone');
    disp.close();
    await c1.waitFor((m) => m.type === 'display' && !m.status.connected);
    c1.send({ type: 'forget', clientId: 'd-gone' });
    await c2.waitFor((m) => m.type === 'display-removed' && m.clientId === 'd-gone');
    expect(await store.listDisplays()).toEqual([]);
  });

  it('the snapshot carries each display\'s latest report, not the last persisted one', async () => {
    const disp = await client(a);
    await disp.hello('display', 'd-fresh');
    // Two reports in quick succession: only the first is persisted (throttled).
    disp.send({ type: 'report', report: report({ positionMs: 1000, sampledAt: Date.now() }) });
    disp.send({ type: 'report', report: report({ positionMs: 2500, sampledAt: Date.now() }) });
    await new Promise((r) => setTimeout(r, 100));
    const snap = await a.hub.snapshot();
    expect(snap.displays.find((d) => d.clientId === 'd-fresh')?.report?.positionMs).toBe(2500);
    // A controller joining now sees the same latest value.
    const ctl = await client(a);
    const welcome = await ctl.hello('controller', 'ctl-late2');
    expect(welcome.type === 'welcome' && welcome.displays[0].report?.positionMs).toBe(2500);
  });

  it('a late-joining controller gets the current state and display list in its welcome', async () => {
    const ctl = await client(a);
    await ctl.hello('controller', 'ctl-1');
    const disp = await client(b);
    await disp.hello('display', 'd-1');
    ctl.send({ type: 'command', commandId: 'p', command: { action: 'play' } });
    await ctl.waitFor((m) => m.type === 'ack');

    const late = await client(b);
    const welcome = await late.hello('controller', 'ctl-late');
    expect(welcome.type === 'welcome' && welcome.state).toMatchObject({ version: 1, status: 'playing' });
    expect(welcome.type === 'welcome' && welcome.displays.map((d) => d.clientId)).toEqual(['d-1']);
  });
});

describe('origin allowlist', () => {
  const connectWithOrigin = (url: string, origin: string) =>
    new Promise<boolean>((resolve) => {
      const ws = new WebSocket(url, { headers: { origin } });
      ws.once('open', () => {
        ws.close();
        resolve(true);
      });
      ws.once('error', () => resolve(false));
    });

  afterEach(() => {
    delete process.env.ALLOWED_ORIGINS;
  });

  it('accepts listed origins and refuses others when ALLOWED_ORIGINS is set', async () => {
    process.env.ALLOWED_ORIGINS = 'https://sayantansikdar.github.io, http://localhost:5173/';
    expect(await connectWithOrigin(a.url, 'https://sayantansikdar.github.io')).toBe(true);
    expect(await connectWithOrigin(a.url, 'http://localhost:5173')).toBe(true);
    expect(await connectWithOrigin(a.url, 'https://evil.example')).toBe(false);
    // Pages served by the server itself (same host) are always allowed.
    expect(await connectWithOrigin(a.url, `http://${new URL(a.url).host}`)).toBe(true);
  });

  it('allows any origin when no allowlist is configured', async () => {
    expect(await connectWithOrigin(a.url, 'https://anywhere.example')).toBe(true);
  });
});
