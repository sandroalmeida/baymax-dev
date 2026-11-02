import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * `running` from the moment the process starts, `finished` once its exit is written, and
 * `interrupted` when the daemon died before it could write that exit.
 */
export type ExecutionState = 'running' | 'finished' | 'interrupted';

export interface ExecutionRecord {
  connection?: import('../types/claudeConnection.js').ClaudeConnectionBinding | null;
  reportedCostUsd?: number | null;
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
  /** The key of the skill the stage named when the run started; null for a run from before. */
  skillKey: string | null;
  /**
   * That skill's current version in the registry when the run started; null when the registry
   * did not hold the key. The agent ran the copy installed in its own folder.
   */
  skillVersion: number | null;
  /**
   * The token counts from the execution's cost ledger row; null when no cost row was written (a
   * run still going, or one stopped before any harness output).
   */
  tokens: ExecutionTokens | null;
  /** The report the agent ended with; null when it gave none that holds. */
  report: ExecutionOutcomeReport | null;
  /**
   * True when the execution ended with a valid report and false when it ended without one. Null
   * while it runs, when it was cut off, and for executions from before reports were stored.
   */
  reported: boolean | null;
  /**
   * How a review left its report's Status badge: `promoted` at QA, `failed` at In progress. Null
   * for every other phase and for a review that left any other badge.
   */
  reviewVerdict: ReviewVerdict | null;
  /** The confidence of the verdict heading the review added; null when it added none readable. */
  reviewConfidence: number | null;
  /**
   * The fingerprint of the change the review judged, computed by Baymax when its verdict was
   * recorded. Null for every other phase, for executions from before it was recorded, and when
   * Git could not be read.
   */
  reviewFingerprint: string | null;
  /**
   * The digest of each path in that fingerprint, path to SHA-256, so a later change can be named
   * path by path. Null wherever the fingerprint is, and for reviews from before it was kept.
   */
  reviewFingerprintPaths: Record<string, string> | null;
  /**
   * How a review verified the change (`live`, `ci-only`, `could-not-run`), from its outcome report.
   * Null for every other phase, for an unreported review, and for records from before it was kept.
   */
  reviewVerification: string | null;
  /**
   * How many of the report's acceptance criteria the review found met, and how many it judged,
   * from the verdict callout it added (M9.4·2). Null for every other phase, for a review whose
   * callout has no criteria list, and for records from before they were kept.
   */
  reviewCriteriaMet: number | null;
  reviewCriteriaTotal: number | null;
  /**
   * The execution this one continues: a reply turn resumes that execution's session. Null for an
   * execution that started its own session.
   */
  continuesExecutionId: string | null;
}

export type ReviewVerdict = 'promoted' | 'failed';

/** An agent's own account of its run (`OutcomeReport` in `src/orchestrator/outcomeReport.ts`). */
export interface ExecutionOutcomeReport {
  outcome: string;
  summary: string;
  questions: string[];
  /** A review's only: how it verified the change. */
  verification?: string;
}

/** The token counts of an execution's cost ledger row, which has the same ID. */
export interface ExecutionTokens {
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  /** True when the counts are a character-count estimate; null for a row older than the flag. */
  isEstimated: boolean | null;
}

export interface StartExecutionInput {
  connection?: import('../types/claudeConnection.js').ClaudeConnectionBinding;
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
  skillKey?: string | null;
  skillVersion?: number | null;
  continuesExecutionId?: string | null;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface FinishExecutionInput {
  reportedCostUsd?: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number | null;
  /** The valid report the run ended with; without one the execution is recorded as unreported. */
  report?: ExecutionOutcomeReport | null;
}

export interface ExecutionFilter {
  projectId?: string;
  taskId?: string;
  limit?: number;
}

export const DEFAULT_EXECUTION_LIMIT = 100;
export const MAX_EXECUTION_LIMIT = 500;

interface ExecutionRow {
  connection_json: string | null;
  reported_cost_usd: number | null;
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
  skill_key: string | null;
  skill_version: number | null;
  outcome_report_json: string | null;
  reported: number | null;
  review_verdict: ReviewVerdict | null;
  review_confidence: number | null;
  review_fingerprint: string | null;
  review_fingerprint_paths: string | null;
  review_verification: string | null;
  review_criteria_met: number | null;
  review_criteria_total: number | null;
  continues_execution_id: string | null;
  /** From the cost ledger row with the same ID, when there is one. */
  cost_id: string | null;
  cost_input_tokens: number | null;
  cost_output_tokens: number | null;
  cost_cache_tokens: number | null;
  cost_is_estimated: number | null;
}

/** Every execution with its cost ledger row's token counts beside it. */
const SELECT_EXECUTIONS = `
  SELECT e.*, c.id AS cost_id, c.input_tokens AS cost_input_tokens,
    c.output_tokens AS cost_output_tokens, c.cache_tokens AS cost_cache_tokens,
    c.is_estimated AS cost_is_estimated
  FROM executions e LEFT JOIN cost_ledger c ON c.id = e.id`;

function mapRow(row: ExecutionRow): ExecutionRecord {
  return {
    connection: row.connection_json
      ? (JSON.parse(
          row.connection_json,
        ) as import('../types/claudeConnection.js').ClaudeConnectionBinding)
      : null,
    reportedCostUsd: row.reported_cost_usd ?? null,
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
    skillKey: row.skill_key ?? null,
    skillVersion: row.skill_version ?? null,
    report: row.outcome_report_json
      ? (JSON.parse(row.outcome_report_json) as ExecutionOutcomeReport)
      : null,
    reported: row.reported === null || row.reported === undefined ? null : row.reported === 1,
    reviewVerdict: row.review_verdict ?? null,
    reviewConfidence: row.review_confidence ?? null,
    reviewFingerprint: row.review_fingerprint ?? null,
    reviewVerification: row.review_verification ?? null,
    reviewCriteriaMet: row.review_criteria_met ?? null,
    reviewCriteriaTotal: row.review_criteria_total ?? null,
    reviewFingerprintPaths: row.review_fingerprint_paths
      ? (JSON.parse(row.review_fingerprint_paths) as Record<string, string>)
      : null,
    continuesExecutionId: row.continues_execution_id ?? null,
    tokens: row.cost_id
      ? {
          inputTokens: row.cost_input_tokens ?? 0,
          outputTokens: row.cost_output_tokens ?? 0,
          cacheTokens: row.cost_cache_tokens ?? 0,
          isEstimated: row.cost_is_estimated === null ? null : row.cost_is_estimated === 1,
        }
      : null,
  };
}

/**
 * Audit trail of the harness processes a queue run starts. Read to decide what runs in two
 * places only: `countFailedReviews`, the review rounds Baymax itself saw fail, and a reply, which
 * continues `latestForQueueItem` with what that record holds (`sessionChain` gives the cost of a
 * turn whose CLI reports the session's total).
 */
export class ExecutionStore {
  constructor(private readonly db: SqliteDatabase) {}

  /**
   * Written when the process starts. An ID names one execution, so a repeat keeps the first row.
   * A reply turn's link and the skill the run was started with are written with its row, in the
   * same transaction; a row that has neither is written as it always was.
   */
  start(input: StartExecutionInput): void {
    const continues = input.continuesExecutionId;
    const skillKey = input.skillKey;
    if (!continues && !skillKey) {
      this.insert(input);
      return;
    }
    this.db.transaction(() => {
      if (this.insert(input) === 0) return;
      if (continues) {
        this.db
          .prepare('UPDATE executions SET continues_execution_id = ? WHERE id = ?')
          .run(continues, input.id);
      }
      if (skillKey) {
        this.db
          .prepare('UPDATE executions SET skill_key = ?, skill_version = ? WHERE id = ?')
          .run(skillKey, input.skillVersion ?? null, input.id);
      }
    })();
  }

  /** Inserts the running row; returns 0 when the ID already has one. */
  private insert(input: StartExecutionInput): number {
    return this.db
      .prepare(
        `INSERT INTO executions (id, run_id, project_id, queue_id, task_id, task_file, phase,
           harness, model, effort, sandbox, command, args_json, cwd, env_json, state, started_at, connection_json)
         VALUES (@id, @runId, @projectId, @queueId, @taskId, @taskFile, @phase, @harness, @model,
           @effort, @sandbox, @command, @args, @cwd, @env, 'running', @startedAt, @connection)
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
        connection: input.connection ? JSON.stringify(input.connection) : null,
        startedAt: new Date().toISOString(),
      }).changes;
  }

  /** Written when the process exits. Only a running record is finished, and only once. */
  finish(id: string, input: FinishExecutionInput): void {
    this.db
      .prepare(
        `UPDATE executions SET state = 'finished', ended_at = @endedAt, duration_ms = @durationMs,
           exit_code = @exitCode, signal = @signal, timed_out = @timedOut,
           outcome_report_json = @report, reported = @reported, reported_cost_usd = @reportedCost,
           review_verification = @verification
         WHERE id = @id AND state = 'running'`,
      )
      .run({
        id,
        endedAt: new Date().toISOString(),
        durationMs: input.durationMs,
        exitCode: input.exitCode,
        signal: input.signal,
        timedOut: input.timedOut ? 1 : 0,
        report: input.report ? JSON.stringify(input.report) : null,
        reported: input.report ? 1 : 0,
        reportedCost: input.reportedCostUsd ?? null,
        // Only a review's report carries it; the parser sets it for no other phase.
        verification: input.report?.verification ?? null,
      });
  }

  /** Written as soon as the CLI reports it, so a run cut off mid-phase still leaves its session. */
  setSessionId(id: string, sessionId: string): void {
    this.db.prepare('UPDATE executions SET session_id = ? WHERE id = ?').run(sessionId, id);
  }

  setHaltReason(id: string, reason: string): void {
    this.db.prepare('UPDATE executions SET halt_reason = ? WHERE id = ?').run(reason, id);
  }

  /** Written when a review's process ends, from the report as the review left it. */
  setReviewVerdict(
    id: string,
    verdict: ReviewVerdict,
    confidence: number | null,
    fingerprint: string | null = null,
    fingerprintPaths: Record<string, string> | null = null,
  ): void {
    this.db
      .prepare(
        `UPDATE executions SET review_verdict = ?, review_confidence = ?, review_fingerprint = ?,
           review_fingerprint_paths = ? WHERE id = ?`,
      )
      .run(
        verdict,
        confidence,
        fingerprint,
        fingerprintPaths ? JSON.stringify(fingerprintPaths) : null,
        id,
      );
  }

  /** Written with a review's verdict: how many acceptance criteria it found met, of how many. */
  setReviewCriteria(id: string, met: number | null, total: number | null): void {
    this.db
      .prepare(
        'UPDATE executions SET review_criteria_met = ?, review_criteria_total = ? WHERE id = ?',
      )
      .run(met, total, id);
  }

  /**
   * Written when a phase ends, whether or not its adapter wrote an execution row: the paths it
   * left dirty that were clean when it started. One record per execution; a repeat keeps the first.
   */
  recordChangedFiles(input: {
    executionId: string;
    runId: string;
    queueId: string;
    phase: string;
    files: string[];
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO task_changed_files
           (execution_id, run_id, queue_id, phase, files_json, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.executionId,
        input.runId,
        input.queueId,
        input.phase,
        JSON.stringify(input.files),
        new Date().toISOString(),
      );
  }

  /**
   * Each path one queue item's executions changed, with the phases that changed it. Every run
   * counts: a task stopped in one run is picked up in the next with the same work on disk.
   */
  changedFilesOfQueueItem(queueId: string): Map<string, string[]> {
    const rows = this.db
      .prepare(
        `SELECT phase, files_json FROM task_changed_files
         WHERE queue_id = ? ORDER BY recorded_at, rowid`,
      )
      .all(queueId) as Array<{ phase: string; files_json: string }>;
    const changed = new Map<string, string[]>();
    for (const row of rows) {
      for (const file of JSON.parse(row.files_json) as string[]) {
        const phases = changed.get(file) ?? [];
        if (!phases.includes(row.phase)) phases.push(row.phase);
        changed.set(file, phases);
      }
    }
    return changed;
  }

  /** The review executions of a queue item that left its report at In progress. */
  countFailedReviews(queueId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS failed FROM executions
         WHERE queue_id = ? AND phase = 'review' AND review_verdict = 'failed'`,
      )
      .get(queueId) as { failed: number };
    return row.failed;
  }

  /**
   * The newest review of a queue item that promoted its report to QA: the one whose fingerprint
   * finalize compares the tree with. Null when none did.
   */
  latestPromotedReview(queueId: string): ExecutionRecord | null {
    const row = this.db
      .prepare(
        `${SELECT_EXECUTIONS} WHERE e.queue_id = ? AND e.phase = 'review'
           AND e.review_verdict = 'promoted'
         ORDER BY COALESCE(e.ended_at, e.started_at) DESC, e.started_at DESC, e.rowid DESC LIMIT 1`,
      )
      .get(queueId) as ExecutionRow | undefined;
    return row ? mapRow(row) : null;
  }

  /** The newest execution of a queue item: the one a reply to its halt continues. */
  latestForQueueItem(queueId: string): ExecutionRecord | null {
    const row = this.db
      .prepare(
        `${SELECT_EXECUTIONS} WHERE e.queue_id = ? ORDER BY e.started_at DESC, e.rowid DESC LIMIT 1`,
      )
      .get(queueId) as ExecutionRow | undefined;
    return row ? mapRow(row) : null;
  }

  /**
   * The executions of one session, oldest first: `id`, the execution it continues, and so on
   * back to the one that started the session.
   */
  sessionChain(id: string): ExecutionRecord[] {
    const chain: ExecutionRecord[] = [];
    const seen = new Set<string>();
    for (let next: string | null = id; next && !seen.has(next);) {
      seen.add(next);
      const record = this.get(next);
      if (!record) break;
      chain.unshift(record);
      next = record.continuesExecutionId;
    }
    return chain;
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
    const row = this.db.prepare(`${SELECT_EXECUTIONS} WHERE e.id = ?`).get(id) as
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
      conditions.push('e.project_id = @projectId');
      params.projectId = filter.projectId;
    }
    if (filter.taskId) {
      conditions.push('e.task_id = @taskId');
      params.taskId = filter.taskId;
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `${SELECT_EXECUTIONS} ${where} ORDER BY e.started_at DESC, e.rowid DESC LIMIT @limit`,
      )
      .all(params) as ExecutionRow[];
    return rows.map(mapRow);
  }
}
