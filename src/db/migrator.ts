import type { Database as SqliteDatabase } from 'better-sqlite3';
import { DEFAULT_MIGRATIONS } from './migrations/index.js';

export interface Migration {
  id: number;
  name: string;
  up: (db: SqliteDatabase) => void;
  down?: (db: SqliteDatabase) => void;
}

export interface MigrationRecord {
  id: number;
  name: string;
  applied_at: string;
}

export interface MigrationResult {
  appliedCount: number;
  appliedNames: string[];
}

export class MigrationRunner {
  private readonly db: SqliteDatabase;
  private readonly migrations: Migration[];

  constructor(db: SqliteDatabase, migrations?: Migration[]) {
    this.db = db;
    this.migrations = migrations ?? DEFAULT_MIGRATIONS;
  }

  ensureMigrationTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
  }

  getAppliedMigrationNames(): string[] {
    this.ensureMigrationTable();
    const rows = this.db.prepare('SELECT name FROM _migrations ORDER BY id ASC').all() as {
      name: string;
    }[];
    return rows.map((r) => r.name);
  }

  getPendingMigrations(): Migration[] {
    const applied = new Set(this.getAppliedMigrationNames());
    return this.migrations.filter((m) => !applied.has(m.name)).sort((a, b) => a.id - b.id);
  }

  runPendingMigrations(): MigrationResult {
    this.ensureMigrationTable();
    const pending = this.getPendingMigrations();

    if (pending.length === 0) {
      return {
        appliedCount: 0,
        appliedNames: [],
      };
    }

    const appliedNames: string[] = [];

    const applyAll = this.db.transaction(() => {
      const insert = this.db.prepare('INSERT INTO _migrations (name) VALUES (?)');
      for (const migration of pending) {
        migration.up(this.db);
        insert.run(migration.name);
        appliedNames.push(migration.name);
      }
    });

    applyAll();

    return {
      appliedCount: appliedNames.length,
      appliedNames,
    };
  }
}

export function createMigrationRunner(
  db: SqliteDatabase,
  migrations?: Migration[],
): MigrationRunner {
  return new MigrationRunner(db, migrations);
}
