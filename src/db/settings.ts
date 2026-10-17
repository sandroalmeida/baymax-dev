import type { Database as SqliteDatabase } from 'better-sqlite3';

/** How many projects may have a queue run under way at once when nothing else is stored. */
export const DEFAULT_MAX_RUNNING_PROJECTS = 1;

const MAX_RUNNING_PROJECTS = 'maxRunningProjects';

/** Daemon-wide settings kept in SQLite (`daemon_settings`). */
export class SettingsStore {
  constructor(private readonly db: SqliteDatabase) {}

  /** The limit on projects with a run under way (running, paused or halted); 1 unless set. */
  get maxRunningProjects(): number {
    const row = this.db
      .prepare('SELECT value FROM daemon_settings WHERE key = ?')
      .get(MAX_RUNNING_PROJECTS) as { value: string } | undefined;
    const value = row ? Number(row.value) : NaN;
    return Number.isInteger(value) && value >= 1 ? value : DEFAULT_MAX_RUNNING_PROJECTS;
  }

  setMaxRunningProjects(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('The limit on running projects must be a whole number of at least 1');
    }
    this.db
      .prepare(
        `INSERT INTO daemon_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(MAX_RUNNING_PROJECTS, String(limit), new Date().toISOString());
  }
}
