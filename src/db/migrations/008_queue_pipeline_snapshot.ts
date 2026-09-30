import type { Database as SqliteDatabase } from 'better-sqlite3';

/** The pipeline a queued task runs on, copied when the drain first starts work on the task. */
export const migration008 = {
  id: 8,
  name: '008_queue_pipeline_snapshot',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE queue_items ADD COLUMN pipeline_snapshot TEXT;
      ALTER TABLE queue_items ADD COLUMN pipeline_snapshot_at DATETIME;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE queue_items DROP COLUMN pipeline_snapshot_at;
      ALTER TABLE queue_items DROP COLUMN pipeline_snapshot;
    `);
  },
};
