import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  createDatabaseManager,
  getDefaultBaymaxDir,
  getDefaultDbPath,
  resolveDbPath,
} from '@db';

describe('SQLite Database Manager & Paths', () => {
  const originalBaymaxHome = process.env.BAYMAX_HOME;
  let tempDir: string | null = null;

  beforeEach(() => {
    delete process.env.BAYMAX_HOME;
  });

  afterEach(() => {
    if (originalBaymaxHome !== undefined) {
      process.env.BAYMAX_HOME = originalBaymaxHome;
    } else {
      delete process.env.BAYMAX_HOME;
    }

    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  describe('Path resolution', () => {
    it('resolves default database path to ~/.baymax/baymax.db', () => {
      const defaultDir = getDefaultBaymaxDir();
      expect(defaultDir).toBe(path.join(os.homedir(), '.baymax'));
      expect(getDefaultDbPath()).toBe(path.join(defaultDir, 'baymax.db'));
      expect(resolveDbPath()).toBe(path.join(defaultDir, 'baymax.db'));
    });

    it('respects BAYMAX_HOME environment variable', () => {
      process.env.BAYMAX_HOME = '/custom/baymax/path';
      expect(getDefaultBaymaxDir()).toBe(path.resolve('/custom/baymax/path'));
      expect(getDefaultDbPath()).toBe(path.resolve('/custom/baymax/path/baymax.db'));
    });

    it('handles :memory: without expanding', () => {
      expect(resolveDbPath(':memory:')).toBe(':memory:');
    });

    it('expands tilde paths correctly', () => {
      const expanded = resolveDbPath('~/data/test.db');
      expect(expanded).toBe(path.join(os.homedir(), 'data/test.db'));
    });
  });

  describe('In-memory database connection', () => {
    it('initializes in-memory database with foreign keys enabled', () => {
      const dbMgr = createDatabaseManager({ dbPath: ':memory:' });
      expect(dbMgr.isInitialized).toBe(false);

      const db = dbMgr.initialize();
      expect(dbMgr.isInitialized).toBe(true);

      const fk = db.pragma('foreign_keys', { simple: true });
      expect(fk).toBe(1);

      db.exec('CREATE TABLE test_mem (id INTEGER PRIMARY KEY, name TEXT)');
      db.prepare('INSERT INTO test_mem (name) VALUES (?)').run('in-memory-item');
      const row = db.prepare('SELECT name FROM test_mem WHERE id = 1').get() as { name: string };
      expect(row.name).toBe('in-memory-item');

      dbMgr.close();
      expect(dbMgr.isInitialized).toBe(false);
    });
  });

  describe('File-backed database connection & auto-creation', () => {
    it('creates missing directories and sets WAL mode on disk', () => {
      tempDir = path.join(os.tmpdir(), `baymax-test-${Date.now()}`);
      const dbFile = path.join(tempDir, 'nested', 'deep', 'baymax.db');

      expect(fs.existsSync(tempDir)).toBe(false);

      const dbMgr = new DatabaseManager({ dbPath: dbFile });
      expect(dbMgr.isInitialized).toBe(false);

      const db = dbMgr.getDatabase();
      expect(dbMgr.isInitialized).toBe(true);
      expect(fs.existsSync(dbFile)).toBe(true);

      const journalMode = db.pragma('journal_mode', { simple: true });
      expect(journalMode).toBe('wal');

      const fk = db.pragma('foreign_keys', { simple: true });
      expect(fk).toBe(1);

      // Verify idempotent initialize returns same handle
      const db2 = dbMgr.initialize();
      expect(db2).toBe(db);

      dbMgr.close();
      expect(dbMgr.isInitialized).toBe(false);
    });
  });
});
