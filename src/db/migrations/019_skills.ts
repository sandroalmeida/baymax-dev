import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The skills Baymax holds, and every version of each. A skill's text lives in its versions: a save
 * adds a row to `skill_versions` and moves `current_version`; no version row is changed or removed.
 */
export const migration019 = {
  id: 19,
  name: '019_skills',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS skills (
        key TEXT PRIMARY KEY,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        current_version INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS skill_versions (
        skill_key TEXT NOT NULL REFERENCES skills(key),
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        body TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (skill_key, version)
      );
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE IF EXISTS skill_versions; DROP TABLE IF EXISTS skills;');
  },
};
