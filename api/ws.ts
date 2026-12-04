// Vercel Function: the WebSocket endpoint (/api/ws). Fluid compute lets one
// instance hold many sockets; instances share state through Redis (see
// server/redisStore.ts). Plain HTTP requests get 426 Upgrade Required.
import { createServer } from 'node:http';
import { attachRealtime } from '../server/realtime.js';

const server = createServer((_req, res) => {
  res.writeHead(426, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end('{"error":"This endpoint only accepts WebSocket upgrades."}');
});

attachRealtime(server);

export default server;
