import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The fingerprint of the change a review judged, recorded with its verdict. Null for every other
 * phase and for executions from before it was recorded.
 */
export const migration030 = {
  id: 30,
  name: '030_review_fingerprint',
  up(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions ADD COLUMN review_fingerprint TEXT;');
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions DROP COLUMN review_fingerprint;');
  },
};
