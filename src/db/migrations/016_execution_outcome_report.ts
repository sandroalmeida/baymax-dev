import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The report an agent ended its execution with, as JSON, and whether it gave one. `reported` is
 * NULL while the execution runs and for executions from before this migration.
 */
export const migration016 = {
  id: 16,
  name: '016_execution_outcome_report',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE executions ADD COLUMN outcome_report_json TEXT;
      ALTER TABLE executions ADD COLUMN reported INTEGER;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE executions DROP COLUMN outcome_report_json;
      ALTER TABLE executions DROP COLUMN reported;
    `);
  },
};
