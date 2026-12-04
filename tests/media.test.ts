// Upload pipeline against the real HTTP + WebSocket server: storage, range
// serving, catalog fan-out, using an upload in the playback state, and every
// rejection path.
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { expectedPosition } from '../shared/playback.js';
import type { ServerMessage } from '../shared/protocol.js';
import type { VideoInfo } from '../shared/videos.js';
import { Hub } from '../server/hub.js';
import { looksLikeVideo, MediaLibrary } from '../server/media.js';
import { attachRealtime, handleApiRequest } from '../server/realtime.js';
import { MemoryStore } from '../server/store.js';

// Functional tests run many requests from one IP; rate limits get their own tests.
for (const k of ['RATE_UPLOAD', 'RATE_MUTATE', 'RATE_READ', 'RATE_MEDIA', 'RATE_WS_CONNECT', 'RATE_WS_MESSAGE', 'RATE_WS_COMMAND']) {
  process.env[k] = '100000/1';
}

/** Minimal ISO-BMFF header ("ftyp" box) padded to `size` bytes. */
function fakeMp4(size = 4096, fill = 0x2a): Buffer {
  const buf = Buffer.alloc(size, fill);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'latin1');
  return buf;
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);

let dir: string;
let hub: Hub;
let server: Server;
let base: string;

async function start(opts: { maxBytes?: number; maxItems?: number } = {}) {
  dir = await mkdtemp(join(tmpdir(), 'syncdeck-test-'));
  hub = new Hub(new MemoryStore(), Date.now, new MediaLibrary({ dir, ...opts }));
  await hub.ready;
  server = createServer(async (req, res) => {
    if (!(await handleApiRequest(req, res, () => hub))) res.writeHead(404).end();
  });
  attachRealtime(server, () => hub);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => start());

afterEach(async () => {
  delete process.env.ALLOWED_ORIGINS;
  await hub.close();
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

function upload(body: Buffer, opts: { type?: string; title?: string; durationMs?: number | string; origin?: string } = {}) {
  const qs = new URLSearchParams({ title: opts.title ?? 'My clip', durationMs: String(opts.durationMs ?? 12_345) });
  return fetch(`${base}/api/videos?${qs}`, {
    method: 'POST',
    headers: { 'content-type': opts.type ?? 'video/mp4', ...(opts.origin ? { origin: opts.origin } : {}) },
    body: new Uint8Array(body),
  });
}

async function controller() {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws`);
  const messages: ServerMessage[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'hello', role: 'controller', clientId: 'ctl-test' }));
  const waitFor = async (pred: (m: ServerMessage) => boolean, from = 0) => {
    for (let i = 0; i < 100; i++) {
      const hit = messages.slice(from).find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timeout; got ${messages.map((m) => m.type)}`);
  };
  await waitFor((m) => m.type === 'welcome');
  return { ws, messages, waitFor };
}

describe('container signature check', () => {
  it('recognises MP4/MOV, WebM and Ogg and refuses mismatches', () => {
    expect(looksLikeVideo(fakeMp4(64), 'video/mp4')).toBe(true);
    expect(looksLikeVideo(fakeMp4(64), 'video/quicktime')).toBe(true);
    expect(looksLikeVideo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]), 'video/webm')).toBe(true);
    expect(looksLikeVideo(Buffer.from('OggS\0\0\0\0', 'latin1'), 'video/ogg')).toBe(true);
    expect(looksLikeVideo(Buffer.from('<html><body>hi</body>', 'latin1'), 'video/mp4')).toBe(false);
    expect(looksLikeVideo(fakeMp4(64), 'video/webm')).toBe(false);
  });
});

describe('uploads', () => {
  it('stores an upload, lists it and pushes the new catalog to controllers', async () => {
    const ctl = await controller();
    const from = ctl.messages.length;
    const res = await upload(fakeMp4(), { title: 'Launch Reel' });
    expect(res.status).toBe(201);
    const info = (await res.json()) as VideoInfo;
    expect(info).toMatchObject({ kind: 'upload', title: 'Launch Reel', durationMs: 12_345, sizeBytes: 4096, mimeType: 'video/mp4' });
    expect(info.src).toMatch(/^\/api\/media\/u-[a-z0-9]{10}\.mp4$/);

    const list = (await (await fetch(`${base}/api/videos`)).json()) as { videos: VideoInfo[] };
    expect(list.videos.map((v) => v.id)).toContain(info.id);

    const catalog = await ctl.waitFor((m) => m.type === 'catalog', from);
    expect(catalog.type === 'catalog' && catalog.videos.some((v) => v.id === info.id)).toBe(true);
    ctl.ws.close();
  });

  it('serves uploads with range requests so displays can seek', async () => {
    const body = fakeMp4(4096);
    const info = (await (await upload(body)).json()) as VideoInfo;
    const url = base + info.src;

    const full = await fetch(url);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await full.arrayBuffer()).equals(body)).toBe(true);

    const part = await fetch(url, { headers: { range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 100-199/4096');
    expect(Buffer.from(await part.arrayBuffer()).equals(body.subarray(100, 200))).toBe(true);

    const suffix = await fetch(url, { headers: { range: 'bytes=-10' } });
    expect(suffix.headers.get('content-range')).toBe('bytes 4086-4095/4096');

    expect((await fetch(url, { headers: { range: 'bytes=9999-' } })).status).toBe(416);
    expect((await fetch(`${base}/api/media/..%2Fetc%2Fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/api/media/u-0000000000.mp4`)).status).toBe(404);
  });

  it('can be put on air; the state carries its duration for the timeline', async () => {
    const info = (await (await upload(fakeMp4(), { durationMs: 7_000 })).json()) as VideoInfo;
    const ctl = await controller();
    ctl.ws.send(JSON.stringify({ type: 'command', commandId: 'l', command: { action: 'load', videoId: info.id } }));
    const ack = await ctl.waitFor((m) => m.type === 'ack');
    expect(ack).toMatchObject({ ok: true });
    const state = (await hub.snapshot()).state;
    expect(state.video).toMatchObject({ id: info.id, kind: 'upload', durationMs: 7_000 });
    // Play from 6 s; 5 s later the expected position is clamped to the 7 s end.
    ctl.ws.send(JSON.stringify({ type: 'command', commandId: 's', command: { action: 'seek', positionMs: 6_000 } }));
    ctl.ws.send(JSON.stringify({ type: 'command', commandId: 'p', command: { action: 'play' } }));
    await ctl.waitFor((m) => m.type === 'ack' && m.commandId === 'p');
    const playing = (await hub.snapshot()).state;
    expect(expectedPosition(playing, playing.anchorServerTime + 5_000)).toBe(7_000);
    ctl.ws.close();
  });

  it('refuses to delete the video on air, deletes it otherwise', async () => {
    const info = (await (await upload(fakeMp4())).json()) as VideoInfo;
    const ctl = await controller();
    ctl.ws.send(JSON.stringify({ type: 'command', commandId: 'l', command: { action: 'load', videoId: info.id } }));
    await ctl.waitFor((m) => m.type === 'ack');
    const blocked = await fetch(`${base}/api/videos/${info.id}`, { method: 'DELETE' });
    expect(blocked.status).toBe(409);

    ctl.ws.send(JSON.stringify({ type: 'command', commandId: 'b', command: { action: 'load', videoId: 'color-bars' } }));
    await ctl.waitFor((m) => m.type === 'ack' && m.commandId === 'b');
    expect((await fetch(`${base}/api/videos/${info.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(base + info.src)).status).toBe(404);
    expect((await fetch(`${base}/api/videos/${info.id}`, { method: 'DELETE' })).status).toBe(404);
    ctl.ws.close();
  });

  it('rejects unsupported types, fake content, bad durations and empty bodies', async () => {
    expect((await upload(fakeMp4(), { type: 'image/png' })).status).toBe(415);
    expect((await upload(Buffer.from('<html>definitely not a video</html>'.repeat(4)))).status).toBe(415);
    expect((await upload(fakeMp4(), { durationMs: 'abc' })).status).toBe(400);
    expect((await upload(fakeMp4(), { durationMs: 10 })).status).toBe(400);
    expect((await upload(Buffer.alloc(0))).status).toBe(400);
    // Strict validation: bad titles are rejected, not cleaned up.
    expect((await upload(fakeMp4(), { title: 'Launch\u0007 Reel' })).status).toBe(400);
    expect((await upload(fakeMp4(), { title: '  padded  ' })).status).toBe(400);
    expect((await upload(fakeMp4(), { title: 'x'.repeat(81) })).status).toBe(400);
    expect((await upload(fakeMp4(), { durationMs: '1e4' })).status).toBe(400);
    const extra = await fetch(`${base}/api/videos?title=a&durationMs=5000&admin=1`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: new Uint8Array(fakeMp4()) });
    expect(extra.status).toBe(400);
    expect((await fetch(`${base}/api/videos/../../etc`, { method: 'DELETE' })).status).toBe(404);
    expect((await fetch(`${base}/api/videos/U-BAD`, { method: 'DELETE' })).status).toBe(400);
    const list = (await (await fetch(`${base}/api/videos`)).json()) as { videos: VideoInfo[] };
    expect(list.videos.filter((v) => v.kind === 'upload')).toEqual([]);
  });

  it('accepts a JPEG poster and refuses anything else', async () => {
    const info = (await (await upload(fakeMp4())).json()) as VideoInfo;
    const bad = await fetch(`${base}/api/videos/${info.id}/poster`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(fakeMp4(300)) });
    expect(bad.status).toBe(415);
    const ok = await fetch(`${base}/api/videos/${info.id}/poster`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(JPEG) });
    expect(ok.status).toBe(200);
    const updated = (await ok.json()) as VideoInfo;
    expect(updated.poster).toMatch(new RegExp(`^/api/media/${info.id}\\.jpg\\?v=[a-z0-9]+$`));
    expect((await fetch(base + updated.poster)).headers.get('content-type')).toBe('image/jpeg');
    // Replacing the poster yields a new URL, so immutable caching cannot serve a stale image.
    await new Promise((r) => setTimeout(r, 5));
    const again = await fetch(`${base}/api/videos/${info.id}/poster`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(JPEG) });
    expect(((await again.json()) as VideoInfo).poster).not.toBe(updated.poster);
  });

  it('answers CORS preflight and enforces the origin allowlist on uploads', async () => {
    const pre = await fetch(`${base}/api/videos`, { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toContain('POST');
    process.env.ALLOWED_ORIGINS = 'https://sayantansikdar.github.io';
    expect((await upload(fakeMp4(), { origin: 'https://evil.example' })).status).toBe(403);
    expect((await upload(fakeMp4(), { origin: 'https://sayantansikdar.github.io' })).status).toBe(201);
  });

  it('rebuilds the catalog from disk after a restart', async () => {
    const info = (await (await upload(fakeMp4())).json()) as VideoInfo;
    const reloaded = new MediaLibrary({ dir });
    await reloaded.ready;
    expect(reloaded.get(info.id)).toMatchObject({ title: 'My clip', durationMs: 12_345 });
  });
});

describe('upload limits', () => {
  beforeEach(async () => {
    // Replace the default server with one using tiny limits.
    await hub.close();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
    await start({ maxBytes: 2048, maxItems: 2 });
  });

  it('refuses files over the size limit', async () => {
    expect((await upload(fakeMp4(4096))).status).toBe(413);
  });

  it('evicts the oldest upload that is not on air', async () => {
    const first = (await (await upload(fakeMp4(1024), { title: 'one' })).json()) as VideoInfo;
    const ctl = await controller();
    ctl.ws.send(JSON.stringify({ type: 'command', commandId: 'l', command: { action: 'load', videoId: first.id } }));
    await ctl.waitFor((m) => m.type === 'ack');
    const second = (await (await upload(fakeMp4(1024), { title: 'two' })).json()) as VideoInfo;
    const third = (await (await upload(fakeMp4(1024), { title: 'three' })).json()) as VideoInfo;
    const ids = hub.catalog().filter((v) => v.kind === 'upload').map((v) => v.id);
    // "one" is oldest but on air, so "two" goes.
    expect(ids.sort()).toEqual([first.id, third.id].sort());
    expect(ids).not.toContain(second.id);
    ctl.ws.close();
  });
});
