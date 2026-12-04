// Local server: one Node process serving the WebSocket endpoint, the JSON API
// and (with NODE_ENV=production) the built SPA. In development Vite serves the
// frontend on :5173 and proxies /api here.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sirv from 'sirv';
import { attachRealtime, getHub, handleApiRequest, sendJson } from './realtime.js';

const port = Number(process.env.PORT ?? (process.env.NODE_ENV === 'production' ? 3000 : 8787));
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const serveStatic =
  process.env.NODE_ENV === 'production' && existsSync(dist)
    ? sirv(dist, { single: true, etag: true, gzip: true })
    : null;

const server = createServer(async (req, res) => {
  try {
    if (await handleApiRequest(req, res)) return;
    if (serveStatic) return serveStatic(req, res);
    res.writeHead(404).end();
  } catch (err) {
    // Full detail in the server log; the client only ever sees a generic message.
    console.error('[server] unhandled request error', err);
    sendJson(res, 500, { error: 'Something went wrong. Please try again.' });
  }
});

process.on('unhandledRejection', (err) => console.error('[server] unhandled rejection', err));
process.on('uncaughtException', (err) => {
  console.error('[server] uncaught exception, exiting so the platform restarts cleanly', err);
  process.exit(1);
});

attachRealtime(server);
await getHub().ready;

server.listen(port, () => {
  console.log(`[server] listening on http://localhost:${port} (store: ${getHub().store.mode})`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await getHub().close();
    server.close();
    process.exit(0);
  });
}
