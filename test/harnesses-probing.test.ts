import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { buildApp, createDaemonServer } from '../src/server/index.js';
import {
  findExecutable,
  probeAllHarnesses,
  probeHarness,
  SUPPORTED_HARNESS_KINDS,
  type HarnessProbeResult,
} from '../src/supervisor/index.js';

describe('Harnesses Probing REST Endpoint & Detector (M1.3·3)', () => {
  describe('findExecutable', () => {
    it('finds standard system executables in PATH', () => {
      const nodePath = findExecutable('node');
      expect(nodePath).not.toBeNull();
      expect(typeof nodePath).toBe('string');
      expect(fs.existsSync(nodePath!)).toBe(true);
    });

    it('returns null for nonexistent commands', () => {
      const result = findExecutable('definitely_nonexistent_cli_xyz_98765');
      expect(result).toBeNull();
    });

    it('resolves direct executable path', () => {
      const nodePath = process.execPath;
      const found = findExecutable(nodePath);
      expect(found).toBe(nodePath);
    });
  });

  describe('probeHarness', () => {
    it('reports missing binary with available: false and installHint', async () => {
      const result = await probeHarness('agy', {
        envPath: '/empty/directory/that/does/not/exist',
      });

      expect(result.kind).toBe('agy');
      expect(result.name).toBe('Antigravity CLI');
      expect(result.command).toBe('agy');
      expect(result.available).toBe(false);
      expect(result.path).toBeUndefined();
      expect(result.version).toBeUndefined();
      expect(result.installHint).toContain('antigravity.google');
    });

    it('detects available binary and extracts version string', async () => {
      // Create a temporary mock executable script
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-probe-test-'));
      const mockScript = path.join(tmpDir, 'mock-opencode');
      fs.writeFileSync(mockScript, '#!/bin/sh\necho "opencode version 3.2.1"\n', {
        mode: 0o755,
      });

      const result = await probeHarness('opencode', {
        customPaths: {
          opencode: mockScript,
        },
      });

      expect(result.kind).toBe('opencode');
      expect(result.name).toBe('OpenCode Interpreter');
      expect(result.available).toBe(true);
      expect(result.path).toBe(mockScript);
      expect(result.version).toBe('opencode version 3.2.1');

      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('guards against hanging version probes using timeout', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-probe-timeout-'));
      const hangingScript = path.join(tmpDir, 'mock-hanging');
      fs.writeFileSync(hangingScript, '#!/bin/sh\nsleep 10\necho "done"\n', {
        mode: 0o755,
      });

      const result = await probeHarness('claude', {
        customPaths: {
          claude: hangingScript,
        },
        timeoutMs: 200,
      });

      expect(result.available).toBe(true);
      expect(result.path).toBe(hangingScript);
      expect(result.version).toBe('unknown');

      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
  });

  describe('probeAllHarnesses', () => {
    it('returns results for all 4 supported harness kinds', async () => {
      const results = await probeAllHarnesses();
      expect(results).toHaveLength(4);
      const kinds = results.map((r) => r.kind);
      expect(kinds).toEqual(expect.arrayContaining(SUPPORTED_HARNESS_KINDS));

      for (const item of results) {
        expect(typeof item.kind).toBe('string');
        expect(typeof item.name).toBe('string');
        expect(typeof item.command).toBe('string');
        expect(typeof item.available).toBe('boolean');
        if (item.available) {
          expect(typeof item.path).toBe('string');
          expect(typeof item.version).toBe('string');
        } else {
          expect(typeof item.installHint).toBe('string');
        }
      }
    });
  });

  describe('Fastify REST route GET /api/harnesses', () => {
    it('responds with HTTP 200 and probe array matching schema', async () => {
      const db = createDatabaseManager({ dbPath: ':memory:' });
      const app = buildApp({ db });

      const response = await app.inject({
        method: 'GET',
        url: '/api/harnesses',
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body) as HarnessProbeResult[];
      expect(Array.isArray(data)).toBe(true);
      expect(data).toHaveLength(4);

      const kinds = data.map((h) => h.kind);
      expect(kinds).toEqual(expect.arrayContaining(['claude', 'codex', 'opencode', 'agy']));

      await app.close();
    });

    it('GET /harnesses alias responds with HTTP 200', async () => {
      const app = buildApp();
      const response = await app.inject({
        method: 'GET',
        url: '/harnesses',
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body);
      expect(Array.isArray(data)).toBe(true);
      expect(data).toHaveLength(4);

      await app.close();
    });

    it('live daemon server responds on /api/harnesses via socket', async () => {
      const db = createDatabaseManager({ dbPath: ':memory:' });
      const daemon = createDaemonServer({ port: 0, host: '127.0.0.1', db });
      const address = await daemon.start();

      const res = await fetch(`${address}/api/harnesses`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as HarnessProbeResult[];
      expect(Array.isArray(data)).toBe(true);
      expect(data).toHaveLength(4);

      await daemon.stop();
    });
  });
});
