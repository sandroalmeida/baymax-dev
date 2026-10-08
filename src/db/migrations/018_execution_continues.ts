import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The execution a reply turn continues: the same agent session, resumed with the operator's
 * reply. NULL for an execution that started its session, and for those from before this migration.
 */
export const migration018 = {
  id: 18,
  name: '018_execution_continues',
  up(db: SqliteDatabase): void {
    db.exec(`ALTER TABLE executions ADD COLUMN continues_execution_id TEXT;`);
  },
  down(db: SqliteDatabase): void {
    db.exec(`ALTER TABLE executions DROP COLUMN continues_execution_id;`);
  },
};
