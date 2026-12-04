import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { WebSocketServer } from 'ws';
import { MAX_MESSAGE_BYTES, WS_PATH } from '../shared/protocol.js';
import { UPLOAD_LIMITS } from '../shared/videos.js';
import { Hub } from './hub.js';
import { MediaLibrary, UploadError } from './media.js';
import { RedisStore } from './redisStore.js';
import { MemoryStore, type Store } from './store.js';

export function createStoreFromEnv(): Store {
  const url = process.env.REDIS_URL || process.env.KV_URL;
  if (url) return new RedisStore(url, process.env.REDIS_PREFIX || 'vsync:');
  // Correct for a single server process (local, or one Render instance). Run
  // several instances only with REDIS_URL set.
  return new MemoryStore();
}

// One hub per process, created lazily.
let hub: Hub | null = null;
export function getHub(): Hub {
  hub ??= new Hub(createStoreFromEnv(), Date.now, new MediaLibrary());
  return hub;
}

/** Wires WebSocket upgrades on WS_PATH and the JSON API onto an http.Server. */
export function attachRealtime(server: Server, getHubFn: () => Hub = getHub) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
    if (path !== WS_PATH || !isAllowedOrigin(req)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      getHubFn().handleConnection(ws, String(req.headers['user-agent'] ?? ''));
    });
  });

  return wss;
}

/**
 * Optional allowlist (ALLOWED_ORIGINS, comma separated) for browser WebSocket
 * connections, e.g. the GitHub Pages origin. Pages served by this same server
 * are always allowed; non-browser clients send no Origin and are allowed.
 */
function isAllowedOrigin(req: IncomingMessage): boolean {
  const list = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const origin = req.headers.origin;
  if (list.length === 0 || !origin) return true;
  if (list.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** Returns true if the request was an API request and has been answered. */
export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  getHubFn: () => Hub = getHub,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.startsWith('/api/')) return false;
  const method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, CORS_PREFLIGHT).end();
    return true;
  }
  if (path === WS_PATH) {
    sendJson(res, 426, { error: 'This endpoint only accepts WebSocket upgrades.' });
    return true;
  }
  if (path === '/api/state' || path === '/api/health') {
    await respondSnapshot(res, path === '/api/health' ? 'health' : 'state', getHubFn);
    return true;
  }

  const media = getHubFn().media;
  const mediaFile = /^\/api\/media\/([^/]+)$/.exec(path);
  if (mediaFile && media && (method === 'GET' || method === 'HEAD')) {
    await media.serve(req, res, mediaFile[1]);
    return true;
  }

  if (path === '/api/videos' && method === 'GET') {
    sendJson(res, 200, { videos: getHubFn().catalog() });
    return true;
  }

  const poster = /^\/api\/videos\/([^/]+)\/poster$/.exec(path);
  const one = /^\/api\/videos\/([^/]+)$/.exec(path);
  const mutating =
    (path === '/api/videos' && method === 'POST') || (poster && method === 'POST') || (one && method === 'DELETE');
  if (!mutating) {
    sendJson(res, 404, { error: 'not found' });
    return true;
  }
  if (!media) {
    sendJson(res, 501, { error: 'Uploads are not enabled on this server.' });
    return true;
  }
  if (!isAllowedOrigin(req)) {
    req.resume();
    sendJson(res, 403, { error: 'Origin not allowed.' });
    return true;
  }

  try {
    const hub = getHubFn();
    if (path === '/api/videos') {
      const info = await media.add(req, parseUploadMeta(req, url), await hub.onAirVideoId());
      await hub.catalogChanged();
      sendJson(res, 201, info);
    } else if (poster) {
      const info = await media.setPoster(poster[1], req);
      await hub.catalogChanged();
      sendJson(res, 200, info);
    } else if (one) {
      const id = one[1];
      if (!media.get(id)) throw new UploadError(404, 'No such upload.');
      if ((await hub.onAirVideoId()) === id) {
        throw new UploadError(409, 'This video is on air. Load another video before removing it.');
      }
      await media.remove(id);
      await hub.catalogChanged();
      sendJson(res, 200, { ok: true });
    }
  } catch (err) {
    if (!req.complete) {
      // Rejected before the body was read: drain it so the browser receives
      // this response instead of a connection reset, then close.
      res.setHeader('connection', 'close');
      req.resume();
    }
    if (err instanceof UploadError) {
      sendJson(res, err.status, { error: err.message });
    } else {
      console.error('[api] upload failed', err);
      sendJson(res, 500, { error: 'Upload failed.' });
    }
  }
  return true;
}

const CORS_PREFLIGHT = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '600',
};

function parseUploadMeta(req: IncomingMessage, url: URL) {
  const mimeType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const durationMs = Number(url.searchParams.get('durationMs'));
  if (!Number.isFinite(durationMs) || durationMs < UPLOAD_LIMITS.MIN_DURATION_MS || durationMs > UPLOAD_LIMITS.MAX_DURATION_MS) {
    throw new UploadError(400, 'Missing or invalid video duration.');
  }
  const title =
    (url.searchParams.get('title') ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, UPLOAD_LIMITS.MAX_TITLE_LENGTH) || 'Untitled video';
  return { title, durationMs, mimeType };
}

export async function respondSnapshot(
  res: ServerResponse,
  kind: 'state' | 'health',
  getHubFn: () => Hub = getHub,
): Promise<void> {
  try {
    const snap = await getHubFn().snapshot();
    sendJson(res, 200, kind === 'health' ? { ok: true, storeMode: snap.storeMode, serverTime: snap.serverTime } : snap);
  } catch (err) {
    console.error('[api] snapshot failed', err);
    sendJson(res, 503, { ok: false, error: 'state store unavailable' });
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  // Read-only diagnostics, so any origin (e.g. the GitHub Pages frontend) may read them.
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(body));
}
