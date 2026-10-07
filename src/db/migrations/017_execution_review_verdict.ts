import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * How a review execution left its report: `promoted` (badge at QA) or `failed` (badge at In
 * progress), and the confidence of the heading it added. Both are NULL for other phases, for a
 * review that left any other badge, and for executions from before this migration.
 */
export const migration017 = {
  id: 17,
  name: '017_execution_review_verdict',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE executions ADD COLUMN review_verdict TEXT;
      ALTER TABLE executions ADD COLUMN review_confidence INTEGER;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE executions DROP COLUMN review_verdict;
      ALTER TABLE executions DROP COLUMN review_confidence;
    `);
  },
};
