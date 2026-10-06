import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * 1 when a row's token counts are a character-count estimate, 0 when the CLI reported them, and
 * NULL for rows written before the flag existed: nothing recorded which they were.
 */
export const migration013 = {
  id: 13,
  name: '013_cost_ledger_estimate_flag',
  up(db: SqliteDatabase): void {
    db.exec('ALTER TABLE cost_ledger ADD COLUMN is_estimated INTEGER;');
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE cost_ledger DROP COLUMN is_estimated;');
  },
};
