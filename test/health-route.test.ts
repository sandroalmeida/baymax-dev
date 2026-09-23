import { describe, it, expect } from 'vitest';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import { buildApp, createDaemonServer, APP_VERSION } from '../src/server/index.js';

describe('Health Status REST Endpoint (M1.3·2)', () => {
  it('GET /api/health returns HTTP 200 and healthy payload with active DB', async () => {
    const db = createDatabaseManager({ dbPath: ':memory:' });
    db.initialize();
    const app = buildApp({ db });

    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);

    expect(body).toMatchObject({
      status: 'ok',
      version: APP_VERSION,
      dbStatus: 'connected',
    });
    expect(typeof body.uptimeSeconds).toBe('number');
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(new Date(body.timestamp).toString()).not.toBe('Invalid Date');

    await app.close();
    db.close();
  });

  it('GET /health alias returns HTTP 200 with identical schema', async () => {
    const db = createDatabaseManager({ dbPath: ':memory:' });
    db.initialize();
    const app = buildApp({ db });

    const response = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.status).toBe('ok');
    expect(body.dbStatus).toBe('connected');
    expect(body.version).toBe(APP_VERSION);

    await app.close();
    db.close();
  });

  it('returns HTTP 503 and degraded status when database is not configured', async () => {
    const app = buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
    });

    expect(response.statusCode).toBe(503);
    const body = JSON.parse(response.body);
    expect(body).toMatchObject({
      status: 'degraded',
      version: APP_VERSION,
      dbStatus: 'disconnected',
    });
    expect(typeof body.uptimeSeconds).toBe('number');
    expect(typeof body.timestamp).toBe('string');

    await app.close();
  });

  it('returns HTTP 503 and degraded status when database query throws', async () => {
    const db = createDatabaseManager({ dbPath: ':memory:' });
    // Mock getDatabase to return an object whose prepare throws
    const throwingDb = {
      ...db,
      getDatabase: () => {
        throw new Error('SQLite disk I/O failure');
      },
    };

    const app = buildApp({ db: throwingDb as unknown as DatabaseManager });

    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
    });

    expect(response.statusCode).toBe(503);
    const body = JSON.parse(response.body);
    expect(body).toMatchObject({
      status: 'degraded',
      version: APP_VERSION,
      dbStatus: 'error',
    });

    await app.close();
    db.close();
  });

  it('live daemon server responds on /api/health over socket', async () => {
    const db = createDatabaseManager({ dbPath: ':memory:' });
    const daemon = createDaemonServer({ port: 0, host: '127.0.0.1', db });
    const address = await daemon.start();

    const res = await fetch(`${address}/api/health`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.status).toBe('ok');
    expect(data.dbStatus).toBe('connected');
    expect(data.version).toBe(APP_VERSION);

    await daemon.stop();
  });
});
