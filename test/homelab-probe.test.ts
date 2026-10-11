import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/index.js';
import {
  DEFAULT_HOMELAB_PROBE_TIMEOUT_MS,
  probeAllHomeLabServers,
  probeHomeLabServer,
} from '../src/supervisor/index.js';
import type { HomeLabProbeSummary } from '../src/supervisor/types.js';

describe('HomeLab Endpoint Health Probe (M5.1·2)', () => {
  let mockServer: http.Server;
  let mockServerPort: number;
  let mockServerUrl: string;

  beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'gemma-4-26b', object: 'model' },
              { id: 'qwen-3.8-27b', object: 'model' },
            ],
          }),
        );
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const address = mockServer.address() as { port: number };
        mockServerPort = address.port;
        mockServerUrl = `http://127.0.0.1:${mockServerPort}/v1`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      mockServer.close(() => resolve());
    });
  });

  describe('Configuration & Constants', () => {
    it('enforces strict default probe timeout of 2000ms (2 seconds)', () => {
      expect(DEFAULT_HOMELAB_PROBE_TIMEOUT_MS).toBe(2000);
    });
  });

  describe('probeHomeLabServer', () => {
    it('returns online: true, latency, and model list for healthy server over loopback', async () => {
      const result = await probeHomeLabServer('mock-node', mockServerUrl);

      expect(result.server).toBe('mock-node');
      expect(result.url).toBe(mockServerUrl);
      expect(result.online).toBe(true);
      expect(result.latencyMs).toBeGreaterThan(0);
      expect(result.models).toContain('gemma-4-26b');
      expect(result.models).toContain('qwen-3.8-27b');
      expect(result.error).toBeUndefined();
      expect(result.checkedAt).toBeDefined();
    });

    it('extracts models formatted as array of strings or objects', async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            models: ['qwen-3.8-27b', 'custom-coder-v1'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

      const result = await probeHomeLabServer('tesla-server', 'http://tesla-server:8080/v1', {
        fetchFn: mockFetch,
      });

      expect(result.online).toBe(true);
      expect(result.models).toEqual(['qwen-3.8-27b', 'custom-coder-v1']);
    });

    it('enforces timeout and returns online: false when response exceeds timeout', async () => {
      const mockDelayedFetch: typeof fetch = async (_url, init) => {
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
          }, 100);

          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      };

      const result = await probeHomeLabServer('slow-node', 'http://slow-node:8080/v1', {
        timeoutMs: 25,
        fetchFn: mockDelayedFetch,
      });

      expect(result.online).toBe(false);
      expect(result.models).toHaveLength(0);
      expect(result.error).toContain('timed out after 25ms');
    });

    it('handles connection refused and network errors gracefully without crashing', async () => {
      const mockFailingFetch: typeof fetch = async () => {
        throw new Error('connect ECONNREFUSED 100.64.0.1:8080');
      };

      const result = await probeHomeLabServer('offline-node', 'http://offline-node:8080/v1', {
        fetchFn: mockFailingFetch,
      });

      expect(result.online).toBe(false);
      expect(result.models).toHaveLength(0);
      expect(result.error).toBe('Unable to discover server models');
      expect(result.latencyMs).toBeGreaterThanOrEqual(1);
    });

    it('reports offline status for non-200 HTTP responses', async () => {
      const mock503Fetch: typeof fetch = async () =>
        new Response(JSON.stringify({ error: 'GPU VRAM Full' }), {
          status: 503,
          statusText: 'Service Unavailable',
        });

      const result = await probeHomeLabServer('busy-node', 'http://busy-node:8080/v1', {
        fetchFn: mock503Fetch,
      });

      expect(result.online).toBe(false);
      expect(result.error).toBe('HTTP 503');
    });
  });

  describe('probeAllHomeLabServers', () => {
    it('aggregates probe results across all configured nodes', async () => {
      const mockFetch: typeof fetch = async (input) => {
        const urlStr = String(input);
        if (urlStr.includes('llm-server')) {
          return new Response(JSON.stringify({ data: [{ id: 'gemma-4-26b' }] }), { status: 200 });
        }
        if (urlStr.includes('tesla-server')) {
          return new Response(JSON.stringify({ data: [{ id: 'qwen-3.8-27b' }] }), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      };

      const summary = await probeAllHomeLabServers({ fetchFn: mockFetch });

      expect(summary.totalCount).toBe(2);
      expect(summary.onlineCount).toBe(2);
      expect(summary.allOnline).toBe(true);
      expect(summary.servers).toHaveLength(2);

      const llm = summary.servers.find((s) => s.server === 'llm-server');
      expect(llm?.online).toBe(true);
      expect(llm?.models).toContain('gemma-4-26b');

      const tesla = summary.servers.find((s) => s.server === 'tesla-server');
      expect(tesla?.online).toBe(true);
      expect(tesla?.models).toContain('qwen-3.8-27b');
    });

    it('accurately reports mixed online/offline cluster statuses', async () => {
      const mockMixedFetch: typeof fetch = async (input) => {
        const urlStr = String(input);
        if (urlStr.includes('llm-server')) {
          return new Response(JSON.stringify({ data: [{ id: 'gemma-4-26b' }] }), { status: 200 });
        }
        throw new Error('Host unreachable');
      };

      const summary = await probeAllHomeLabServers({ fetchFn: mockMixedFetch });

      expect(summary.totalCount).toBe(2);
      expect(summary.onlineCount).toBe(1);
      expect(summary.allOnline).toBe(false);

      const llm = summary.servers.find((s) => s.server === 'llm-server');
      expect(llm?.online).toBe(true);

      const tesla = summary.servers.find((s) => s.server === 'tesla-server');
      expect(tesla?.online).toBe(false);
      expect(tesla?.error).toBe('Unable to discover server models');
    });
  });

  describe('REST Endpoint /api/homelab/health', () => {
    it('GET /api/homelab/health responds with HTTP 200 and live health summary', async () => {
      const app = buildApp();
      const response = await app.inject({
        method: 'GET',
        url: '/api/homelab/health',
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body) as HomeLabProbeSummary;
      expect(data).toBeDefined();
      expect(Array.isArray(data.servers)).toBe(true);
      expect(data.servers).toHaveLength(2);
      expect(typeof data.allOnline).toBe('boolean');
      expect(typeof data.onlineCount).toBe('number');
      expect(typeof data.totalCount).toBe('number');
      expect(data.checkedAt).toBeDefined();

      await app.close();
    });

    it('GET /homelab/health alias responds with HTTP 200', async () => {
      const app = buildApp();
      const response = await app.inject({
        method: 'GET',
        url: '/homelab/health',
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body) as HomeLabProbeSummary;
      expect(data.servers).toHaveLength(2);

      await app.close();
    });
  });

  describe('Mutation Safeguard', () => {
    it('strictly locks probe timeout constant to 2000', () => {
      const expectedTimeout = 2000;
      expect(DEFAULT_HOMELAB_PROBE_TIMEOUT_MS).toBe(expectedTimeout);
    });
  });
});
