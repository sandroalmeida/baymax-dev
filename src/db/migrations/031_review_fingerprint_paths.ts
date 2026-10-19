import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The digest of each path in a review's fingerprint, as a JSON object of path to digest, so a
 * finalize that finds the tree changed can name the paths. Null wherever the fingerprint is, and
 * for reviews recorded before it was kept.
 */
export const migration031 = {
  id: 31,
  name: '031_review_fingerprint_paths',
  up(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions ADD COLUMN review_fingerprint_paths TEXT;');
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions DROP COLUMN review_fingerprint_paths;');
  },
};
