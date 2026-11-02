import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabaseManager, MigrationRunner, type DatabaseManager } from '../src/db/index.js';
import { HomeLabServerStore } from '../src/db/homeLabServers.js';
import { DEFAULT_MIGRATIONS } from '../src/db/migrations/index.js';
import { HomeLabSlots, SlotWaitCancelledError } from '../src/orchestrator/homeLabSlots.js';
import {
  USAGE_LIMIT_PATTERNS,
  failedExitHalt,
  isBudgetLimitHalt,
  usageLimitText,
} from '../src/orchestrator/usageLimit.js';
import { buildApp } from '../src/server/app.js';

/** Settles pending promise callbacks. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('HomeLabSlots (M10.3·5)', () => {
  it('grants up to the limit at once and makes the next phase wait for a release', async () => {
    const slots = new HomeLabSlots();
    const first = await slots.acquire('llm', 1);
    const waits: Array<[number, number]> = [];
    let granted = false;
    const second = slots
      .acquire('llm', 1, { onWait: (busy, limit) => waits.push([busy, limit]) })
      .then((release) => {
        granted = true;
        return release;
      });
    await tick();
    expect(granted).toBe(false);
    expect(waits).toEqual([[1, 1]]);
    expect(slots.busy('llm')).toBe(1);
    first();
    // A second release of the same slot changes nothing.
    first();
    const release = await second;
    expect(granted).toBe(true);
    expect(slots.busy('llm')).toBe(1);
    release();
    expect(slots.busy('llm')).toBe(0);
  });

  it('counts each server on its own and serves waiters first come, first served', async () => {
    const slots = new HomeLabSlots();
    const llm = await slots.acquire('llm', 1);
    // Another server is not held up by this one.
    const tesla = await slots.acquire('tesla', 1);
    const order: string[] = [];
    const a = slots.acquire('llm', 1).then((release) => (order.push('a'), release));
    const b = slots.acquire('llm', 1).then((release) => (order.push('b'), release));
    await tick();
    llm();
    (await a)();
    (await b)();
    expect(order).toEqual(['a', 'b']);
    tesla();
    expect(slots.busy('llm') + slots.busy('tesla')).toBe(0);
  });

  it('lets two phases run at once on a server set to two', async () => {
    const slots = new HomeLabSlots();
    const one = await slots.acquire('llm', 2);
    const two = await slots.acquire('llm', 2);
    expect(slots.busy('llm')).toBe(2);
    one();
    two();
  });

  it('ends a cancelled wait without taking a slot, and lets the next waiter in', async () => {
    const slots = new HomeLabSlots();
    const held = await slots.acquire('llm', 1);
    const controller = new AbortController();
    const cancelled = slots.acquire('llm', 1, { signal: controller.signal });
    const next = slots.acquire('llm', 1);
    controller.abort();
    await expect(cancelled).rejects.toBeInstanceOf(SlotWaitCancelledError);
    held();
    (await next)();
    expect(slots.busy('llm')).toBe(0);
    // A signal already cancelled never waits.
    await expect(slots.acquire('llm', 1, { signal: controller.signal })).rejects.toBeInstanceOf(
      SlotWaitCancelledError,
    );
  });
});

describe('usage-limit classification (M10.3·5)', () => {
  it('halts on the budget limit, not as a failed run, and knows the older halt for one', () => {
    expect(failedExitHalt('run ended with error_max_budget_usd', 'claude', 'failed')).toEqual({
      haltReason: 'BUDGET_LIMIT_REACHED',
      error: 'The claude run stopped at its budget limit.',
    });
    expect(isBudgetLimitHalt('BUDGET_LIMIT_REACHED')).toBe(true);
    expect(
      isBudgetLimitHalt(
        'HARNESS_EXECUTION_FAILED',
        'Harness process failed with exit code 1: run ended with error_max_budget_usd',
      ),
    ).toBe(true);
    expect(isBudgetLimitHalt('HARNESS_EXECUTION_FAILED', 'exit code 1')).toBe(false);
  });

  it('finds the first line that names a usage limit', () => {
    expect(usageLimitText('starting\nClaude AI usage limit reached|1760000000\nbye')).toBe(
      'Claude AI usage limit reached|1760000000',
    );
    expect(usageLimitText("You've hit your usage limit.")).toBe("You've hit your usage limit.");
    expect(usageLimitText('429: rate-limited by the API')).toBe('429: rate-limited by the API');
    expect(usageLimitText('monthly quota exceeded')).toBe('monthly quota exceeded');
    expect(usageLimitText('5-hour limit reached ∙ resets 3pm')).toBe(
      '5-hour limit reached ∙ resets 3pm',
    );
    expect(usageLimitText('Process crashed due to out of memory')).toBeNull();
    expect(usageLimitText('')).toBeNull();
    expect(USAGE_LIMIT_PATTERNS.length).toBeGreaterThan(0);
  });

  it('halts a matching failure on the limit and any other as a failed execution', () => {
    expect(failedExitHalt('usage limit reached', 'codex', 'exit 1')).toEqual({
      haltReason: 'USAGE_LIMIT_REACHED',
      error: 'The codex account reached a usage limit: usage limit reached',
    });
    expect(failedExitHalt('segfault', 'codex', 'exit 1')).toEqual({
      haltReason: 'HARNESS_EXECUTION_FAILED',
      error: 'exit 1',
    });
  });
});

describe('home-lab server capacity (M10.3·5)', () => {
  let manager: DatabaseManager;

  beforeEach(() => {
    manager = createDatabaseManager({ dbPath: ':memory:' });
  });

  afterEach(() => manager.close());

  it('migration 029 gives existing servers one phase at a time', () => {
    const db = manager.getDatabase();
    new MigrationRunner(
      db,
      DEFAULT_MIGRATIONS.filter((migration) => migration.id < 29),
    ).runPendingMigrations();
    db.prepare(
      "INSERT INTO home_lab_servers (id, name, url) VALUES ('old', 'Old', 'http://old:8080/v1')",
    ).run();
    new MigrationRunner(db).runPendingMigrations();
    const store = new HomeLabServerStore(db);
    expect(store.get('old')?.maxConcurrentPhases).toBe(1);
    expect(store.get('llm-server')?.maxConcurrentPhases).toBe(1);
  });

  it('keeps the stored value when an edit leaves it out, and refuses one out of range', () => {
    new MigrationRunner(manager.getDatabase()).runPendingMigrations();
    const store = new HomeLabServerStore(manager.getDatabase());
    expect(store.save('gpu', 'GPU', 'http://gpu:8080/v1', true).maxConcurrentPhases).toBe(1);
    expect(store.save('gpu', 'GPU', 'http://gpu:8080/v1', false, 3).maxConcurrentPhases).toBe(3);
    expect(store.save('gpu', 'GPU box', 'http://gpu:8080/v1').maxConcurrentPhases).toBe(3);
    for (const bad of [0, 17, 1.5])
      expect(() => store.save('gpu', 'GPU', 'http://gpu:8080/v1', false, bad)).toThrow(
        'Concurrent phases must be a whole number from 1 to 16',
      );
  });

  it('accepts, keeps and validates maxConcurrentPhases over the API', async () => {
    new MigrationRunner(manager.getDatabase()).runPendingMigrations();
    const app = buildApp({ db: manager, logger: false });
    await app.ready();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/homelab/servers',
        payload: { id: 'gpu', name: 'GPU', url: 'http://gpu:8080/v1', maxConcurrentPhases: 2 },
      });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().data.maxConcurrentPhases).toBe(2);
      const renamed = await app.inject({
        method: 'PUT',
        url: '/api/homelab/servers/gpu',
        payload: { name: 'GPU box', url: 'http://gpu:8080/v1' },
      });
      expect(renamed.json().data).toMatchObject({ name: 'GPU box', maxConcurrentPhases: 2 });
      for (const maxConcurrentPhases of [0, 17, 2.5, '2']) {
        const refused = await app.inject({
          method: 'PUT',
          url: '/api/homelab/servers/gpu',
          payload: { name: 'GPU', url: 'http://gpu:8080/v1', maxConcurrentPhases },
        });
        expect(refused.statusCode).toBe(400);
      }
      const listed = await app.inject({ method: 'GET', url: '/api/homelab/servers' });
      expect(
        (listed.json().data as Array<{ id: string; maxConcurrentPhases: number }>).find(
          (server) => server.id === 'gpu',
        )?.maxConcurrentPhases,
      ).toBe(2);
    } finally {
      await app.close();
    }
  });
});
