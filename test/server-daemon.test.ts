import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import {
  buildApp,
  createDaemonServer,
  resolveServerConfig,
  startServer,
  stopServer,
  LOCALHOST_ORIGIN_REGEX,
} from '../src/server/index.js';

describe('Server Daemon & Gateway (M1.3·1)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.BAYMAX_PORT;
    delete process.env.BAYMAX_HOST;
    delete process.env.BAYMAX_DB_PATH;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('resolveServerConfig', () => {
    it('uses defaults when no options or env vars are provided', () => {
      const config = resolveServerConfig();
      expect(config.host).toBe('127.0.0.1');
      expect(config.port).toBe(4000);
      expect(config.dbPath).toContain('baymax.db');
    });

    it('respects BAYMAX_PORT and BAYMAX_HOST environment variables', () => {
      process.env.BAYMAX_HOST = '127.0.0.1';
      process.env.BAYMAX_PORT = '4999';
      process.env.BAYMAX_DB_PATH = '/tmp/custom-baymax.db';

      const config = resolveServerConfig();
      expect(config.host).toBe('127.0.0.1');
      expect(config.port).toBe(4999);
      expect(config.dbPath).toBe('/tmp/custom-baymax.db');
    });

    it('explicit options take precedence over environment variables', () => {
      process.env.BAYMAX_HOST = '127.0.0.1';
      process.env.BAYMAX_PORT = '4999';

      const config = resolveServerConfig({ host: 'localhost', port: 4200 });
      expect(config.host).toBe('localhost');
      expect(config.port).toBe(4200);
    });

    it('ignores invalid non-numeric BAYMAX_PORT', () => {
      process.env.BAYMAX_PORT = 'not-a-number';
      const config = resolveServerConfig();
      expect(config.port).toBe(4000);
    });
  });

  describe('buildApp and error handling', () => {
    it('returns 400 with standardized error payload on malformed JSON body', async () => {
      const app = buildApp();
      app.post('/api/test-json', async (_request, reply) => {
        return reply.send({ ok: true });
      });

      const response = await app.inject({
        method: 'POST',
        url: '/api/test-json',
        headers: {
          'content-type': 'application/json',
        },
        payload: '{ invalid-json: true ',
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body).toHaveProperty('error');
      expect(body.error).toMatchObject({
        statusCode: 400,
      });
      expect(typeof body.error.code).toBe('string');
      expect(typeof body.error.message).toBe('string');
      await app.close();
    });

    it('returns 404 with standardized error payload on unknown route', async () => {
      const app = buildApp();
      const response = await app.inject({
        method: 'GET',
        url: '/api/non-existent-route',
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body).toEqual({
        error: {
          code: 'NOT_FOUND',
          message: 'Route GET /api/non-existent-route not found',
          statusCode: 404,
        },
      });
      await app.close();
    });

    it('returns 500 with standardized error payload on internal exception', async () => {
      const app = buildApp();
      app.get('/api/broken', async () => {
        throw new Error('Something broke internally');
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/broken',
      });

      expect(response.statusCode).toBe(500);
      const body = JSON.parse(response.body);
      expect(body).toMatchObject({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Something broke internally',
          statusCode: 500,
        },
      });
      await app.close();
    });
  });

  describe('Localhost CORS handling', () => {
    it('matches valid localhost and 127.0.0.1 origins', () => {
      expect(LOCALHOST_ORIGIN_REGEX.test('http://localhost:3000')).toBe(true);
      expect(LOCALHOST_ORIGIN_REGEX.test('http://127.0.0.1:5173')).toBe(true);
      expect(LOCALHOST_ORIGIN_REGEX.test('http://localhost')).toBe(true);
      expect(LOCALHOST_ORIGIN_REGEX.test('https://localhost:8443')).toBe(true);
      expect(LOCALHOST_ORIGIN_REGEX.test('http://example.com')).toBe(false);
      expect(LOCALHOST_ORIGIN_REGEX.test('http://malicious-localhost.com')).toBe(false);
    });

    it('sets CORS headers for localhost origins', async () => {
      const app = buildApp();
      app.get('/api/test', async () => ({ status: 'ok' }));

      const response = await app.inject({
        method: 'GET',
        url: '/api/test',
        headers: {
          origin: 'http://localhost:5173',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5173');
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers['access-control-allow-methods']).toContain('GET');
      expect(response.headers['access-control-allow-headers']).toContain('Content-Type');
      await app.close();
    });

    it('handles preflight OPTIONS requests for localhost', async () => {
      const app = buildApp();
      const response = await app.inject({
        method: 'OPTIONS',
        url: '/api/test',
        headers: {
          origin: 'http://localhost:3000',
        },
      });

      expect(response.statusCode).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000');
      expect(response.headers['access-control-max-age']).toBe('86400');
      await app.close();
    });

    it('does not set CORS headers for untrusted non-localhost origins', async () => {
      const app = buildApp();
      app.get('/api/test', async () => ({ status: 'ok' }));

      const response = await app.inject({
        method: 'GET',
        url: '/api/test',
        headers: {
          origin: 'http://untrusted-site.example.com',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      await app.close();
    });
  });

  describe('Daemon lifecycle and graceful shutdown', () => {
    it('creates and starts daemon on ephemeral port, then stops cleanly', async () => {
      const db = createDatabaseManager({ dbPath: ':memory:' });
      const daemon = createDaemonServer({
        port: 0,
        host: '127.0.0.1',
        db,
      });

      expect(daemon.isRunning).toBe(false);
      expect(db.isInitialized).toBe(false);

      const address = await daemon.start();
      expect(daemon.isRunning).toBe(true);
      expect(db.isInitialized).toBe(true);
      expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // Calling start again when already running is idempotent
      const secondStart = await daemon.start();
      expect(secondStart).toBe(address);

      // Stop daemon
      await daemon.stop();
      expect(daemon.isRunning).toBe(false);
      expect(db.isInitialized).toBe(false);

      // Stopping again is safe
      await daemon.stop();
    });

    it('startServer and stopServer helper functions work with clean DB and socket teardown', async () => {
      const db = createDatabaseManager({ dbPath: ':memory:' });
      const daemon = await startServer({
        port: 0,
        host: '127.0.0.1',
        db,
      });

      expect(daemon.isRunning).toBe(true);
      expect(db.isInitialized).toBe(true);

      await stopServer(daemon);
      expect(daemon.isRunning).toBe(false);
      expect(db.isInitialized).toBe(false);
    });

    it('stopServer accepts FastifyInstance and DatabaseManager directly', async () => {
      const db = createDatabaseManager({ dbPath: ':memory:' });
      const app = buildApp({ db });
      db.initialize();

      await app.listen({ host: '127.0.0.1', port: 0 });
      expect(db.isInitialized).toBe(true);

      await stopServer(app, db);
      expect(db.isInitialized).toBe(false);
    });
  });
});
