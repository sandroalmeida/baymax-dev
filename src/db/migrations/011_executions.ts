import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * One row per harness process a queue run starts: the exact invocation, its timing and how it
 * ended. An audit trail only. Nothing reads it to decide what to dispatch.
 */
export const migration011 = {
  id: 11,
  name: '011_executions',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        project_id TEXT,
        queue_id TEXT,
        task_id TEXT,
        task_file TEXT NOT NULL,
        phase TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        cwd TEXT NOT NULL,
        env_json TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL DEFAULT 'running',
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        exit_code INTEGER,
        signal TEXT,
        timed_out INTEGER NOT NULL DEFAULT 0,
        halt_reason TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_executions_project ON executions(project_id);
      CREATE INDEX IF NOT EXISTS idx_executions_task ON executions(project_id, task_id);
      CREATE INDEX IF NOT EXISTS idx_executions_started ON executions(started_at);
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE IF EXISTS executions;');
  },
};
