import os from 'node:os';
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
    // The suite's own Baymax data directory: a test that takes the default never writes to the
    // real one (~/.baymax), where an installed daemon keeps its database.
    // And its own home for the agents' folders: a test that takes align's default never writes
    // into the real ~/.claude/skills or ~/.codex/skills.
    env: {
      BAYMAX_HOME: path.join(os.tmpdir(), 'baymax-test-home'),
      BAYMAX_AGENTS_HOME: path.join(os.tmpdir(), 'baymax-test-agents-home'),
      BAYMAX_DISABLE_AUTOMATIC_MODEL_REFRESH: '1',
    },
    // Only UI tests opt in to happy-dom (per-file pragma); they never load pages over the network.
    environmentOptions: {
      happyDOM: {
        settings: {
          // Child frames never navigate, so the task viewer's iframe neither fetches nor logs.
          navigation: { disableChildFrameNavigation: true },
          disableJavaScriptFileLoading: true,
          disableCSSFileLoading: true,
        },
      },
    },
    globals: true,
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
  },
});
