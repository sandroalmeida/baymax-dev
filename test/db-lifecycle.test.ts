import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager, DEFAULT_MIGRATIONS, MigrationRunner } from '../src/db/index.js';

interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface IndexInfo {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
}

describe('Database Lifecycle, Schema Integrity, & Constraints', () => {
  let tempDir: string;
  let dbPath: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-lifecycle-test-'));
    dbPath = path.join(tempDir, 'subfolder', 'test-lifecycle.db');
    dbManager = new DatabaseManager({ dbPath });
  });

  afterEach(() => {
    if (dbManager.isInitialized) {
      dbManager.close();
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs complete lifecycle on file-backed database with WAL and migrations', () => {
    expect(fs.existsSync(dbPath)).toBe(false);

    const db = dbManager.initialize();
    expect(fs.existsSync(dbPath)).toBe(true);

    // Verify WAL mode pragma
    const journalMode = db.pragma('journal_mode', { simple: true });
    expect(journalMode).toBe('wal');

    // Verify foreign keys pragma
    const foreignKeys = db.pragma('foreign_keys', { simple: true });
    expect(foreignKeys).toBe(1);

    // Run migrations
    const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
    const result = runner.runPendingMigrations();
    expect(result.appliedCount).toBe(DEFAULT_MIGRATIONS.length);
    expect(result.appliedNames).toContain('001_initial_schema');
    expect(result.appliedNames).toContain('002_pipelines');

    // Check tracking table
    const applied = runner.getAppliedMigrationNames();
    expect(applied).toContain('001_initial_schema');
    expect(applied).toContain('002_pipelines');
  });

  it('verifies exact schema column definitions, data types, and primary keys for all tables', () => {
    const db = dbManager.initialize();
    const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
    runner.runPendingMigrations();

    // Verify _migrations table schema
    const migrationsCols = db.pragma('table_info(_migrations)') as ColumnInfo[];
    expect(migrationsCols.map((c) => c.name)).toEqual(['id', 'name', 'applied_at']);
    expect(migrationsCols.map((c) => ({ name: c.name, type: c.type, pk: c.pk }))).toEqual([
      { name: 'id', type: 'INTEGER', pk: 1 },
      { name: 'name', type: 'TEXT', pk: 0 },
      { name: 'applied_at', type: 'DATETIME', pk: 0 },
    ]);

    // Verify app_config table schema
    const appConfigCols = db.pragma('table_info(app_config)') as ColumnInfo[];
    expect(appConfigCols.map((c) => c.name)).toEqual(['key', 'value', 'updated_at']);
    expect(appConfigCols.map((c) => ({ name: c.name, type: c.type, pk: c.pk }))).toEqual([
      { name: 'key', type: 'TEXT', pk: 1 },
      { name: 'value', type: 'TEXT', pk: 0 },
      { name: 'updated_at', type: 'DATETIME', pk: 0 },
    ]);

    // Verify projects table schema
    const projectsCols = db.pragma('table_info(projects)') as ColumnInfo[];
    expect(projectsCols.map((c) => c.name)).toEqual([
      'id',
      'name',
      'path',
      'is_active',
      'created_at',
      'reference_repositories_json',
      'commit_timeout_ms',
      'push_timeout_ms',
    ]);
    expect(projectsCols.map((c) => ({ name: c.name, type: c.type, pk: c.pk }))).toEqual([
      { name: 'id', type: 'TEXT', pk: 1 },
      { name: 'name', type: 'TEXT', pk: 0 },
      { name: 'path', type: 'TEXT', pk: 0 },
      { name: 'is_active', type: 'INTEGER', pk: 0 },
      { name: 'created_at', type: 'DATETIME', pk: 0 },
      { name: 'reference_repositories_json', type: 'TEXT', pk: 0 },
      { name: 'commit_timeout_ms', type: 'INTEGER', pk: 0 },
      { name: 'push_timeout_ms', type: 'INTEGER', pk: 0 },
    ]);

    // Verify harness_registry table schema
    const harnessCols = db.pragma('table_info(harness_registry)') as ColumnInfo[];
    expect(harnessCols.map((c) => c.name)).toEqual([
      'id',
      'kind',
      'binary_path',
      'is_available',
      'probed_at',
      'created_at',
    ]);
    expect(harnessCols.map((c) => ({ name: c.name, type: c.type, pk: c.pk }))).toEqual([
      { name: 'id', type: 'TEXT', pk: 1 },
      { name: 'kind', type: 'TEXT', pk: 0 },
      { name: 'binary_path', type: 'TEXT', pk: 0 },
      { name: 'is_available', type: 'INTEGER', pk: 0 },
      { name: 'probed_at', type: 'DATETIME', pk: 0 },
      { name: 'created_at', type: 'DATETIME', pk: 0 },
    ]);

    // Verify indexes exist
    const projectIndexes = db.pragma('index_list(projects)') as IndexInfo[];
    const projectIndexNames = projectIndexes.map((i) => i.name);
    expect(projectIndexNames).toContain('idx_projects_active');

    const harnessIndexes = db.pragma('index_list(harness_registry)') as IndexInfo[];
    const harnessIndexNames = harnessIndexes.map((i) => i.name);
    expect(harnessIndexNames).toContain('idx_harness_kind');

    // Verify pipelines table schema and indexes
    const pipelineCols = db.pragma('table_info(pipelines)') as ColumnInfo[];
    expect(pipelineCols.map((c) => c.name)).toContain('id');
    expect(pipelineCols.map((c) => c.name)).toContain('name');
    expect(pipelineCols.map((c) => c.name)).toContain('refine_harness');
    expect(pipelineCols.map((c) => c.name)).toContain('implement_harness');
    expect(pipelineCols.map((c) => c.name)).toContain('review_harness');
    expect(pipelineCols.map((c) => c.name)).toContain('rework_harness');
    expect(pipelineCols.map((c) => c.name)).toContain('is_default');

    const pipelineIndexes = db.pragma('index_list(pipelines)') as IndexInfo[];
    const pipelineIndexNames = pipelineIndexes.map((i) => i.name);
    expect(pipelineIndexNames).toContain('idx_pipelines_name');
    expect(pipelineIndexNames).toContain('idx_pipelines_default');
  });

  it('enforces foreign key constraints when referencing projects(id)', () => {
    const db = dbManager.initialize();
    const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
    runner.runPendingMigrations();

    // Create temporary child table referencing projects(id)
    db.exec(`
      CREATE TABLE IF NOT EXISTS test_catalogs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL
      );
    `);

    // Insert child row with non-existent project_id must fail
    expect(() => {
      db.prepare('INSERT INTO test_catalogs (id, project_id, name) VALUES (?, ?, ?)').run(
        'cat-1',
        'non-existent-project',
        'Main Catalog',
      );
    }).toThrowError(/FOREIGN KEY constraint failed/);

    // Now insert a valid project
    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
      'proj-1',
      'Baymax',
      '/path/to/baymax',
    );

    // Insert child row referencing valid project_id must succeed
    expect(() => {
      db.prepare('INSERT INTO test_catalogs (id, project_id, name) VALUES (?, ?, ?)').run(
        'cat-1',
        'proj-1',
        'Main Catalog',
      );
    }).not.toThrow();

    // Cascading delete: deleting parent project deletes child catalog
    db.prepare('DELETE FROM projects WHERE id = ?').run('proj-1');
    const child = db.prepare('SELECT * FROM test_catalogs WHERE id = ?').get('cat-1');
    expect(child).toBeUndefined();
  });
});
