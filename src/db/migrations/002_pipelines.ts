import type { Database as SqliteDatabase } from 'better-sqlite3';

export const migration002 = {
  id: 2,
  name: '002_pipelines',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pipelines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        refine_harness TEXT NOT NULL,
        refine_model TEXT NOT NULL,
        refine_effort TEXT,
        implement_harness TEXT NOT NULL,
        implement_model TEXT NOT NULL,
        implement_effort TEXT,
        review_harness TEXT NOT NULL,
        review_model TEXT NOT NULL,
        review_effort TEXT,
        rework_harness TEXT NOT NULL,
        rework_model TEXT NOT NULL,
        rework_effort TEXT,
        stage_overrides TEXT,
        is_default INTEGER DEFAULT 0,
        is_builtin INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_pipelines_name ON pipelines(name);
      CREATE INDEX IF NOT EXISTS idx_pipelines_default ON pipelines(is_default);
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      DROP TABLE IF EXISTS pipelines;
    `);
  },
};
