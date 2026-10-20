import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * How many of the report's acceptance criteria a review found met, out of how many it judged
 * (M9.4·2), from the verdict callout it added. Null for every other phase, for a review whose
 * callout has no criteria list, and for records from before they were kept.
 */
export const migration033 = {
  id: 33,
  name: '033_review_criteria',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE executions ADD COLUMN review_criteria_met INTEGER;
      ALTER TABLE executions ADD COLUMN review_criteria_total INTEGER;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE executions DROP COLUMN review_criteria_total;
      ALTER TABLE executions DROP COLUMN review_criteria_met;
    `);
  },
};
