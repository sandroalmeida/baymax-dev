import type { Database as SqliteDatabase } from 'better-sqlite3';

const STAGES = ['refine', 'implement', 'review', 'rework'] as const;

/** The models each harness can run, discovered from the harness or registered by the user. */
export const migration009 = {
  id: 9,
  name: '009_harness_models',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS harness_models (
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        display_name TEXT,
        source TEXT NOT NULL CHECK (source IN ('discovered', 'registered')),
        efforts TEXT,
        verification_status TEXT NOT NULL DEFAULT 'unverified'
          CHECK (verification_status IN ('unverified', 'verified', 'failed')),
        verification_error TEXT,
        verified_at DATETIME,
        first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        stale INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (harness, model)
      );
    `);
    // Every model a pipeline already names stays valid: it enters the catalog as registered.
    const used = STAGES.map(
      (stage) =>
        `SELECT TRIM(${stage}_harness) AS harness, TRIM(${stage}_model) AS model FROM pipelines`,
    ).join(' UNION ');
    db.exec(`
      INSERT OR IGNORE INTO harness_models (harness, model, source)
      SELECT harness, model, 'registered' FROM (${used})
      WHERE harness <> '' AND model <> '';
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE IF EXISTS harness_models;');
  },
};
