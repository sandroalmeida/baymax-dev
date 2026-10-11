import type { Database as SqliteDatabase } from 'better-sqlite3';
export const migration024 = {
  id: 24,
  name: '024_model_discovery_sources',
  up(db: SqliteDatabase): void {
    db.exec('CREATE TABLE model_discovery_sources (id TEXT PRIMARY KEY, state_json TEXT NOT NULL)');
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE model_discovery_sources');
    db.prepare('DELETE FROM app_config WHERE key=?').run('model_catalog.last_attempt');
  },
};
