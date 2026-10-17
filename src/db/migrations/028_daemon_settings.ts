import type { Database as SqliteDatabase } from 'better-sqlite3';

/** Daemon-wide settings, one value per key: the limit on projects running at once, to start. */
export const migration028 = {
  id: 28,
  name: '028_daemon_settings',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE daemon_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE daemon_settings;');
  },
};
