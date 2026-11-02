import type { Database as SqliteDatabase } from 'better-sqlite3';

/** The owner's opt-in to a browser endpoint for a pipeline's review stage. NULL or 0 means off. */
export const migration034 = {
  id: 34,
  name: '034_review_browser_endpoint',
  up(db: SqliteDatabase): void {
    db.exec('ALTER TABLE pipelines ADD COLUMN review_browser_endpoint INTEGER;');
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE pipelines DROP COLUMN review_browser_endpoint;');
  },
};
