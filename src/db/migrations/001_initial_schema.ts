import type { Database as SqliteDatabase } from 'better-sqlite3';

export const migration001 = {
  id: 1,
  name: '001_initial_schema',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        is_active INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_projects_active ON projects(is_active);

      CREATE TABLE IF NOT EXISTS harness_registry (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        binary_path TEXT,
        is_available INTEGER DEFAULT 0,
        probed_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_harness_kind ON harness_registry(kind);
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      DROP TABLE IF EXISTS harness_registry;
      DROP TABLE IF EXISTS projects;
      DROP TABLE IF EXISTS app_config;
    `);
  },
};
