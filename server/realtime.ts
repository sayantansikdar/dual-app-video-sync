import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { WebSocketServer } from 'ws';
import { MAX_MESSAGE_BYTES, WS_PATH } from '../shared/protocol.js';
import { Hub } from './hub.js';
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
  hub ??= new Hub(createStoreFromEnv());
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
  const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
  if (path === WS_PATH) {
    sendJson(res, 426, { error: 'This endpoint only accepts WebSocket upgrades.' });
    return true;
  }
  if (path === '/api/state' || path === '/api/health') {
    await respondSnapshot(res, path === '/api/health' ? 'health' : 'state', getHubFn);
    return true;
  }
  return false;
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
