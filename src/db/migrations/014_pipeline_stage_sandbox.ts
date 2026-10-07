import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The sandbox each pipeline stage sets for its harness. NULL means none is set: the CLI's own
 * configuration applies, as it did before the column existed.
 */
export const migration014 = {
  id: 14,
  name: '014_pipeline_stage_sandbox',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE pipelines ADD COLUMN refine_sandbox TEXT;
      ALTER TABLE pipelines ADD COLUMN implement_sandbox TEXT;
      ALTER TABLE pipelines ADD COLUMN review_sandbox TEXT;
      ALTER TABLE pipelines ADD COLUMN rework_sandbox TEXT;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE pipelines DROP COLUMN rework_sandbox;
      ALTER TABLE pipelines DROP COLUMN review_sandbox;
      ALTER TABLE pipelines DROP COLUMN implement_sandbox;
      ALTER TABLE pipelines DROP COLUMN refine_sandbox;
    `);
  },
};
