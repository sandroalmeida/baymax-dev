import fs from 'node:fs';
import path from 'node:path';
import Database, { type Database as SqliteDatabase } from 'better-sqlite3';
import { resolveDbPath } from './paths.js';

export interface DatabaseManagerOptions {
  dbPath?: string;
  timeout?: number;
  readonly?: boolean;
  fileMustExist?: boolean;
  verbose?: (message?: unknown, ...additionalArgs: unknown[]) => void;
}

export class DatabaseManager {
  readonly dbPath: string;
  private readonly options: DatabaseManagerOptions;
  private db: SqliteDatabase | null = null;

  constructor(options?: DatabaseManagerOptions) {
    this.options = options ?? {};
    this.dbPath = resolveDbPath(this.options.dbPath);
  }

  get isInitialized(): boolean {
    return this.db !== null && this.db.open;
  }

  initialize(): SqliteDatabase {
    if (this.db && this.db.open) {
      return this.db;
    }

    if (this.dbPath !== ':memory:') {
      const parentDir = path.dirname(this.dbPath);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
    }

    const sqliteOptions = {
      readonly: this.options.readonly ?? false,
      fileMustExist: this.options.fileMustExist ?? false,
      timeout: this.options.timeout ?? 5000,
      verbose: this.options.verbose,
    };

    const db = new Database(this.dbPath, sqliteOptions);

    if (this.dbPath !== ':memory:') {
      db.pragma('journal_mode = WAL');
    }

    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma(`busy_timeout = ${this.options.timeout ?? 5000}`);

    this.db = db;
    return db;
  }

  getDatabase(): SqliteDatabase {
    if (!this.db || !this.db.open) {
      return this.initialize();
    }
    return this.db;
  }

  close(): void {
    if (this.db) {
      if (this.db.open) {
        this.db.close();
      }
      this.db = null;
    }
  }
}

export function createDatabaseManager(options?: DatabaseManagerOptions): DatabaseManager {
  return new DatabaseManager(options);
}
