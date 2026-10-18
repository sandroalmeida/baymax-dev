import type { Database as SqliteDatabase } from 'better-sqlite3';

/** How many phases each home-lab server runs at once, across every run: one, to start. */
export const migration029 = {
  id: 29,
  name: '029_home_lab_server_slots',
  up(db: SqliteDatabase): void {
    db.exec(
      'ALTER TABLE home_lab_servers ADD COLUMN max_concurrent_phases INTEGER NOT NULL DEFAULT 1;',
    );
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE home_lab_servers DROP COLUMN max_concurrent_phases;');
  },
};
