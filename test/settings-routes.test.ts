import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDatabaseManager, MigrationRunner, type DatabaseManager } from '../src/db/index.js';
import { SettingsStore } from '../src/db/settings.js';
import { buildApp } from '../src/server/app.js';

describe('GET/PUT /api/settings (M10.3·6)', () => {
  let manager: DatabaseManager;
  let app: FastifyInstance;

  beforeEach(async () => {
    manager = createDatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(manager.getDatabase()).runPendingMigrations();
    app = buildApp({ db: manager, logger: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    manager.close();
  });

  it('reads the limit on running projects, 1 by default, and saves a new one', async () => {
    const read = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ data: { maxRunningProjects: 1 } });

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { maxRunningProjects: 3 },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ data: { maxRunningProjects: 3 } });
    expect(new SettingsStore(manager.getDatabase()).maxRunningProjects).toBe(3);
    expect((await app.inject({ method: 'GET', url: '/api/settings' })).json().data).toEqual({
      maxRunningProjects: 3,
    });
  });

  it('refuses a limit that is not a whole number of at least 1, and saves nothing', async () => {
    for (const payload of [
      { maxRunningProjects: 0 },
      { maxRunningProjects: 1.5 },
      { maxRunningProjects: '2' },
      {},
      { maxRunningProjects: 2, other: true },
    ]) {
      const refused = await app.inject({ method: 'PUT', url: '/api/settings', payload });
      expect(refused.statusCode, JSON.stringify(payload)).toBe(400);
      expect(refused.json().error.message).toBe(
        'The limit on running projects must be a whole number of at least 1',
      );
    }
    expect(new SettingsStore(manager.getDatabase()).maxRunningProjects).toBe(1);
  });

  it('answers 503 without a database, as the availability route does', async () => {
    const bare = buildApp({ logger: false });
    await bare.ready();
    try {
      expect((await bare.inject({ method: 'GET', url: '/api/settings' })).statusCode).toBe(503);
      expect(
        (
          await bare.inject({
            method: 'PUT',
            url: '/api/settings',
            payload: { maxRunningProjects: 2 },
          })
        ).statusCode,
      ).toBe(503);
      // The availability of a start needs the run manager, which needs the database too.
      const availability = await bare.inject({
        method: 'GET',
        url: '/api/projects/p1/run/availability',
      });
      expect(availability.statusCode).toBe(503);
      expect(availability.json().error.code).toBe('DATABASE_UNAVAILABLE');
    } finally {
      await bare.close();
    }
  });
});
