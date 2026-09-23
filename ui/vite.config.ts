import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

const currentDir = import.meta.dirname;

export default defineConfig({
  root: path.resolve(currentDir),
  plugins: [react()],
  build: {
    outDir: path.resolve(currentDir, 'dist'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4000',
      '/docs': 'http://127.0.0.1:4000',
      '/ws': {
        target: 'ws://127.0.0.1:4000',
        ws: true,
      },
    },
  },
});
