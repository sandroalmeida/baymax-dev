import path from 'node:path';
import { defineConfig } from 'vitest/config';

const dirname = import.meta.dirname;

export default defineConfig({
  resolve: {
    alias: {
      '@server': path.resolve(dirname, './src/server'),
      '@supervisor': path.resolve(dirname, './src/supervisor'),
      '@catalog': path.resolve(dirname, './src/catalog'),
      '@db': path.resolve(dirname, './src/db'),
      '@types': path.resolve(dirname, './src/types'),
    },
  },
  test: {
    environment: 'node',
    globals: true,
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
  },
});
