import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * `running` from the moment the process starts, `finished` once its exit is written, and
 * `interrupted` when the daemon died before it could write that exit.
 */
export type ExecutionState = 'running' | 'finished' | 'interrupted';

export interface ExecutionRecord {
  /** The execution ID, shared with the execution's cost ledger row. */
  id: string;
  runId: string | null;
  projectId: string | null;
  queueId: string | null;
  taskId: string | null;
  /** Repository-relative, as the cost ledger stores it. */
  taskFile: string;
  phase: string;
  harness: string;
  model: string;
  effort: string | null;
  command: string;
  args: string[];
  cwd: string;
  /** Only the variables Baymax added; never the inherited environment. */
  env: Record<string, string>;
  state: ExecutionState;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  /** The code the process reported; null while it runs or when a signal ended it. */
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** The halt this execution led to, if the run halted on it. */
  haltReason: string | null;
  /** The session (Claude) or thread (Codex) ID the CLI reported; null when it reported none. */
  sessionId: string | null;
  /** The sandbox the run was issued with; null when its stage set none. */
  sandbox: string | null;
}

export interface StartExecutionInput {
  id: string;
  runId?: string | null;
  projectId?: string | null;
  queueId?: string | null;
  taskId?: string | null;
  taskFile: string;
  phase: string;
  harness: string;
  model: string;
  effort?: string | null;
  sandbox?: string | null;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface FinishExecutionInput {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number | null;
}

export interface ExecutionFilter {
  projectId?: string;
  taskId?: string;
  limit?: number;
}

export const DEFAULT_EXECUTION_LIMIT = 100;
export const MAX_EXECUTION_LIMIT = 500;

interface ExecutionRow {
  id: string;
  run_id: string | null;
  project_id: string | null;
  queue_id: string | null;
  task_id: string | null;
  task_file: string;
  phase: string;
  harness: string;
  model: string;
  effort: string | null;
  command: string;
  args_json: string;
  cwd: string;
  env_json: string;
  state: ExecutionState;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  exit_code: number | null;
  signal: string | null;
  timed_out: number;
  halt_reason: string | null;
  session_id: string | null;
  sandbox: string | null;
}

function mapRow(row: ExecutionRow): ExecutionRecord {
  return {
    id: row.id,
    runId: row.run_id,
    projectId: row.project_id,
    queueId: row.queue_id,
    taskId: row.task_id,
    taskFile: row.task_file,
    phase: row.phase,
    harness: row.harness,
    model: row.model,
    effort: row.effort,
    command: row.command,
    args: JSON.parse(row.args_json) as string[],
    cwd: row.cwd,
    env: JSON.parse(row.env_json) as Record<string, string>,
    state: row.state,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    exitCode: row.exit_code,
    signal: row.signal,
    timedOut: row.timed_out === 1,
    haltReason: row.halt_reason,
    sessionId: row.session_id,
    sandbox: row.sandbox ?? null,
  };
}

/** Audit trail of the harness processes a queue run starts. Never read to decide a dispatch. */
export class ExecutionStore {
  constructor(private readonly db: SqliteDatabase) {}

  /** Written when the process starts. An ID names one execution, so a repeat keeps the first row. */
  start(input: StartExecutionInput): void {
    this.db
      .prepare(
        `INSERT INTO executions (id, run_id, project_id, queue_id, task_id, task_file, phase,
           harness, model, effort, sandbox, command, args_json, cwd, env_json, state, started_at)
         VALUES (@id, @runId, @projectId, @queueId, @taskId, @taskFile, @phase, @harness, @model,
           @effort, @sandbox, @command, @args, @cwd, @env, 'running', @startedAt)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run({
        id: input.id,
        runId: input.runId ?? null,
        projectId: input.projectId ?? null,
        queueId: input.queueId ?? null,
        taskId: input.taskId ?? null,
        taskFile: input.taskFile,
        phase: input.phase,
        harness: input.harness,
        model: input.model,
        effort: input.effort ?? null,
        sandbox: input.sandbox ?? null,
        command: input.command,
        args: JSON.stringify(input.args),
        cwd: input.cwd,
        env: JSON.stringify(input.env),
        startedAt: new Date().toISOString(),
      });
  }

  /** Written when the process exits. Only a running record is finished, and only once. */
  finish(id: string, input: FinishExecutionInput): void {
    this.db
      .prepare(
        `UPDATE executions SET state = 'finished', ended_at = @endedAt, duration_ms = @durationMs,
           exit_code = @exitCode, signal = @signal, timed_out = @timedOut
         WHERE id = @id AND state = 'running'`,
      )
      .run({
        id,
        endedAt: new Date().toISOString(),
        durationMs: input.durationMs,
        exitCode: input.exitCode,
        signal: input.signal,
        timedOut: input.timedOut ? 1 : 0,
      });
  }

  /** Written as soon as the CLI reports it, so a run cut off mid-phase still leaves its session. */
  setSessionId(id: string, sessionId: string): void {
    this.db.prepare('UPDATE executions SET session_id = ? WHERE id = ?').run(sessionId, id);
  }

  setHaltReason(id: string, reason: string): void {
    this.db.prepare('UPDATE executions SET halt_reason = ? WHERE id = ?').run(reason, id);
  }

  /**
   * Run at daemon startup: a record still `running` belongs to a daemon that died mid-phase.
   * Returns how many records it marked.
   */
  markInterrupted(): number {
    return this.db
      .prepare(`UPDATE executions SET state = 'interrupted' WHERE state = 'running'`)
      .run().changes;
  }

  get(id: string): ExecutionRecord | null {
    const row = this.db.prepare('SELECT * FROM executions WHERE id = ?').get(id) as
      ExecutionRow | undefined;
    return row ? mapRow(row) : null;
  }

  /** Newest first. */
  list(filter: ExecutionFilter = {}): ExecutionRecord[] {
    const conditions: string[] = [];
    const params: Record<string, string | number> = {
      limit: Math.min(Math.max(filter.limit ?? DEFAULT_EXECUTION_LIMIT, 1), MAX_EXECUTION_LIMIT),
    };
    if (filter.projectId) {
      conditions.push('project_id = @projectId');
      params.projectId = filter.projectId;
    }
    if (filter.taskId) {
      conditions.push('task_id = @taskId');
      params.taskId = filter.taskId;
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM executions ${where} ORDER BY started_at DESC, rowid DESC LIMIT @limit`,
      )
      .all(params) as ExecutionRow[];
    return rows.map(mapRow);
  }
}
