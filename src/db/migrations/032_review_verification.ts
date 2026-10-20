import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * How a review verified the change it judged (`live`, `ci-only` or `could-not-run`), from its
 * outcome report. Null for every other phase, for an unreported review, and for records from
 * before it was kept.
 */
export const migration032 = {
  id: 32,
  name: '032_review_verification',
  up(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions ADD COLUMN review_verification TEXT;');
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions DROP COLUMN review_verification;');
  },
};
