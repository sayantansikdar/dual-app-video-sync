import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Content-Security-Policy for production builds. GitHub Pages cannot send
 * response headers, so the policy is a <meta> tag. It allows exactly this
 * site plus the realtime server (VITE_WS_URL) for sockets, uploads, media and
 * thumbnails; blob: covers the local upload preview and the timer Worker.
 * Dev builds skip it because Vite's dev server relies on inline scripts.
 */
function contentSecurityPolicy(): Plugin {
  return {
    name: 'syncdeck-csp',
    apply: 'build',
    transformIndexHtml() {
      const ws = process.env.VITE_WS_URL;
      const server = ws ? new URL(ws) : null;
      const http = server ? `${server.protocol === 'wss:' ? 'https:' : 'http:'}//${server.host}` : '';
      const sock = server ? `${server.protocol}//${server.host}` : '';
      const policy = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        `img-src 'self' data: blob: ${http}`,
        `media-src 'self' blob: ${http}`,
        `connect-src 'self' ${http} ${sock}`,
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        ...(server?.protocol === 'wss:' ? ['upgrade-insecure-requests'] : []),
      ]
        .map((d) => d.replace(/\s+/g, ' ').trim())
        .join('; ');
      return [
        { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policy }, injectTo: 'head-prepend' },
        { tag: 'meta', attrs: { name: 'referrer', content: 'strict-origin-when-cross-origin' }, injectTo: 'head-prepend' },
      ];
    },
  };
}

export default defineConfig({
  // GitHub Pages serves project sites from /<repo>/; the Pages workflow sets
  // BASE_PATH. Everything else (dev, the Node server) serves from the root.
  base: process.env.BASE_PATH || '/',
  plugins: [react(), contentSecurityPolicy()],
  server: {
    port: 5173,
    proxy: {
      // The local realtime server (server/local.ts) owns /api, including the
      // WebSocket upgrade on /api/ws.
      '/api': { target: 'http://localhost:8787', ws: true },
    },
  },
  build: { target: 'es2022' },
});
