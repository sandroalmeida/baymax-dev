import type { Database as SqliteDatabase } from 'better-sqlite3';

export type DrainRunState = 'running' | 'paused' | 'halted' | 'completed' | 'aborted';

/** One explicit operator action on a halted run, recorded before the run acts on it. */
export interface DrainRunResolution {
  action: string;
  taskId?: string;
  note?: string;
  answers?: string[];
  /** The text of a `reply`: what the operator answered the agent's session with. */
  reply?: string;
  /** The halt this action answered: its reason and when it was raised. */
  haltReason?: string;
  haltTimestamp?: string;
  /**
   * For an `approve`: the fingerprint of the tree as it stood when the operator approved it, and
   * each path's digest. Finalize compares the tree with these, as it does with a review's.
   */
  fingerprint?: string;
  fingerprintPaths?: Record<string, string>;
  timestamp: string;
}

export interface DrainRunRecord {
  id: string;
  projectId: string;
  repositoryPath: string;
  state: DrainRunState;
  taskId: string | null;
  phase: string | null;
  completedTasks: number;
  message: string | null;
  /** The halt event that stopped the run, as the halt supervisor recorded it. */
  halt: Record<string, unknown> | null;
  /** Queue item IDs the operator skipped in this run. */
  skipped: string[];
  resolutions: DrainRunResolution[];
  updatedAt: string;
}

interface DrainRunRow {
  id: string;
  project_id: string;
  repository_path: string;
  state: DrainRunState;
  task_id: string | null;
  phase: string | null;
  completed_tasks: number;
  message: string | null;
  halt_json: string | null;
  skipped_json: string;
  resolutions_json: string;
  updated_at: string;
}

function mapRow(row: DrainRunRow): DrainRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    repositoryPath: row.repository_path,
    state: row.state,
    taskId: row.task_id,
    phase: row.phase,
    completedTasks: row.completed_tasks,
    message: row.message,
    halt: row.halt_json ? (JSON.parse(row.halt_json) as Record<string, unknown>) : null,
    skipped: JSON.parse(row.skipped_json) as string[],
    resolutions: JSON.parse(row.resolutions_json) as DrainRunResolution[],
    updatedAt: row.updated_at,
  };
}

/** Durable queue-run position, so a halt and its resolution survive a daemon restart. */
export class DrainRunStore {
  constructor(private readonly db: SqliteDatabase) {}

  save(record: Omit<DrainRunRecord, 'updatedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO drain_runs (id, project_id, repository_path, state, task_id, phase,
           completed_tasks, message, halt_json, skipped_json, resolutions_json, updated_at)
         VALUES (@id, @projectId, @repositoryPath, @state, @taskId, @phase, @completedTasks,
           @message, @halt, @skipped, @resolutions, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state, task_id = excluded.task_id,
           phase = excluded.phase, completed_tasks = excluded.completed_tasks,
           message = excluded.message, halt_json = excluded.halt_json,
           skipped_json = excluded.skipped_json, resolutions_json = excluded.resolutions_json,
           updated_at = excluded.updated_at`,
      )
      .run({
        ...record,
        halt: record.halt ? JSON.stringify(record.halt) : null,
        skipped: JSON.stringify(record.skipped),
        resolutions: JSON.stringify(record.resolutions),
        updatedAt: new Date().toISOString(),
      });
  }

  /** The most recently updated run, whatever its state. */
  latest(): DrainRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM drain_runs ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get() as DrainRunRow | undefined;
    return row ? mapRow(row) : null;
  }

  /** The most recently updated run of one project, whatever its state; other projects' are ignored. */
  latestForProject(projectId: string): DrainRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM drain_runs WHERE project_id = ?
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(projectId) as DrainRunRow | undefined;
    return row ? mapRow(row) : null;
  }

  /**
   * Every run not yet over (running, paused or halted), newest first, across projects. A run
   * left running or paused by a daemon that died is here too: restoring it makes it a halt.
   */
  unfinished(): DrainRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM drain_runs WHERE state IN ('running', 'paused', 'halted')
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all() as DrainRunRow[];
    return rows.map(mapRow);
  }

  saveFinalizeProgress(repositoryPath: string, progress: unknown | null): void {
    if (progress === null) {
      this.db
        .prepare('DELETE FROM finalize_progress WHERE repository_path = ?')
        .run(repositoryPath);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO finalize_progress (repository_path, progress_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(repository_path) DO UPDATE SET progress_json = excluded.progress_json,
           updated_at = excluded.updated_at`,
      )
      .run(repositoryPath, JSON.stringify(progress), new Date().toISOString());
  }

  listFinalizeProgress(): { repositoryPath: string; progress: unknown }[] {
    const rows = this.db
      .prepare('SELECT repository_path, progress_json FROM finalize_progress')
      .all() as { repository_path: string; progress_json: string }[];
    return rows.map((row) => ({
      repositoryPath: row.repository_path,
      progress: JSON.parse(row.progress_json) as unknown,
    }));
  }
}
