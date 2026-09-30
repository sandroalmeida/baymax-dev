import type { Database as SqliteDatabase } from 'better-sqlite3';

/** Seed keys for the built-in presets as 002–006 seeded them, matched by their original name. */
const BUILTIN_SEED_KEYS: ReadonlyArray<readonly [name: string, seedKey: string]> = [
  ['Triple-Check', 'triple-check'],
  ['High Throughput', 'high-throughput'],
  ['Economy Local', 'economy-local'],
];

export const migration007 = {
  id: 7,
  name: '007_pipeline_archive_and_review_rounds',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE pipelines ADD COLUMN archived_at DATETIME;
      ALTER TABLE pipelines ADD COLUMN max_review_rounds INTEGER NOT NULL DEFAULT 3;
      ALTER TABLE pipelines ADD COLUMN seed_key TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pipelines_seed_key ON pipelines(seed_key);
    `);
    const backfill = db.prepare(
      'UPDATE pipelines SET seed_key = ? WHERE is_builtin = 1 AND name = ? AND seed_key IS NULL',
    );
    for (const [name, seedKey] of BUILTIN_SEED_KEYS) backfill.run(seedKey, name);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      DROP INDEX IF EXISTS idx_pipelines_seed_key;
      ALTER TABLE pipelines DROP COLUMN seed_key;
      ALTER TABLE pipelines DROP COLUMN max_review_rounds;
      ALTER TABLE pipelines DROP COLUMN archived_at;
    `);
  },
};
