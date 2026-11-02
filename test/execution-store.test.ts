import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  ExecutionStore,
  MAX_EXECUTION_LIMIT,
  migration011,
  migration016,
  migration017,
  migration018,
  migration029,
  migration030,
  migration031,
  migration032,
  migration033,
  MigrationRunner,
  type StartExecutionInput,
} from '../src/db/index.js';

const tableNames = (db: ReturnType<DatabaseManager['getDatabase']>) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
    .map((row) => row.name)
    .sort();

describe('Execution records store and migration 011 (M8.1·1)', () => {
  let dbManager: DatabaseManager;
  let store: ExecutionStore;

  const input = (id: string, extra: Partial<StartExecutionInput> = {}): StartExecutionInput => ({
    id,
    runId: 'run-1',
    projectId: 'proj',
    queueId: 'q1',
    taskId: 'T1',
    taskFile: 'docs/tasks/t1.html',
    phase: 'implement',
    harness: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'high',
    command: 'codex',
    args: ['exec', '--model', 'gpt-6.1-sol', '/implement-report docs/tasks/t1.html'],
    cwd: '/repo',
    env: { BASH_MAX_TIMEOUT_MS: '3600000' },
    ...extra,
  });

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    store = new ExecutionStore(dbManager.getDatabase());
  });

  afterEach(() => {
    dbManager.close();
  });

  it('records what each execution changed, per run and queue item, with the phases that did', () => {
    store.recordChangedFiles({
      executionId: 'e1',
      runId: 'run-1',
      queueId: 'q1',
      phase: 'refine',
      files: ['docs/tasks/index.html'],
    });
    store.recordChangedFiles({
      executionId: 'e2',
      runId: 'run-1',
      queueId: 'q1',
      phase: 'implement',
      files: ['docs/tasks/index.html', 'src/a.ts'],
    });
    // A repeat keeps the first record; other items stay apart.
    store.recordChangedFiles({
      executionId: 'e2',
      runId: 'run-1',
      queueId: 'q1',
      phase: 'review',
      files: ['src/late.ts'],
    });
    store.recordChangedFiles({
      executionId: 'e3',
      runId: 'run-2',
      queueId: 'q1',
      phase: 'refine',
      files: ['src/other-run.ts'],
    });
    store.recordChangedFiles({
      executionId: 'e4',
      runId: 'run-1',
      queueId: 'q2',
      phase: 'refine',
      files: ['src/other-item.ts'],
    });

    // Every run of the item counts: a stopped task is picked up in the next run.
    expect(Object.fromEntries(store.changedFilesOfQueueItem('q1'))).toEqual({
      'docs/tasks/index.html': ['refine', 'implement'],
      'src/a.ts': ['implement'],
      'src/other-run.ts': ['refine'],
    });
    expect(store.changedFilesOfQueueItem('q9').size).toBe(0);
  });

  it('creates the executions table on up and drops only it on down', () => {
    const db = dbManager.getDatabase();
    const before = tableNames(db);
    expect(before).toContain('executions');
    const columns = (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
      (column) => column.name,
    );
    expect(columns).toEqual([
      'id',
      'run_id',
      'project_id',
      'queue_id',
      'task_id',
      'task_file',
      'phase',
      'harness',
      'model',
      'effort',
      'command',
      'args_json',
      'cwd',
      'env_json',
      'state',
      'started_at',
      'ended_at',
      'duration_ms',
      'exit_code',
      'signal',
      'timed_out',
      'halt_reason',
      'session_id',
      'sandbox',
      'outcome_report_json',
      'reported',
      'review_verdict',
      'review_confidence',
      'continues_execution_id',
      'skill_key',
      'skill_version',
      'connection_json',
      'reported_cost_usd',
      'review_fingerprint',
      'review_fingerprint_paths',
      'review_verification',
      'review_criteria_met',
      'review_criteria_total',
    ]);

    migration011.down(db);
    expect(tableNames(db)).toEqual(before.filter((name) => name !== 'executions'));

    migration011.up(db);
    expect(tableNames(db)).toEqual(before);
  });

  it('runs directly after 010', () => {
    const index = DEFAULT_MIGRATIONS.indexOf(migration011);
    expect(DEFAULT_MIGRATIONS[index - 1]?.name).toBe('010_current_builtin_models');
  });

  it('writes a running record at start with the exact invocation', () => {
    store.start(input('e1'));

    const record = store.get('e1');
    expect(record).toMatchObject({
      id: 'e1',
      runId: 'run-1',
      projectId: 'proj',
      queueId: 'q1',
      taskId: 'T1',
      taskFile: 'docs/tasks/t1.html',
      phase: 'implement',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'high',
      command: 'codex',
      args: ['exec', '--model', 'gpt-6.1-sol', '/implement-report docs/tasks/t1.html'],
      cwd: '/repo',
      env: { BASH_MAX_TIMEOUT_MS: '3600000' },
      state: 'running',
      endedAt: null,
      durationMs: null,
      exitCode: null,
      signal: null,
      timedOut: false,
      haltReason: null,
    });
    expect(Number.isNaN(Date.parse(record!.startedAt))).toBe(false);
  });

  it('keeps the first row when an execution ID is started twice', () => {
    store.start(input('e1'));
    store.start(input('e1', { command: 'other' }));

    expect(store.get('e1')?.command).toBe('codex');
    expect(store.list()).toHaveLength(1);
  });

  it('writes how the process ended, once', () => {
    store.start(input('e1'));
    store.finish('e1', { exitCode: 0, signal: null, timedOut: true, durationMs: 1234 });
    store.finish('e1', { exitCode: 9, signal: 'SIGKILL', timedOut: false, durationMs: 1 });

    const record = store.get('e1')!;
    expect(record).toMatchObject({
      state: 'finished',
      exitCode: 0,
      signal: null,
      timedOut: true,
      durationMs: 1234,
    });
    expect(Number.isNaN(Date.parse(record.endedAt!))).toBe(false);
  });

  it('stores a null exit code and the signal for a process a signal ended', () => {
    store.start(input('e1'));
    store.finish('e1', { exitCode: null, signal: 'SIGKILL', timedOut: true, durationMs: 50 });

    expect(store.get('e1')).toMatchObject({ exitCode: null, signal: 'SIGKILL', timedOut: true });
  });

  it('finishing an unknown execution writes nothing', () => {
    store.finish('missing', { exitCode: 0, signal: null, timedOut: false, durationMs: 1 });
    expect(store.get('missing')).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it('records the halt an execution led to', () => {
    store.start(input('e1'));
    store.finish('e1', { exitCode: 1, signal: null, timedOut: false, durationMs: 5 });
    store.setHaltReason('e1', 'HARNESS_EXECUTION_FAILED');

    expect(store.get('e1')?.haltReason).toBe('HARNESS_EXECUTION_FAILED');
  });

  it('stores the outcome report an execution ended with, and whether it gave one (M8.3·1)', () => {
    const report = {
      outcome: 'needs_owner_decision',
      summary: 'Two tables fit.',
      questions: ['Which table?'],
    };
    store.start(input('reported'));
    store.start(input('unreported'));
    store.start(input('running'));
    store.start(input('cut-off'));
    // While it runs, nothing is known yet.
    expect(store.get('reported')).toMatchObject({ report: null, reported: null });

    const ended = { exitCode: 0, signal: null, timedOut: false, durationMs: 5 };
    store.finish('reported', { ...ended, report });
    store.finish('unreported', { ...ended, report: null });
    store.markInterrupted();

    expect(store.get('reported')).toMatchObject({ report, reported: true });
    expect(store.get('unreported')).toMatchObject({ report: null, reported: false });
    // A run that was cut off never said either way.
    expect(store.get('cut-off')).toMatchObject({ report: null, reported: null });
    expect(store.list().find((record) => record.id === 'reported')!.report).toEqual(report);
  });

  it('016 drops the report columns on down, keeps the rows, and adds them again on up', () => {
    const db = dbManager.getDatabase();
    const columns = () =>
      (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
        (column) => column.name,
      );
    store.start(input('e1'));
    store.finish('e1', {
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 5,
      report: { outcome: 'completed', summary: 'Done.', questions: [] },
    });

    migration016.down(db);
    expect(columns()).not.toContain('outcome_report_json');
    expect(columns()).not.toContain('reported');
    expect((db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n).toBe(1);

    migration016.up(db);
    expect(columns().slice(-2)).toEqual(['outcome_report_json', 'reported']);
    // A record from before the columns existed reads as one that never said either way.
    expect(store.get('e1')).toMatchObject({ state: 'finished', report: null, reported: null });
  });

  it('stores how a review left its report, and counts a queue item’s failed reviews (M8.3·2)', () => {
    const review = (id: string, queueId = 'q1') =>
      store.start(input(id, { phase: 'review', queueId }));
    for (const id of ['r1', 'r2', 'r3', 'r4']) review(id);
    review('other-task', 'q2');
    store.start(input('rework'));
    // Nothing is known until a review's process ends.
    expect(store.get('r1')).toMatchObject({ reviewVerdict: null, reviewConfidence: null });
    expect(store.countFailedReviews('q1')).toBe(0);

    store.setReviewVerdict('r1', 'failed', 70);
    store.setReviewVerdict('r2', 'failed', null);
    store.setReviewVerdict('r3', 'promoted', 95);
    store.setReviewVerdict('other-task', 'failed', 40);
    // A verdict on a record of another phase is not a review round.
    store.setReviewVerdict('rework', 'failed', null);

    expect(store.get('r1')).toMatchObject({ reviewVerdict: 'failed', reviewConfidence: 70 });
    expect(store.get('r2')).toMatchObject({ reviewVerdict: 'failed', reviewConfidence: null });
    expect(store.get('r3')).toMatchObject({ reviewVerdict: 'promoted', reviewConfidence: 95 });
    expect(store.get('r4')).toMatchObject({ reviewVerdict: null, reviewConfidence: null });
    expect(store.list().find((record) => record.id === 'r1')!.reviewVerdict).toBe('failed');
    // Failed reviews of this queue item only: not the promotion, the other task or the rework.
    expect(store.countFailedReviews('q1')).toBe(2);
    expect(store.countFailedReviews('q2')).toBe(1);
    expect(store.countFailedReviews('unknown')).toBe(0);

    // The count is in the database, not in the store that wrote it.
    expect(new ExecutionStore(dbManager.getDatabase()).countFailedReviews('q1')).toBe(2);
  });

  it('017 drops the verdict columns on down, keeps the rows, and adds them again on up', () => {
    const db = dbManager.getDatabase();
    const columns = () =>
      (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
        (column) => column.name,
      );
    store.start(input('r1', { phase: 'review' }));
    store.setReviewVerdict('r1', 'failed', 70);

    migration017.down(db);
    expect(columns()).not.toContain('review_verdict');
    expect(columns()).not.toContain('review_confidence');
    expect((db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n).toBe(1);

    migration017.up(db);
    expect(columns().slice(-2)).toEqual(['review_verdict', 'review_confidence']);
    // A record from before the columns existed holds no verdict, and is not a counted round.
    expect(store.get('r1')).toMatchObject({ reviewVerdict: null, reviewConfidence: null });
    expect(store.countFailedReviews('q1')).toBe(0);
    expect(DEFAULT_MIGRATIONS.indexOf(migration017)).toBe(
      DEFAULT_MIGRATIONS.indexOf(migration016) + 1,
    );
  });

  it('stores the fingerprint a review was judged against with its verdict (M9.2·1)', () => {
    store.start(input('r1', { phase: 'review' }));
    store.start(input('r2', { phase: 'review' }));
    store.start(input('implement'));
    expect(store.get('r1')).toMatchObject({ reviewFingerprint: null });

    store.setReviewVerdict('r1', 'promoted', 95, 'a'.repeat(64));
    // A verdict whose fingerprint could not be computed holds none.
    store.setReviewVerdict('r2', 'failed', 70, null);

    expect(store.get('r1')).toMatchObject({
      reviewVerdict: 'promoted',
      reviewConfidence: 95,
      reviewFingerprint: 'a'.repeat(64),
    });
    expect(store.get('r2')).toMatchObject({ reviewVerdict: 'failed', reviewFingerprint: null });
    expect(store.get('implement')).toMatchObject({ reviewFingerprint: null });
    expect(store.list().find((record) => record.id === 'r1')!.reviewFingerprint).toBe(
      'a'.repeat(64),
    );
  });

  it('030 drops the fingerprint column on down, keeps the rows and verdicts, and adds it again on up', () => {
    const db = dbManager.getDatabase();
    const columns = () =>
      (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
        (column) => column.name,
      );
    store.start(input('r1', { phase: 'review' }));
    store.setReviewVerdict('r1', 'promoted', 95, 'b'.repeat(64));

    migration030.down(db);
    expect(columns()).not.toContain('review_fingerprint');
    expect(columns()).toContain('review_verdict');
    expect((db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n).toBe(1);

    migration030.up(db);
    expect(columns()).toContain('review_fingerprint');
    // A row from before the column existed keeps its verdict and holds no fingerprint.
    expect(store.get('r1')).toMatchObject({
      reviewVerdict: 'promoted',
      reviewConfidence: 95,
      reviewFingerprint: null,
    });
    expect(DEFAULT_MIGRATIONS.indexOf(migration030)).toBe(
      DEFAULT_MIGRATIONS.indexOf(migration029) + 1,
    );
  });

  it('keeps each path’s digest with the fingerprint, and finds a queue item’s newest promoting review (M9.2·2)', () => {
    const db = dbManager.getDatabase();
    const review = (id: string, endedAt: string, queueId = 'q1') => {
      store.start(input(id, { phase: 'review', queueId }));
      db.prepare('UPDATE executions SET ended_at = ? WHERE id = ?').run(endedAt, id);
    };
    review('old', '2026-10-19T10:00:00.000Z');
    review('failed', '2026-10-19T11:00:00.000Z');
    review('new', '2026-10-19T12:00:00.000Z');
    review('other-item', '2026-10-19T13:00:00.000Z', 'q2');
    expect(store.latestPromotedReview('q1')).toBeNull();

    store.setReviewVerdict('old', 'promoted', 93, 'a'.repeat(64), { 'src/a.ts': 'd1' });
    store.setReviewVerdict('failed', 'failed', 70, 'b'.repeat(64), { 'src/a.ts': 'd2' });
    store.setReviewVerdict('new', 'promoted', 95, 'c'.repeat(64), {
      'src/a.ts': 'd3',
      'b.ts': 'd4',
    });
    store.setReviewVerdict('other-item', 'promoted', 99, 'e'.repeat(64), {});

    // The newest promoting review of this item: not the failed one, not another item's.
    expect(store.latestPromotedReview('q1')).toMatchObject({
      id: 'new',
      reviewFingerprint: 'c'.repeat(64),
      reviewFingerprintPaths: { 'src/a.ts': 'd3', 'b.ts': 'd4' },
    });
    expect(store.get('old')).toMatchObject({ reviewFingerprintPaths: { 'src/a.ts': 'd1' } });
    // A verdict recorded without digests holds none.
    store.setReviewVerdict('old', 'promoted', 93, 'a'.repeat(64));
    expect(store.get('old')).toMatchObject({ reviewFingerprintPaths: null });
  });

  it('stores how a review verified the change, from its report, and nothing for other runs (M9.3·2)', () => {
    for (const id of ['live', 'ci', 'none', 'unreported'])
      store.start(input(id, { phase: 'review' }));
    store.start(input('implement'));
    const report = (verification?: string) => ({
      outcome: 'completed',
      summary: 'Reviewed.',
      questions: [],
      ...(verification ? { verification } : {}),
    });
    const finished = { exitCode: 0, signal: null, timedOut: false, durationMs: 1 };
    store.finish('live', { ...finished, report: report('live') });
    store.finish('ci', { ...finished, report: report('ci-only') });
    store.finish('none', { ...finished, report: report() });
    store.finish('unreported', finished);
    store.finish('implement', { ...finished, report: report() });

    expect(store.get('live')).toMatchObject({ reviewVerification: 'live' });
    expect(store.get('ci')).toMatchObject({ reviewVerification: 'ci-only' });
    expect(store.get('none')).toMatchObject({ reviewVerification: null });
    expect(store.get('unreported')).toMatchObject({ reviewVerification: null, report: null });
    expect(store.get('implement')).toMatchObject({ reviewVerification: null });
    expect(store.list().find((record) => record.id === 'live')!.reviewVerification).toBe('live');
  });

  it('032 drops the verification column on down, keeps the rows, and adds it again on up', () => {
    const db = dbManager.getDatabase();
    const columns = () =>
      (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
        (column) => column.name,
      );
    store.start(input('r1', { phase: 'review' }));
    store.finish('r1', {
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 1,
      report: { outcome: 'completed', summary: 'Reviewed.', questions: [], verification: 'live' },
    });

    migration032.down(db);
    expect(columns()).not.toContain('review_verification');
    expect((db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n).toBe(1);

    migration032.up(db);
    expect(columns().slice(-1)).toEqual(['review_verification']);
    // A row from before the column existed holds no level; its report is kept as it was.
    expect(store.get('r1')).toMatchObject({
      reviewVerification: null,
      report: { verification: 'live' },
    });
    expect(DEFAULT_MIGRATIONS.indexOf(migration032)).toBe(
      DEFAULT_MIGRATIONS.indexOf(migration031) + 1,
    );
  });

  it('031 drops the per-path digests on down, keeps the fingerprint, and adds them again on up', () => {
    const db = dbManager.getDatabase();
    const columns = () =>
      (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
        (column) => column.name,
      );
    store.start(input('r1', { phase: 'review' }));
    store.setReviewVerdict('r1', 'promoted', 95, 'b'.repeat(64), { 'a.ts': 'd' });

    migration031.down(db);
    expect(columns()).not.toContain('review_fingerprint_paths');
    expect(columns()).toContain('review_fingerprint');

    migration031.up(db);
    expect(columns().slice(-1)).toEqual(['review_fingerprint_paths']);
    expect(store.get('r1')).toMatchObject({
      reviewFingerprint: 'b'.repeat(64),
      reviewFingerprintPaths: null,
    });
    expect(DEFAULT_MIGRATIONS.indexOf(migration031)).toBe(
      DEFAULT_MIGRATIONS.indexOf(migration030) + 1,
    );
  });

  it('stores how many acceptance criteria a review found met, of how many (M9.4·2)', () => {
    store.start(input('r1', { phase: 'review' }));
    store.start(input('r2', { phase: 'review' }));
    expect(store.get('r1')).toMatchObject({ reviewCriteriaMet: null, reviewCriteriaTotal: null });
    store.setReviewCriteria('r1', 3, 4);
    store.setReviewCriteria('r2', null, null);
    expect(store.get('r1')).toMatchObject({ reviewCriteriaMet: 3, reviewCriteriaTotal: 4 });
    expect(store.get('r2')).toMatchObject({ reviewCriteriaMet: null, reviewCriteriaTotal: null });
    expect(store.list().find((record) => record.id === 'r1')).toMatchObject({
      reviewCriteriaMet: 3,
      reviewCriteriaTotal: 4,
    });
  });

  it('033 drops the criteria counts on down, keeps the rows, and adds them again on up', () => {
    const db = dbManager.getDatabase();
    const columns = () =>
      (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
        (column) => column.name,
      );
    store.start(input('r1', { phase: 'review' }));
    store.setReviewCriteria('r1', 2, 2);
    migration033.down(db);
    expect(columns()).not.toContain('review_criteria_met');
    expect(columns()).not.toContain('review_criteria_total');
    expect((db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n).toBe(1);
    migration033.up(db);
    expect(columns().slice(-2)).toEqual(['review_criteria_met', 'review_criteria_total']);
    expect(store.get('r1')).toMatchObject({ reviewCriteriaMet: null, reviewCriteriaTotal: null });
    expect(DEFAULT_MIGRATIONS.indexOf(migration033)).toBe(
      DEFAULT_MIGRATIONS.indexOf(migration032) + 1,
    );
  });

  it('links a reply turn to the execution it continues, and finds a session’s turns (M8.4·1)', () => {
    store.start(input('first'));
    store.setSessionId('first', 'session-1');
    // An execution that started its own session continues nothing.
    expect(store.get('first')).toMatchObject({ continuesExecutionId: null });
    // An ID names one execution: a repeat keeps the first row, and gives it no link.
    store.start(input('first', { continuesExecutionId: 'someone-else' }));
    expect(store.get('first')).toMatchObject({ continuesExecutionId: null });
    expect(store.latestForQueueItem('q1')!.id).toBe('first');

    store.start(input('reply-1', { continuesExecutionId: 'first' }));
    store.start(input('reply-2', { continuesExecutionId: 'reply-1' }));
    store.start(input('other-task', { queueId: 'q2' }));
    expect(store.get('reply-1')).toMatchObject({ continuesExecutionId: 'first' });
    expect(store.list().find((record) => record.id === 'reply-2')!.continuesExecutionId).toBe(
      'reply-1',
    );

    // The newest execution of the queue item is the one a reply continues.
    expect(store.latestForQueueItem('q1')!.id).toBe('reply-2');
    expect(store.latestForQueueItem('q2')!.id).toBe('other-task');
    expect(store.latestForQueueItem('unknown')).toBeNull();

    // A session's executions, oldest first, back to the one that started it.
    expect(store.sessionChain('reply-2').map((record) => record.id)).toEqual([
      'first',
      'reply-1',
      'reply-2',
    ]);
    expect(store.sessionChain('first').map((record) => record.id)).toEqual(['first']);
    expect(store.sessionChain('unknown')).toEqual([]);
    // A link to a record that is gone ends the chain; a loop does not go round.
    store.start(input('orphan', { continuesExecutionId: 'gone' }));
    expect(store.sessionChain('orphan').map((record) => record.id)).toEqual(['orphan']);
    dbManager
      .getDatabase()
      .prepare("UPDATE executions SET continues_execution_id = 'reply-2' WHERE id = 'first'")
      .run();
    expect(store.sessionChain('reply-2')).toHaveLength(3);
  });

  it('018 drops the link column on down, keeps the rows, and adds it again on up', () => {
    const db = dbManager.getDatabase();
    const columns = () =>
      (db.prepare("PRAGMA table_info('executions')").all() as { name: string }[]).map(
        (column) => column.name,
      );
    store.start(input('first'));
    store.start(input('reply-1', { continuesExecutionId: 'first' }));

    migration018.down(db);
    expect(columns()).not.toContain('continues_execution_id');
    expect((db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n).toBe(2);

    migration018.up(db);
    expect(columns().at(-1)).toBe('continues_execution_id');
    expect(store.get('reply-1')).toMatchObject({ continuesExecutionId: null });
    expect(DEFAULT_MIGRATIONS[17]).toBe(migration018);
  });

  it('marks only unfinished records interrupted', () => {
    store.start(input('done'));
    store.finish('done', { exitCode: 0, signal: null, timedOut: false, durationMs: 5 });
    store.start(input('cut-off'));

    expect(store.markInterrupted()).toBe(1);
    expect(store.get('done')?.state).toBe('finished');
    expect(store.get('cut-off')).toMatchObject({ state: 'interrupted', endedAt: null });
    // An interrupted record is never finished afterwards.
    store.finish('cut-off', { exitCode: 0, signal: null, timedOut: false, durationMs: 5 });
    expect(store.get('cut-off')?.state).toBe('interrupted');
    expect(store.markInterrupted()).toBe(0);
  });

  it('lists newest first and filters by project and task', () => {
    const db = dbManager.getDatabase();
    store.start(input('a', { taskId: 'T1' }));
    store.start(input('b', { taskId: 'T2' }));
    store.start(input('c', { taskId: 'T1', projectId: 'other' }));
    store.start(input('d', { taskId: 'T1' }));
    const at = db.prepare('UPDATE executions SET started_at = ? WHERE id = ?');
    at.run('2026-10-06T10:00:00.000Z', 'a');
    at.run('2026-10-06T10:01:00.000Z', 'b');
    at.run('2026-10-06T10:02:00.000Z', 'c');
    at.run('2026-10-06T10:03:00.000Z', 'd');

    expect(store.list().map((record) => record.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(store.list({ projectId: 'proj' }).map((record) => record.id)).toEqual(['d', 'b', 'a']);
    expect(store.list({ taskId: 'T1' }).map((record) => record.id)).toEqual(['d', 'c', 'a']);
    expect(store.list({ projectId: 'proj', taskId: 'T1' }).map((record) => record.id)).toEqual([
      'd',
      'a',
    ]);
    expect(store.list({ limit: 2 }).map((record) => record.id)).toEqual(['d', 'c']);
  });

  it('caps the list at the maximum limit', () => {
    const insert = dbManager.getDatabase().transaction(() => {
      for (let index = 0; index < MAX_EXECUTION_LIMIT + 5; index++) store.start(input(`e${index}`));
    });
    insert();

    expect(store.list()).toHaveLength(100);
    expect(store.list({ limit: 10_000 })).toHaveLength(MAX_EXECUTION_LIMIT);
  });
});
