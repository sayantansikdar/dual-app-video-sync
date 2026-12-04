import WebSocket from 'ws';
const r = await new Promise((resolve) => {
  const ws = new WebSocket('wss://dual-app-video-sync.onrender.com/api/ws');
  ws.once('open', () => { ws.terminate(); resolve('open'); });
  ws.once('unexpected-response', (_q, res) => resolve(String(res.statusCode) + ' retry-after=' + res.headers['retry-after']));
  ws.once('error', () => resolve('err'));
});
console.log(r); process.exit(0);
