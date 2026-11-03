import type { Database as SqliteDatabase } from 'better-sqlite3';

/** Review rounds the owner granted a task past its pipeline's limit, one halt at a time. */
export const migration035 = {
  id: 35,
  name: '035_queue_extra_review_rounds',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE queue_items ADD COLUMN extra_review_rounds INTEGER NOT NULL DEFAULT 0;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE queue_items DROP COLUMN extra_review_rounds;
    `);
  },
};
