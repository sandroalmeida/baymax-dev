import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { devProxyOrigin } from '../src/server/localAccess.ts';

const currentDir = import.meta.dirname;
const DAEMON_PORT = process.env.BAYMAX_PORT ?? '4000';
const DAEMON_ORIGIN = `http://127.0.0.1:${DAEMON_PORT}`;

// The daemon accepts writes and WebSocket upgrades only from its own origin. The dev UI's own
// requests are presented as that origin; every other Origin is forwarded unchanged, so a
// cross-site or DNS-rebinding page reaching the dev port is still rejected by the daemon.
// (Vite does not check Host or Origin on proxied WebSocket upgrades.)
function daemonProxy(target: string, ws = false): ProxyOptions {
  const forward = (
    proxyReq: { setHeader(name: string, value: string): void },
    req: IncomingMessage,
  ) => {
    const origin = devProxyOrigin(req.headers.origin, req.socket.localPort, DAEMON_ORIGIN);
    if (origin !== undefined) proxyReq.setHeader('origin', origin);
  };
  return {
    target,
    ws,
    changeOrigin: true,
    configure: (proxy) => {
      proxy.on('proxyReq', forward);
      proxy.on('proxyReqWs', forward);
    },
  };
}

export default defineConfig({
  root: path.resolve(currentDir),
  plugins: [react()],
  build: {
    outDir: path.resolve(currentDir, 'dist'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    // Vite's default CORS answers any localhost origin, which would let other local pages read
    // daemon GET responses through the dev port. The dev UI is same-origin and needs none.
    cors: false,
    proxy: {
      '/api': daemonProxy(DAEMON_ORIGIN),
      '/docs': daemonProxy(DAEMON_ORIGIN),
      // Documents addressed by project (`/projects/<id>/docs/…`); other paths stay with the SPA.
      '^/projects/[^/]+/docs(/|$)': daemonProxy(DAEMON_ORIGIN),
      '/ws': daemonProxy(`ws://127.0.0.1:${DAEMON_PORT}`, true),
    },
  },
});
