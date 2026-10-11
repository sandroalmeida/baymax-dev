import type { Database as SqliteDatabase } from 'better-sqlite3';
export const migration023 = {
  id: 23,
  name: '023_claude_connections',
  up(db: SqliteDatabase): void {
    db.exec(`CREATE TABLE claude_connections (id TEXT PRIMARY KEY, revision TEXT NOT NULL,
      discovery_json TEXT, last_successful_at TEXT);
      ALTER TABLE executions ADD COLUMN connection_json TEXT;
      ALTER TABLE executions ADD COLUMN reported_cost_usd REAL;`);
  },
  down(db: SqliteDatabase): void {
    db.exec(`DROP TABLE claude_connections;
      ALTER TABLE executions DROP COLUMN connection_json;
      ALTER TABLE executions DROP COLUMN reported_cost_usd;`);
  },
};
