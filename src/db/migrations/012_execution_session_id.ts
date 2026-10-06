import type { Database as SqliteDatabase } from 'better-sqlite3';

/** The session (Claude) or thread (Codex) ID the CLI reported for an execution. */
export const migration012 = {
  id: 12,
  name: '012_execution_session_id',
  up(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions ADD COLUMN session_id TEXT;');
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE executions DROP COLUMN session_id;');
  },
};
