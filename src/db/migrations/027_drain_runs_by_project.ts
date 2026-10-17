import type { Database as SqliteDatabase } from 'better-sqlite3';

/** Each project's runs by recency, for a run manager that restores every project's own run. */
export const migration027 = {
  id: 27,
  name: '027_drain_runs_by_project',
  up(db: SqliteDatabase): void {
    db.exec('CREATE INDEX idx_drain_runs_project_updated ON drain_runs(project_id, updated_at);');
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP INDEX idx_drain_runs_project_updated;');
  },
};
