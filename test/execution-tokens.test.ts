import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CostLedgerStore,
  DatabaseManager,
  ExecutionStore,
  MigrationRunner,
} from '../src/db/index.js';
import { buildApp } from '../src/server/app.js';

describe('Token counts on execution records (M8.2·1)', () => {
  let dbManager: DatabaseManager;
  let app: FastifyInstance;
  let executions: ExecutionStore;
  let ledger: CostLedgerStore;

  const start = (id: string) =>
    executions.start({
      id,
      projectId: 'p1',
      taskId: 'T1',
      taskFile: 'docs/tasks/t1.html',
      phase: 'review',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      command: 'codex',
      args: ['exec', '--json', '/review-report docs/tasks/t1.html'],
      cwd: '/repo',
      env: {},
    });
  const cost = (id: string, isEstimated?: boolean) =>
    ledger.insert({
      id,
      taskFile: 'docs/tasks/t1.html',
      phase: 'review',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      inputTokens: 5935,
      outputTokens: 56,
      cacheTokens: 31744,
      ...(isEstimated === undefined ? {} : { isEstimated }),
    });

  beforeEach(async () => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(dbManager.getDatabase()).runPendingMigrations();
    executions = new ExecutionStore(dbManager.getDatabase());
    ledger = new CostLedgerStore(dbManager.getDatabase());
    app = buildApp({ db: dbManager });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
  });

  it('returns the cost row’s counts and estimate flag with the record that shares its ID', () => {
    start('reported');
    cost('reported', false);
    start('estimated');
    cost('estimated', true);

    expect(executions.get('reported')!.tokens).toEqual({
      inputTokens: 5935,
      outputTokens: 56,
      cacheTokens: 31744,
      isEstimated: false,
    });
    expect(executions.get('estimated')!.tokens).toMatchObject({ isEstimated: true });
  });

  it('returns none for a record with no cost row, and unknown for a row older than the flag', () => {
    start('running');
    start('legacy');
    cost('legacy');
    // A cost row that belongs to another execution is not this one's.
    cost('someone-else', false);

    expect(executions.get('running')!.tokens).toBeNull();
    expect(executions.get('legacy')!.tokens).toEqual({
      inputTokens: 5935,
      outputTokens: 56,
      cacheTokens: 31744,
      isEstimated: null,
    });
  });

  it('adds nothing else to a record and keeps the list’s order and filters', () => {
    start('a');
    start('b');
    cost('a', false);
    const stamp = dbManager
      .getDatabase()
      .prepare('UPDATE executions SET started_at = ? WHERE id = ?');
    stamp.run('2026-10-06T10:00:00.000Z', 'a');
    stamp.run('2026-10-06T10:01:00.000Z', 'b');

    const listed = executions.list({ projectId: 'p1', taskId: 'T1' });
    expect(listed.map((record) => [record.id, record.tokens?.inputTokens ?? null])).toEqual([
      ['b', null],
      ['a', 5935],
    ]);
    expect(executions.list({ projectId: 'other' })).toEqual([]);
    expect(Object.keys(listed[0]!)).not.toContain('cost_id');
    expect(listed[1]).toMatchObject({
      id: 'a',
      phase: 'review',
      command: 'codex',
      state: 'running',
    });
  });

  it('serves the counts from both execution endpoints', async () => {
    start('with');
    cost('with', true);
    start('without');

    const one = await app.inject({ method: 'GET', url: '/api/executions/with' });
    expect(one.json().data.tokens).toEqual({
      inputTokens: 5935,
      outputTokens: 56,
      cacheTokens: 31744,
      isEstimated: true,
    });
    const list = await app.inject({ method: 'GET', url: '/api/executions?taskId=T1' });
    const byId = Object.fromEntries(
      (list.json().data as { id: string; tokens: unknown }[]).map((record) => [
        record.id,
        record.tokens,
      ]),
    );
    expect(byId.without).toBeNull();
    expect(byId.with).toMatchObject({ inputTokens: 5935, isEstimated: true });
  });
});
