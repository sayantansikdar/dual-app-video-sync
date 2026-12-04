import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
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
