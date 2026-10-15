import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The working-tree paths each harness execution of a queue run left dirty that were clean when its
 * phase started: what the bundle check knows the task's own phases changed. Kept apart from
 * `executions`, whose row an adapter writes only once it reports its process.
 */
export const migration026 = {
  id: 26,
  name: '026_task_changed_files',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE task_changed_files (
        execution_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        queue_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        files_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX idx_task_changed_files_item ON task_changed_files(run_id, queue_id);
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE task_changed_files;');
  },
};
