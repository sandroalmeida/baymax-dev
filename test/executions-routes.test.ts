import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DatabaseManager, ExecutionStore, MigrationRunner } from '../src/db/index.js';
import { buildApp } from '../src/server/app.js';

describe('GET /api/executions (M8.1·1)', () => {
  let dbManager: DatabaseManager;
  let app: FastifyInstance;
  let store: ExecutionStore;

  const start = (id: string, projectId: string, taskId: string, startedAt: string) => {
    store.start({
      id,
      projectId,
      taskId,
      taskFile: `docs/tasks/${taskId}.html`,
      phase: 'review',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      command: 'codex',
      args: ['exec', `/review-report docs/tasks/${taskId}.html`],
      cwd: '/repo',
      env: {},
    });
    dbManager
      .getDatabase()
      .prepare('UPDATE executions SET started_at = ? WHERE id = ?')
      .run(startedAt, id);
  };

  beforeEach(async () => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(dbManager.getDatabase()).runPendingMigrations();
    store = new ExecutionStore(dbManager.getDatabase());
    app = buildApp({ db: dbManager });
    await app.ready();
    start('e1', 'p1', 'T1', '2026-10-06T10:00:00.000Z');
    start('e2', 'p1', 'T2', '2026-10-06T10:01:00.000Z');
    start('e3', 'p2', 'T1', '2026-10-06T10:02:00.000Z');
    start('e4', 'p1', 'T1', '2026-10-06T10:03:00.000Z');
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
  });

  const ids = async (url: string) => {
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(200);
    return (response.json().data as { id: string }[]).map((record) => record.id);
  };

  it('lists every record newest first', async () => {
    expect(await ids('/api/executions')).toEqual(['e4', 'e3', 'e2', 'e1']);
  });

  it('honours projectId, taskId and limit', async () => {
    expect(await ids('/api/executions?projectId=p1')).toEqual(['e4', 'e2', 'e1']);
    expect(await ids('/api/executions?taskId=T1')).toEqual(['e4', 'e3', 'e1']);
    expect(await ids('/api/executions?projectId=p1&taskId=T1')).toEqual(['e4', 'e1']);
    expect(await ids('/api/executions?projectId=p1&taskId=T1&limit=1')).toEqual(['e4']);
    expect(await ids('/api/executions?projectId=nobody')).toEqual([]);
  });

  it('rejects a limit outside 1..500', async () => {
    for (const limit of ['0', '501', 'abc', '1.5']) {
      const response = await app.inject({ method: 'GET', url: `/api/executions?limit=${limit}` });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('BAD_REQUEST');
    }
  });

  it('returns one record with its invocation', async () => {
    store.finish('e1', { exitCode: 0, signal: null, timedOut: false, durationMs: 42 });
    const response = await app.inject({ method: 'GET', url: '/api/executions/e1' });

    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      id: 'e1',
      projectId: 'p1',
      taskId: 'T1',
      phase: 'review',
      command: 'codex',
      args: ['exec', '/review-report docs/tasks/T1.html'],
      cwd: '/repo',
      env: {},
      state: 'finished',
      exitCode: 0,
      durationMs: 42,
      timedOut: false,
      haltReason: null,
    });
  });

  it('returns the fingerprint a review was judged against, and null where none was recorded (M9.2·1)', async () => {
    store.setReviewVerdict('e1', 'promoted', 95, 'c'.repeat(64));
    const one = await app.inject({ method: 'GET', url: '/api/executions/e1' });
    expect(one.json().data).toMatchObject({
      reviewVerdict: 'promoted',
      reviewFingerprint: 'c'.repeat(64),
    });
    const list = await app.inject({ method: 'GET', url: '/api/executions?taskId=T2' });
    expect(list.json().data[0]).toMatchObject({ id: 'e2', reviewFingerprint: null });
  });

  it('returns how a review verified the change, and null where it did not say (M9.3·2)', async () => {
    store.finish('e1', {
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 1,
      report: {
        outcome: 'completed',
        summary: 'Reviewed.',
        questions: [],
        verification: 'ci-only',
      },
    });
    const one = await app.inject({ method: 'GET', url: '/api/executions/e1' });
    expect(one.json().data).toMatchObject({ reviewVerification: 'ci-only' });
    const list = await app.inject({ method: 'GET', url: '/api/executions?taskId=T2' });
    expect(list.json().data[0]).toMatchObject({ id: 'e2', reviewVerification: null });
  });

  it('answers 404 with the standard error payload for an unknown ID', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/executions/nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: 'NOT_FOUND', message: 'Unknown execution ID: nope', statusCode: 404 },
    });
  });

  it('is read-only', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      expect((await app.inject({ method, url: '/api/executions/e1' })).statusCode).toBe(404);
    }
    expect(store.get('e1')?.state).toBe('running');
  });

  it('answers 503 when the daemon has no database', async () => {
    const bare = buildApp();
    await bare.ready();
    try {
      expect((await bare.inject({ method: 'GET', url: '/api/executions' })).statusCode).toBe(503);
      expect((await bare.inject({ method: 'GET', url: '/api/executions/e1' })).statusCode).toBe(
        503,
      );
    } finally {
      await bare.close();
    }
  });
});
