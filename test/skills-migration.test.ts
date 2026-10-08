import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  migration019,
  MigrationRunner,
  SkillStore,
} from '../src/db/index.js';

describe('Migration 019: skills and their versions (#M8.5·1)', () => {
  let dbManager: DatabaseManager;
  const tables = () =>
    (
      dbManager
        .getDatabase()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  const columns = (table: string) =>
    (
      dbManager.getDatabase().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    ).map((row) => row.name);

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    const upTo018 = DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 18);
    new MigrationRunner(dbManager.getDatabase(), upTo018).runPendingMigrations();
  });

  afterEach(() => {
    dbManager.close();
  });

  it('runs after migration 018, and adds the two tables with their columns', () => {
    expect(DEFAULT_MIGRATIONS[18]).toBe(migration019);
    const before = tables();
    expect(before).not.toContain('skills');
    expect(before).not.toContain('skill_versions');

    const result = new MigrationRunner(
      dbManager.getDatabase(),
      DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 19),
    ).runPendingMigrations();
    expect(result.appliedCount).toBe(1);

    expect(tables()).toEqual([...before, 'skill_versions', 'skills'].sort());
    expect(columns('skills')).toEqual([
      'key',
      'is_builtin',
      'current_version',
      'created_at',
      'updated_at',
    ]);
    expect(columns('skill_versions')).toEqual([
      'skill_key',
      'version',
      'name',
      'description',
      'body',
      'content_hash',
      'created_at',
    ]);
    // The tables start empty: the seed fills them, not the migration.
    expect(new SkillStore(dbManager.getDatabase()).listSkills()).toEqual([]);
  });

  it('holds one row for a key and version, and no version of an unknown skill', () => {
    const db = dbManager.getDatabase();
    migration019.up(db);
    const insertVersion = (key: string, version: number) =>
      db
        .prepare(
          `INSERT INTO skill_versions (skill_key, version, name, description, body, content_hash)
           VALUES (?, ?, 'n', 'd', 'b', 'h')`,
        )
        .run(key, version);
    db.prepare("INSERT INTO skills (key, current_version) VALUES ('a-skill', 1)").run();
    insertVersion('a-skill', 1);
    expect(() => insertVersion('a-skill', 1)).toThrow(/UNIQUE/);
    expect(() =>
      db.prepare("INSERT INTO skills (key, current_version) VALUES ('a-skill', 1)").run(),
    ).toThrow(/UNIQUE/);
    expect(() => insertVersion('no-such-skill', 1)).toThrow(/FOREIGN KEY/);
  });

  it('down drops both tables, with rows in them, and leaves the others; up then works again', () => {
    const before = tables();
    const db = dbManager.getDatabase();
    migration019.up(db);
    new SkillStore(db).createSkill({ key: 'a-skill', name: 'A', description: 'd', body: 'b' });

    migration019.down(db);
    expect(tables()).toEqual(before);

    migration019.up(db);
    expect(new SkillStore(db).listSkills()).toEqual([]);
    // Running up twice changes nothing: the tables are created only when they are missing.
    new SkillStore(db).createSkill({ key: 'a-skill', name: 'A', description: 'd', body: 'b' });
    migration019.up(db);
    expect(new SkillStore(db).listSkills()).toHaveLength(1);
  });
});
