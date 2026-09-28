import type { Database as SqliteDatabase } from 'better-sqlite3';

export const migration006 = {
  id: 6,
  name: '006_drain_runs',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS drain_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        repository_path TEXT NOT NULL,
        state TEXT NOT NULL,
        task_id TEXT,
        phase TEXT,
        completed_tasks INTEGER NOT NULL DEFAULT 0,
        message TEXT,
        halt_json TEXT,
        skipped_json TEXT NOT NULL DEFAULT '[]',
        resolutions_json TEXT NOT NULL DEFAULT '[]',
        started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_drain_runs_updated ON drain_runs(updated_at);

      CREATE TABLE IF NOT EXISTS finalize_progress (
        repository_path TEXT PRIMARY KEY,
        progress_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE IF EXISTS finalize_progress; DROP TABLE IF EXISTS drain_runs;');
  },
};
