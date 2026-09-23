import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  createDatabaseManager,
  createMigrationRunner,
} from '@db';

describe('Schema Migration Runner & Initial Tables', () => {
  let dbMgr: DatabaseManager;

  beforeEach(() => {
    dbMgr = createDatabaseManager({ dbPath: ':memory:' });
  });

  afterEach(() => {
    dbMgr.close();
  });

  it('runs initial migration 001 and creates tracking table', () => {
    const db = dbMgr.initialize();
    const runner = createMigrationRunner(db);

    const result = runner.runPendingMigrations();
    expect(result.appliedCount).toBe(DEFAULT_MIGRATIONS.length);
    expect(result.appliedNames).toContain('001_initial_schema');
    expect(result.appliedNames).toContain('002_pipelines');

    const applied = runner.getAppliedMigrationNames();
    expect(applied).toContain('001_initial_schema');
    expect(applied).toContain('002_pipelines');
  });

  it('creates app_config, projects, and harness_registry tables', () => {
    const db = dbMgr.initialize();
    const runner = new MigrationRunner(db);
    runner.runPendingMigrations();

    // Verify app_config table
    db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?)').run('daemon.port', '4000');
    const configRow = db
      .prepare('SELECT key, value FROM app_config WHERE key = ?')
      .get('daemon.port') as { key: string; value: string };
    expect(configRow.value).toBe('4000');

    // Verify projects table
    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
      'proj-1',
      'baymax',
      '/tmp/baymax',
    );
    const projRow = db
      .prepare('SELECT id, name, is_active FROM projects WHERE id = ?')
      .get('proj-1') as { id: string; name: string; is_active: number };
    expect(projRow.name).toBe('baymax');
    expect(projRow.is_active).toBe(0);

    // Verify projects UNIQUE path constraint
    expect(() => {
      db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
        'proj-2',
        'baymax-duplicate',
        '/tmp/baymax',
      );
    }).toThrow();

    // Verify harness_registry table
    db.prepare(
      'INSERT INTO harness_registry (id, kind, binary_path, is_available) VALUES (?, ?, ?, ?)',
    ).run('h-1', 'claude', '/usr/local/bin/claude', 1);
    const harnessRow = db
      .prepare('SELECT kind, is_available FROM harness_registry WHERE id = ?')
      .get('h-1') as { kind: string; is_available: number };
    expect(harnessRow.kind).toBe('claude');
    expect(harnessRow.is_available).toBe(1);
  });

  it('is an idempotent no-op when re-running on an up-to-date database', () => {
    const db = dbMgr.initialize();
    const runner = createMigrationRunner(db);

    const firstRun = runner.runPendingMigrations();
    expect(firstRun.appliedCount).toBe(DEFAULT_MIGRATIONS.length);

    const secondRun = runner.runPendingMigrations();
    expect(secondRun.appliedCount).toBe(0);
    expect(secondRun.appliedNames).toHaveLength(0);
  });

  it('rolls back completely if a migration throws an error', () => {
    const db = dbMgr.initialize();
    const failingMigrations = [
      {
        id: 1,
        name: '001_initial_schema',
        up(database: typeof db) {
          database.exec('CREATE TABLE temp_before (id INTEGER PRIMARY KEY);');
        },
      },
      {
        id: 2,
        name: '002_broken_migration',
        up(database: typeof db) {
          database.exec('CREATE TABLE temp_failing (id INTEGER PRIMARY KEY);');
          throw new Error('Forced migration failure');
        },
      },
    ];

    const runner = new MigrationRunner(db, failingMigrations);

    expect(() => runner.runPendingMigrations()).toThrow('Forced migration failure');

    // Both tables should have been rolled back
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('temp_before', 'temp_failing')",
      )
      .all();
    expect(tables).toHaveLength(0);

    // Tracking table should not record failed migrations
    const applied = runner.getAppliedMigrationNames();
    expect(applied).toHaveLength(0);
  });
});
