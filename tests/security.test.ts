// Security checks: strict input schemas, rate limiting with backoff, client IP
// handling, security headers, trimmed responses and generic error messages.
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { isValidTitle, parseClientMessage, titleFromFileName } from '../shared/validate.js';
import { Hub } from '../server/hub.js';
import { MediaLibrary } from '../server/media.js';
import { clientIp, limitFromEnv, parseLimit, RateLimiter } from '../server/rateLimit.js';
import { attachRealtime, handleApiRequest, resetLimits } from '../server/realtime.js';
import { MemoryStore } from '../server/store.js';

const validReport = {
  videoId: 'sync-pattern',
  appliedVersion: 3,
  playerState: 'playing',
  positionMs: 1234,
  sampledAt: 1_800_000_000_000,
  playbackRate: 1.02,
  localDriftMs: -12,
  seekCount: 1,
  rateCorrectionMs: 500,
  lastCorrection: { kind: 'rate', atServerTime: 1_800_000_000_000, driftMs: 50 },
  clockOffsetMs: -3,
  rttMs: 40,
  muted: true,
  visible: true,
  error: null,
};

describe('strict message schemas', () => {
  it('accepts well-formed messages and returns clean copies', () => {
    expect(parseClientMessage({ type: 'hello', role: 'display', clientId: 'd-ab12' })).toEqual({
      type: 'hello',
      role: 'display',
      clientId: 'd-ab12',
    });
    expect(parseClientMessage({ type: 'ping', t0: 5 })).toEqual({ type: 'ping', t0: 5 });
    expect(parseClientMessage({ type: 'command', commandId: 'c-1', command: { action: 'seek', positionMs: 5000 } })).toBeTruthy();
    expect(parseClientMessage({ type: 'command', commandId: 'c-1', command: { action: 'load', videoId: 'u-abc123defg' } })).toBeTruthy();
    expect(parseClientMessage({ type: 'report', report: validReport })).toBeTruthy();
  });

  it('rejects unknown keys anywhere', () => {
    expect(parseClientMessage({ type: 'ping', t0: 5, admin: true })).toBeNull();
    expect(parseClientMessage({ type: 'command', commandId: 'c', command: { action: 'play', positionMs: 1 } })).toBeNull();
    expect(parseClientMessage({ type: 'report', report: { ...validReport, isAdmin: true } })).toBeNull();
    expect(parseClientMessage({ type: 'report', report: { ...validReport, lastCorrection: { kind: 'rate', atServerTime: 1, driftMs: 1, x: 1 } } })).toBeNull();
  });

  it('rejects wrong types, formats, lengths and ranges', () => {
    const bad = [
      { type: 'hello', role: 'admin', clientId: 'd-1' },
      { type: 'hello', role: 'display', clientId: '../etc/passwd' },
      { type: 'hello', role: 'display', clientId: 'x'.repeat(41) },
      { type: 'hello', role: 'display', clientId: 'd-1', userAgent: 'x'.repeat(600) },
      { type: 'ping', t0: '5' },
      { type: 'ping', t0: Number.NaN },
      { type: 'command', commandId: 'c'.repeat(65), command: { action: 'play' } },
      { type: 'command', commandId: 'c', command: { action: 'drop-table' } },
      { type: 'command', commandId: 'c', command: { action: 'seek' } },
      { type: 'command', commandId: 'c', command: { action: 'seek', positionMs: -1 } },
      { type: 'command', commandId: 'c', command: { action: 'seek', positionMs: 1e15 } },
      { type: 'command', commandId: 'c', command: { action: 'load', videoId: '<script>' } },
      { type: 'report', report: { ...validReport, playerState: 'hacked' } },
      { type: 'report', report: { ...validReport, positionMs: Infinity } },
      { type: 'report', report: { ...validReport, playbackRate: 1000 } },
      { type: 'report', report: { ...validReport, error: 'x'.repeat(201) } },
      { type: 'report', report: { ...validReport, muted: 'yes' } },
      { type: 'resync', clientId: 42 },
      { type: 'unknown' },
      [],
      null,
      'hello',
    ];
    for (const msg of bad) expect(parseClientMessage(msg), JSON.stringify(msg)?.slice(0, 80)).toBeNull();
  });

  it('validates upload titles strictly and derives safe ones from file names', () => {
    expect(isValidTitle('Holiday 2026')).toBe(true);
    expect(isValidTitle('')).toBe(false);
    expect(isValidTitle(' padded')).toBe(false);
    expect(isValidTitle('bell\u0007')).toBe(false);
    expect(isValidTitle('line break')).toBe(false);
    expect(isValidTitle('x'.repeat(81))).toBe(false);
    expect(titleFromFileName('My\u0007  clip\n.final.mp4')).toBe('My clip .final');
    expect(isValidTitle(titleFromFileName('weird\u0000name.mov'))).toBe(true);
    expect(titleFromFileName('.mp4')).toBe('Untitled video');
  });
});

describe('rate limiter', () => {
  it('parses "N/seconds" limits and falls back on invalid config', () => {
    expect(parseLimit('10/60')).toEqual({ capacity: 10, refillPerMs: 10 / 60_000 });
    expect(parseLimit('abc')).toBeNull();
    expect(parseLimit('0/10')).toBeNull();
    expect(limitFromEnv('RATE_UPLOAD', { RATE_UPLOAD: '3/30' }).capacity).toBe(3);
    expect(limitFromEnv('RATE_UPLOAD', { RATE_UPLOAD: 'lots' }).capacity).toBe(8); // default
  });

  it('allows the burst, then refuses with a retry hint, then refills', () => {
    let now = 0;
    const rl = new RateLimiter(parseLimit('3/3')!, () => now, false);
    expect([1, 2, 3].map(() => rl.take('ip').ok)).toEqual([true, true, true]);
    const denied = rl.take('ip');
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterMs).toBe(1000);
    now += 1000;
    expect(rl.take('ip').ok).toBe(true);
    expect(rl.take('other-ip').ok).toBe(true); // independent keys
  });

  it('doubles the block for each new violation, from 1 s', () => {
    let now = 0;
    const rl = new RateLimiter(parseLimit('1/1')!, () => now);
    const blocks: number[] = [];
    for (let episode = 0; episode < 5; episode++) {
      expect(rl.take('ip').ok).toBe(true); // the refilled token
      const denied = rl.take('ip'); // runs dry again: a new violation
      blocks.push(denied.retryAfterMs);
      now += denied.retryAfterMs; // wait out the block
    }
    expect(blocks).toEqual([1000, 2000, 4000, 8000, 16000]);
  });

  it('never extends a block because the client keeps retrying (no hard lockout)', () => {
    let now = 0;
    const rl = new RateLimiter(parseLimit('1/1')!, () => now);
    rl.take('ip');
    expect(rl.take('ip').retryAfterMs).toBe(1000);
    // A browser retrying every 100 ms during the block: refused, block unchanged.
    for (let t = 100; t < 1000; t += 100) {
      now = t;
      expect(rl.take('ip')).toEqual({ ok: false, retryAfterMs: 1000 - t });
    }
    now = 1000;
    expect(rl.take('ip').ok).toBe(true);
  });

  it('caps the penalty, resets it after a quiet period, and forgets idle clients', () => {
    let now = 0;
    const rl = new RateLimiter(parseLimit('1/1')!, () => now);
    let last = 0;
    for (let i = 0; i < 20; i++) {
      rl.take('ip');
      last = rl.take('ip').retryAfterMs;
      now += last;
    }
    expect(last).toBe(5 * 60_000);
    now += 11 * 60_000; // quiet for longer than the reset period
    rl.take('ip');
    expect(rl.take('ip').retryAfterMs).toBe(1000);
    now += 60 * 60_000;
    rl.sweep();
    expect(rl.size).toBe(0);
  });
});

describe('client IP', () => {
  const req = (headers: Record<string, string>, remote = '10.0.0.1') =>
    ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

  it('uses the socket address unless a trusted header is configured', () => {
    expect(clientIp(req({ 'x-forwarded-for': '6.6.6.6' }), {})).toBe('10.0.0.1');
    expect(clientIp(req({ 'cf-connecting-ip': '1.2.3.4' }), { CLIENT_IP_HEADER: 'CF-Connecting-IP' })).toBe('1.2.3.4');
    // Configured header missing: fall back to the socket, never trust another header.
    expect(clientIp(req({ 'x-forwarded-for': '6.6.6.6' }), { CLIENT_IP_HEADER: 'cf-connecting-ip' })).toBe('10.0.0.1');
  });
});

// ---------------------------------------------------------------- over HTTP / WS

let dir: string;
let hub: Hub;
let store: MemoryStore;
let server: Server;
let base: string;

async function start() {
  dir = await mkdtemp(join(tmpdir(), 'syncdeck-sec-'));
  store = new MemoryStore();
  hub = new Hub(store, Date.now, new MediaLibrary({ dir }));
  await hub.ready;
  server = createServer(async (req, res) => {
    if (!(await handleApiRequest(req, res, () => hub))) res.writeHead(404).end();
  });
  attachRealtime(server, () => hub);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const LIMIT_KEYS = ['RATE_UPLOAD', 'RATE_MUTATE', 'RATE_READ', 'RATE_MEDIA', 'RATE_WS_CONNECT', 'RATE_WS_MESSAGE', 'RATE_WS_COMMAND'];
function setLimits(overrides: Record<string, string> = {}) {
  for (const k of LIMIT_KEYS) process.env[k] = overrides[k] ?? '100000/1';
  resetLimits();
}

beforeEach(async () => {
  setLimits();
  await start();
});

afterEach(async () => {
  await hub.close();
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

function fakeMp4(size = 2048) {
  const b = Buffer.alloc(size, 7);
  b.writeUInt32BE(24, 0);
  b.write('ftypisom', 4, 'latin1');
  return new Uint8Array(b);
}

async function openSocket() {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws`);
  const messages: { type: string; [k: string]: unknown }[] = [];
  let closeCode: number | null = null;
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  ws.on('close', (code) => (closeCode = code));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, messages, closed: () => closeCode };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('HTTP hardening', () => {
  it('sends security headers on JSON, errors and media', async () => {
    const info = await (await fetch(`${base}/api/videos?title=clip&durationMs=5000`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: fakeMp4() })).json();
    for (const url of [`${base}/api/health`, `${base}/api/nope`, base + info.src]) {
      const res = await fetch(url);
      expect(res.headers.get('x-content-type-options'), url).toBe('nosniff');
      expect(res.headers.get('content-security-policy'), url).toContain('sandbox');
      expect(res.headers.get('strict-transport-security'), url).toContain('max-age');
      expect(res.headers.get('referrer-policy'), url).toBe('no-referrer');
    }
  });

  it('answers HEAD on read endpoints like GET, without a body', async () => {
    const res = await fetch(`${base}/api/health`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('');
  });

  it('never leaks internals in errors', async () => {
    store.getState = async () => {
      throw new Error('ECONNREFUSED 10.1.2.3:6379 at /srv/app/server/redisStore.ts:42');
    };
    const res = await fetch(`${base}/api/state`);
    const body = await res.text();
    expect(res.status).toBe(503);
    expect(body).not.toMatch(/ECONNREFUSED|redisStore|\/srv|at /);
    const notFound = await (await fetch(`${base}/api/does-not-exist`)).text();
    expect(notFound).toBe('{"error":"Not found."}');
  });

  it('keeps internal connection IDs out of the public state', async () => {
    const d = await openSocket();
    d.ws.send(JSON.stringify({ type: 'hello', role: 'display', clientId: 'd-pub', userAgent: 'Mozilla/5.0 Chrome/140.0' }));
    await wait(100);
    const snap = await (await fetch(`${base}/api/state`)).json();
    expect(snap.displays[0]).not.toHaveProperty('connId');
    expect(snap.displays[0].browser).toBe('Chrome');
    expect(JSON.stringify(snap)).not.toContain('Mozilla');
    d.ws.close();
  });
});

describe('rate limits over the wire', () => {
  it('limits uploads per IP with 429 and Retry-After', async () => {
    setLimits({ RATE_UPLOAD: '2/600' });
    const post = () => fetch(`${base}/api/videos?title=clip&durationMs=5000`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: fakeMp4() });
    expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(201);
    const limited = await post();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await limited.json()).error).toMatch(/too many requests/i);
  });

  it('limits public reads more loosely and independently', async () => {
    setLimits({ RATE_READ: '3/60' });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(`${base}/api/health`)).status);
    expect(codes).toEqual([200, 200, 200, 429]);
  });

  it('limits new WebSocket connections per IP', async () => {
    setLimits({ RATE_WS_CONNECT: '2/60' });
    const a = await openSocket();
    const b = await openSocket();
    await expect(openSocket()).rejects.toThrow(/429/);
    a.ws.close();
    b.ws.close();
  });

  it('drops message floods, tells the client, and closes a connection that keeps flooding', async () => {
    setLimits({ RATE_WS_MESSAGE: '20/10' });
    const s = await openSocket();
    for (let i = 0; i < 300; i++) s.ws.send(JSON.stringify({ type: 'ping', t0: i }));
    await wait(300);
    const pongs = s.messages.filter((m) => m.type === 'pong').length;
    expect(pongs).toBe(20);
    expect(s.messages.some((m) => m.type === 'error' && m.error === 'rate limited')).toBe(true);
    expect(s.closed()).toBe(1008);
  });

  it('limits playback commands per controller and says so in the ack', async () => {
    setLimits({ RATE_WS_COMMAND: '3/10' });
    const s = await openSocket();
    s.ws.send(JSON.stringify({ type: 'hello', role: 'controller', clientId: 'ctl-x' }));
    await wait(100);
    for (let i = 0; i < 5; i++) s.ws.send(JSON.stringify({ type: 'command', commandId: `c${i}`, command: { action: 'seek', positionMs: i * 1000 } }));
    await wait(300);
    const acks = s.messages.filter((m) => m.type === 'ack');
    expect(acks.filter((a) => a.ok).length).toBe(3);
    expect(acks.filter((a) => !a.ok).map((a) => a.error)).toEqual(['Too many commands, slow down.', 'Too many commands, slow down.']);
    s.ws.close();
  });

  it('rejects schema violations over the socket and leaves state untouched', async () => {
    const s = await openSocket();
    s.ws.send(JSON.stringify({ type: 'hello', role: 'controller', clientId: 'ctl-y' }));
    await wait(100);
    s.ws.send(JSON.stringify({ type: 'command', commandId: 'x', command: { action: 'seek', positionMs: 'NaN' } }));
    // Raw JSON so "__proto__" arrives as a real key (an object literal would set the prototype instead).
    s.ws.send('{"type":"command","commandId":"y","command":{"action":"play","__proto__":{"admin":true}}}');
    s.ws.send('{"type":"command","commandId":"z","command":{"action":"play"},"constructor":{"prototype":{"x":1}}}');
    await wait(150);
    expect(s.messages.some((m) => m.type === 'error' && m.error === 'invalid message')).toBe(true);
    expect((await store.getState())?.version).toBe(0);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    s.ws.close();
  });
});
