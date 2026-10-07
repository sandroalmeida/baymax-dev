import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CostLedgerStore,
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  ExecutionStore,
  migration012,
  migration013,
  MigrationRunner,
} from '../src/db/index.js';
import { recordExecutionCost } from '../src/cost/ledger.js';
import { parseTokenUsage, tokenUsageFromEvents } from '../src/cost/tokenParser.js';
import type { TaskCostUpdatedPayload } from '../src/cost/types.js';

const columns = (db: ReturnType<DatabaseManager['getDatabase']>, table: string) =>
  (db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[]).map(
    (column) => column.name,
  );

describe('Session ID and estimate flag columns (M8.1·2)', () => {
  let dbManager: DatabaseManager;

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
  });

  afterEach(() => {
    dbManager.close();
  });

  const migrate = (upTo: number) =>
    new MigrationRunner(
      dbManager.getDatabase(),
      DEFAULT_MIGRATIONS.filter((migration) => migration.id <= upTo),
    ).runPendingMigrations();

  const ledgerInput = {
    taskFile: 'docs/tasks/a.html',
    phase: 'refine',
    harness: 'claude',
    model: 'claude-opus-5-5',
  };

  it('migration 012 adds executions.session_id and drops it again', () => {
    migrate(11);
    const db = dbManager.getDatabase();
    expect(columns(db, 'executions')).not.toContain('session_id');
    migration012.up(db);
    expect(columns(db, 'executions')).toContain('session_id');
    migration012.down(db);
    expect(columns(db, 'executions')).not.toContain('session_id');
  });

  it('migration 013 adds cost_ledger.is_estimated and drops it again, keeping the rows', () => {
    migrate(12);
    const db = dbManager.getDatabase();
    db.prepare(
      `INSERT INTO cost_ledger (id, task_file, phase, harness, model, input_tokens)
       VALUES ('old', 'docs/tasks/a.html', 'refine', 'claude', 'm', 7)`,
    ).run();
    expect(columns(db, 'cost_ledger')).not.toContain('is_estimated');

    migration013.up(db);
    expect(columns(db, 'cost_ledger')).toContain('is_estimated');
    // A row written before the flag existed is unknown, neither an estimate nor a reported count.
    expect(new CostLedgerStore(db).getById('old')).toMatchObject({
      inputTokens: 7,
      isEstimated: null,
    });

    migration013.down(db);
    expect(columns(db, 'cost_ledger')).not.toContain('is_estimated');
    expect(
      (
        db.prepare('SELECT input_tokens FROM cost_ledger WHERE id = ?').get('old') as {
          input_tokens: number;
        }
      ).input_tokens,
    ).toBe(7);
  });

  it('stores true, false and unknown on a cost ledger row', () => {
    migrate(13);
    const store = new CostLedgerStore(dbManager.getDatabase());
    expect(store.insert({ ...ledgerInput, id: 'e', isEstimated: true }).isEstimated).toBe(true);
    expect(store.insert({ ...ledgerInput, id: 'r', isEstimated: false }).isEstimated).toBe(false);
    expect(store.insert({ ...ledgerInput, id: 'u' }).isEstimated).toBeNull();
    expect(store.getAll().map((row) => row.isEstimated)).toEqual([true, false, null]);
  });

  it('records reported usage as not estimated and a character count as estimated', () => {
    migrate(13);
    const db = dbManager.getDatabase();
    const frames: TaskCostUpdatedPayload[] = [];
    const multiplexer = {
      broadcast: <T>(frame: { data?: T }) => {
        frames.push(frame.data as TaskCostUpdatedPayload);
        return 1;
      },
    };
    const reported = recordExecutionCost({
      ...ledgerInput,
      executionId: 'reported',
      harness: 'claude',
      tokens: tokenUsageFromEvents(
        { inputTokens: 18, cachedInputTokens: 36834, cacheWriteTokens: 9422, outputTokens: 178 },
        'claude',
      ),
      db,
      multiplexer,
    });
    const estimated = recordExecutionCost({
      ...ledgerInput,
      executionId: 'estimated',
      harness: 'claude',
      tokens: parseTokenUsage('some output with no usage line', 'claude'),
      db,
      multiplexer,
    });
    // A usage line the text parser reads is a reported count too.
    const parsed = recordExecutionCost({
      ...ledgerInput,
      executionId: 'parsed',
      harness: 'claude',
      tokens: parseTokenUsage('Total tokens: 1,500 (input: 1,000, output: 500)', 'claude'),
      db,
      multiplexer,
    });

    expect(reported.record).toMatchObject({
      inputTokens: 18,
      outputTokens: 178,
      cacheTokens: 46256,
      isEstimated: false,
    });
    expect(estimated.record.isEstimated).toBe(true);
    expect(parsed.record).toMatchObject({ inputTokens: 1000, isEstimated: false });
    expect(frames.map((frame) => frame.isEstimated)).toEqual([false, true, false]);
  });

  it('stores and returns an execution record’s session ID', () => {
    migrate(Number.MAX_SAFE_INTEGER);
    const store = new ExecutionStore(dbManager.getDatabase());
    store.start({
      id: 'e1',
      taskFile: 'docs/tasks/a.html',
      phase: 'refine',
      harness: 'claude',
      model: 'm',
      command: 'claude',
      args: [],
      cwd: '/repo',
      env: {},
    });
    expect(store.get('e1')?.sessionId).toBeNull();

    store.setSessionId('e1', 'session-1');
    expect(store.get('e1')).toMatchObject({ sessionId: 'session-1', state: 'running' });
    store.finish('e1', { exitCode: 0, signal: null, timedOut: false, durationMs: 1 });
    expect(store.list()[0]).toMatchObject({ sessionId: 'session-1', state: 'finished' });
    // Unknown execution: nothing is written.
    store.setSessionId('missing', 'x');
    expect(store.get('missing')).toBeNull();
  });
});
