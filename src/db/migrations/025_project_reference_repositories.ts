import type { Database as SqliteDatabase } from 'better-sqlite3';

/** Other local repositories a project's phases may read but never write, as a JSON array of paths. */
export const migration025 = {
  id: 25,
  name: '025_project_reference_repositories',
  up(db: SqliteDatabase): void {
    db.exec(
      "ALTER TABLE projects ADD COLUMN reference_repositories_json TEXT NOT NULL DEFAULT '[]';",
    );
  },
  down(db: SqliteDatabase): void {
    db.exec('ALTER TABLE projects DROP COLUMN reference_repositories_json;');
  },
};
