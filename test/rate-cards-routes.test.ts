import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabaseManager,
  DEFAULT_MIGRATIONS,
  HarnessModelStore,
  MigrationRunner,
  RateCardStore,
  seedDefaultRateCards,
  type DatabaseManager,
} from '../src/db/index.js';
import { recordExecutionCost } from '../src/cost/ledger.js';
import { buildApp, createDaemonServer } from '../src/server/index.js';

describe('model prices API (M7.2·4)', () => {
  let directory: string;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-prices-'));
    dbManager = createDatabaseManager({ dbPath: path.join(directory, 'test.db') });
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    seedDefaultRateCards(dbManager.getDatabase());
  });

  afterEach(async () => {
    dbManager.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const withApp = async <T>(run: (app: ReturnType<typeof buildApp>) => Promise<T>) => {
    const app = buildApp({ db: dbManager, logger: false });
    await app.ready();
    try {
      return await run(app);
    } finally {
      await app.close();
    }
  };

  it('lists every rate card', async () => {
    await withApp(async (app) => {
      const res = await app.inject({ method: 'GET', url: '/api/rate-cards' });
      expect(res.statusCode).toBe(200);
      const models = (res.json().data as Array<{ model: string }>).map((card) => card.model);
      expect(models).toContain('gemma-4-26b');
      expect(models).toHaveLength(new RateCardStore(dbManager.getDatabase()).count());
    });
  });

  it('enters a price for a catalog model, filed under its provider', async () => {
    new HarnessModelStore(dbManager.getDatabase()).ensureRegistered('claude', 'claude-opus-5-5');
    await withApp(async (app) => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/rate-cards/claude-opus-5-5',
        payload: {
          inputRatePerMillion: 5,
          outputRatePerMillion: 25,
          cacheReadRatePerMillion: 0.5,
          cacheWriteRatePerMillion: 6.25,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({
        model: 'claude-opus-5-5',
        provider: 'anthropic',
        displayName: 'claude-opus-5-5',
        inputRatePerMillion: 5,
        outputRatePerMillion: 25,
        cacheReadRatePerMillion: 0.5,
        cacheWriteRatePerMillion: 6.25,
        isHomelab: false,
      });
    });
  });

  it('changes an existing price and keeps its provider and home-lab flag', async () => {
    await withApp(async (app) => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/rate-cards/gemma-4-26b',
        payload: { inputRatePerMillion: 0, outputRatePerMillion: 0 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ model: 'gemma-4-26b', isHomelab: true });
    });
  });

  it.each([
    [{ inputRatePerMillion: -1, outputRatePerMillion: 2 }],
    [{ inputRatePerMillion: 'cheap', outputRatePerMillion: 2 }],
    [{ inputRatePerMillion: null, outputRatePerMillion: 2 }],
    [{ outputRatePerMillion: 2 }],
  ])('refuses %j with 400 and changes nothing', async (payload) => {
    const before = new RateCardStore(dbManager.getDatabase()).getAllRateCards();
    await withApp(async (app) => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/rate-cards/claude-3-7-sonnet-latest',
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toContain('inputRatePerMillion');
    });
    expect(new RateCardStore(dbManager.getDatabase()).getAllRateCards()).toEqual(before);
  });

  it('prices a later run with the entered price', async () => {
    await withApp(async (app) => {
      await app.inject({
        method: 'PUT',
        url: '/api/rate-cards/gpt-6.1-sol',
        payload: {
          inputRatePerMillion: 4,
          outputRatePerMillion: 20,
          cacheReadRatePerMillion: 0.4,
          cacheWriteRatePerMillion: 0,
        },
      });
    });
    const { record } = recordExecutionCost({
      executionId: 'exec-1',
      taskFile: 'docs/tasks/a.html',
      phase: 'implement',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      tokens: {
        harness: 'codex',
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 2_000_000,
        cacheWriteTokens: 0,
        totalTokens: 3_500_000,
        isEstimated: false,
      },
      db: dbManager.getDatabase(),
    });
    // 1M × $4 + 0.5M × $20 + 2M × $0.40 = $4 + $10 + $0.80
    expect(record.apiCostUsd).toBe(14.8);
  });

  it('keeps an edited seeded price across a daemon restart', async () => {
    dbManager.close();
    const dbPath = path.join(directory, 'daemon.db');
    const first = createDaemonServer({ dbPath, port: 0 });
    await first.start();
    const edited = await first.app.inject({
      method: 'PUT',
      url: '/api/rate-cards/claude-3-7-sonnet-latest',
      payload: { inputRatePerMillion: 9, outputRatePerMillion: 45 },
    });
    expect(edited.statusCode).toBe(200);
    await first.stop();

    const second = createDaemonServer({ dbPath, port: 0 });
    await second.start();
    try {
      const res = await second.app.inject({ method: 'GET', url: '/api/rate-cards' });
      const card = (res.json().data as Array<Record<string, unknown>>).find(
        (entry) => entry.model === 'claude-3-7-sonnet-latest',
      );
      expect(card).toMatchObject({ inputRatePerMillion: 9, outputRatePerMillion: 45 });
    } finally {
      await second.stop();
      dbManager = createDatabaseManager({ dbPath: ':memory:' });
    }
  });
});
