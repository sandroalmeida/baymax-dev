import type { Database as SqliteDatabase } from 'better-sqlite3';

export const migration022 = {
  id: 22,
  name: '022_home_lab_servers',
  up(db: SqliteDatabase): void {
    db.exec(`CREATE TABLE home_lab_servers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
      discovery TEXT, last_successful_at TEXT
    );
    INSERT INTO home_lab_servers (id, name, url) VALUES
      ('llm-server', 'llm-server', 'http://llm-server:8080/v1'),
      ('tesla-server', 'tesla-server', 'http://tesla-server:8080/v1');
    UPDATE harness_models SET stale=1 WHERE harness='homelab';`);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE home_lab_servers');
  },
};
