import type { Database as SqliteDatabase } from 'better-sqlite3';

/** The sandbox an execution was issued with; NULL when its stage set none. */
export const migration015 = {
  id: 15,
  name: '015_execution_sandbox',
  up(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions ADD COLUMN sandbox TEXT;');
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions DROP COLUMN sandbox;');
  },
};
