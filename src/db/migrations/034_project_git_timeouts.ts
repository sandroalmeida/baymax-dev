import type { Database as SqliteDatabase } from 'better-sqlite3';

/** A project's own limits for finalize's `git commit` and `git push`; NULL keeps the default. */
export const migration034 = {
  id: 34,
  name: '034_project_git_timeouts',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE projects ADD COLUMN commit_timeout_ms INTEGER;
      ALTER TABLE projects ADD COLUMN push_timeout_ms INTEGER;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE projects DROP COLUMN push_timeout_ms;
      ALTER TABLE projects DROP COLUMN commit_timeout_ms;
    `);
  },
};
