import type { Database as SqliteDatabase } from 'better-sqlite3';

/** Safe discovery metadata and the setting a model's last execution verification actually used. */
export const migration021 = {
  id: 21,
  name: '021_model_capabilities',
  up(db: SqliteDatabase): void {
    db.exec(
      'ALTER TABLE harness_models ADD COLUMN capabilities TEXT; ALTER TABLE harness_models ADD COLUMN verified_effort TEXT;',
    );
  },
  down(db: SqliteDatabase): void {
    db.exec(
      'ALTER TABLE harness_models DROP COLUMN verified_effort; ALTER TABLE harness_models DROP COLUMN capabilities;',
    );
  },
};
