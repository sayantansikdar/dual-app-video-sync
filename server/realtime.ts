import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { WebSocketServer } from 'ws';
import { MAX_MESSAGE_BYTES, WS_PATH } from '../shared/protocol.js';
import { isValidTitle, isValidUploadId } from '../shared/validate.js';
import { UPLOAD_LIMITS } from '../shared/videos.js';
import { SECURITY_HEADERS } from './headers.js';
import { Hub } from './hub.js';
import { MediaLibrary, UploadError } from './media.js';
import { clientIp, clientIpSource, Limits, type RateLimiter } from './rateLimit.js';
import { RedisStore } from './redisStore.js';
import { MemoryStore, type Store } from './store.js';

export function createStoreFromEnv(): Store {
  const url = process.env.REDIS_URL || process.env.KV_URL;
  if (url) return new RedisStore(url, process.env.REDIS_PREFIX || 'vsync:');
  // Correct for a single server process (local, or one Render instance). Run
  // several instances only with REDIS_URL set.
  return new MemoryStore();
}

// One hub and one set of rate limiters per process, created lazily.
let hub: Hub | null = null;
export function getHub(): Hub {
  hub ??= new Hub(createStoreFromEnv(), Date.now, new MediaLibrary());
  return hub;
}

let limits: Limits | null = null;
function getLimits(): Limits {
  limits ??= new Limits();
  return limits;
}

/** Test hook: rebuild limiters after changing RATE_* environment variables. */
export function resetLimits() {
  limits = null;
}

/** Wires WebSocket upgrades on WS_PATH onto an http.Server. */
export function attachRealtime(server: Server, getHubFn: () => Hub = getHub) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
    if (path !== WS_PATH || !isAllowedOrigin(req)) {
      socket.destroy();
      return;
    }
    const limited = getLimits().wsConnect.take(clientIp(req));
    if (!limited.ok) {
      const retry = Math.ceil(limited.retryAfterMs / 1000);
      socket.end(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retry}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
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
 * connections and uploads, e.g. the GitHub Pages origin. Pages served by this
 * same server are always allowed; non-browser clients send no Origin.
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

/** Takes a token or answers 429 with Retry-After. */
function allow(limiter: RateLimiter, req: IncomingMessage, res: ServerResponse): boolean {
  const d = limiter.take(clientIp(req));
  if (d.ok) return true;
  req.resume();
  res.setHeader('retry-after', String(Math.max(1, Math.ceil(d.retryAfterMs / 1000))));
  if (!req.complete) res.setHeader('connection', 'close');
  sendJson(res, 429, { error: 'Too many requests. Please slow down and try again shortly.' });
  return false;
}

/** Returns true if the request was an API request and has been answered. */
export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  getHubFn: () => Hub = getHub,
): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    sendJson(res, 400, { error: 'Bad request.' });
    return true;
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.startsWith('/api/')) return false;
  const method = req.method ?? 'GET';
  const rl = getLimits();

  if (method === 'OPTIONS') {
    res.writeHead(204, { ...SECURITY_HEADERS, ...CORS_PREFLIGHT }).end();
    return true;
  }
  if (path === WS_PATH) {
    sendJson(res, 426, { error: 'This endpoint only accepts WebSocket upgrades.' });
    return true;
  }

  const media = getHubFn().media;
  const mediaFile = /^\/api\/media\/([^/]+)$/.exec(path);
  if (mediaFile && media && (method === 'GET' || method === 'HEAD')) {
    if (!allow(rl.media, req, res)) return true;
    await media.serve(req, res, mediaFile[1]);
    return true;
  }

  // HEAD is answered like GET (Node drops the body), e.g. for uptime monitors.
  if ((method === 'GET' || method === 'HEAD') && (path === '/api/state' || path === '/api/health' || path === '/api/videos')) {
    if (!allow(rl.read, req, res)) return true;
    if (path === '/api/videos') sendJson(res, 200, { videos: getHubFn().catalog() });
    else await respondSnapshot(res, path === '/api/health' ? 'health' : 'state', getHubFn, req);
    return true;
  }

  const poster = /^\/api\/videos\/([^/]+)\/poster$/.exec(path);
  const one = /^\/api\/videos\/([^/]+)$/.exec(path);
  const isUpload = path === '/api/videos' && method === 'POST';
  const isPoster = !!poster && method === 'POST';
  const isDelete = !!one && method === 'DELETE';
  if (!isUpload && !isPoster && !isDelete) {
    req.resume();
    sendJson(res, 404, { error: 'Not found.' });
    return true;
  }
  if (!media) {
    req.resume();
    sendJson(res, 501, { error: 'Uploads are not enabled on this server.' });
    return true;
  }
  if (!isAllowedOrigin(req)) {
    req.resume();
    sendJson(res, 403, { error: 'Origin not allowed.' });
    return true;
  }
  if (!allow(isUpload ? rl.upload : rl.mutate, req, res)) return true;

  try {
    const hub = getHubFn();
    if (isUpload) {
      const info = await media.add(req, parseUploadMeta(req, url), await hub.onAirVideoId());
      await hub.catalogChanged();
      sendJson(res, 201, info);
    } else if (isPoster) {
      const id = poster![1];
      if (!isValidUploadId(id) || url.search) throw new UploadError(400, 'Invalid request.');
      const info = await media.setPoster(id, req);
      await hub.catalogChanged();
      sendJson(res, 200, info);
    } else {
      const id = one![1];
      if (!isValidUploadId(id) || url.search) throw new UploadError(400, 'Invalid request.');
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
      // Full detail goes to the server log only; the client gets a generic message.
      console.error('[api] request failed', err);
      sendJson(res, 500, { error: 'Something went wrong. Please try again.' });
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

/**
 * Strict: exactly `title` and `durationMs` in the query, each valid, and a
 * supported content type. Anything else is rejected, not cleaned up.
 */
function parseUploadMeta(req: IncomingMessage, url: URL) {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 2 || !keys.includes('title') || !keys.includes('durationMs')) {
    throw new UploadError(400, 'Expected exactly the title and durationMs parameters.');
  }
  const rawDuration = url.searchParams.get('durationMs')!;
  const durationMs = Number(rawDuration);
  if (
    !/^\d{1,9}$/.test(rawDuration) ||
    durationMs < UPLOAD_LIMITS.MIN_DURATION_MS ||
    durationMs > UPLOAD_LIMITS.MAX_DURATION_MS
  ) {
    throw new UploadError(400, 'Invalid video duration.');
  }
  const title = url.searchParams.get('title')!;
  if (!isValidTitle(title)) {
    throw new UploadError(400, `Title must be 1-${UPLOAD_LIMITS.MAX_TITLE_LENGTH} characters without control characters.`);
  }
  const mimeType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  return { title, durationMs, mimeType };
}

/**
 * Public read-only snapshot. Trimmed to what a dashboard needs: connection
 * IDs are internal and never leave the server.
 */
export async function respondSnapshot(
  res: ServerResponse,
  kind: 'state' | 'health',
  getHubFn: () => Hub = getHub,
  req?: IncomingMessage,
): Promise<void> {
  try {
    const snap = await getHubFn().snapshot();
    if (kind === 'health') {
      sendJson(res, 200, { ok: true, storeMode: snap.storeMode, serverTime: snap.serverTime, clientIp: req ? clientIpSource(req) : 'n/a' });
      return;
    }
    sendJson(res, 200, {
      serverTime: snap.serverTime,
      storeMode: snap.storeMode,
      state: snap.state,
      displays: snap.displays.map(({ connId: _connId, ...publicFields }) => publicFields),
    });
  } catch (err) {
    console.error('[api] snapshot failed', err);
    sendJson(res, 503, { ok: false, error: 'Service temporarily unavailable.' });
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return res.end();
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // Responses carry no credentials or private data, so any origin (the
    // GitHub Pages frontend) may read them.
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(body));
}
