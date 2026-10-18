import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDatabaseManager, MigrationRunner, type DatabaseManager } from '../src/db/index.js';
import { CostLedgerStore } from '../src/db/costLedger.js';
import { buildApp } from '../src/server/app.js';

/** Two projects can hold a report at the same path, with the same ID (M10.3·7). */
describe('costs of one project when two share a task file', () => {
  let manager: DatabaseManager;
  let app: FastifyInstance;
  const TASK = 'docs/tasks/m1/task-first.html';

  beforeEach(async () => {
    manager = createDatabaseManager({ dbPath: ':memory:' });
    const db = manager.getDatabase();
    new MigrationRunner(db).runPendingMigrations();
    for (const id of ['p1', 'p2'])
      db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
        id,
        id,
        `/repo/${id}`,
      );
    const ledger = new CostLedgerStore(db);
    const row = (projectId: string, apiCostUsd: number, inputTokens: number) =>
      ledger.insert({
        taskFile: TASK,
        milestone: 'M1',
        projectId,
        phase: 'implement',
        harness: 'claude',
        model: 'claude-opus-5-5',
        inputTokens,
        outputTokens: 0,
        apiCostUsd,
      });
    row('p1', 0.5, 100);
    row('p1', 0.25, 50);
    row('p2', 4, 1000);
    app = buildApp({ db: manager, logger: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    manager.close();
  });

  const totals = async (query: string) => {
    const response = await app.inject({ method: 'GET', url: `/api/costs/summary${query}` });
    expect(response.statusCode).toBe(200);
    return response.json().data.totals as { totalInputTokens: number; totalApiCostUsd: number };
  };

  it("counts only the named project's rows", async () => {
    expect(await totals('?projectId=p1')).toMatchObject({
      totalInputTokens: 150,
      totalApiCostUsd: 0.75,
    });
    expect(await totals('?projectId=p2')).toMatchObject({
      totalInputTokens: 1000,
      totalApiCostUsd: 4,
    });
    // Without a project, both are counted.
    expect(await totals('')).toMatchObject({ totalInputTokens: 1150, totalApiCostUsd: 4.75 });
  });
});
