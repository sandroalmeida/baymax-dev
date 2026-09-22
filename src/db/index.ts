/**
 * Baymax SQLite Storage Manager & Schema Migration Subsystem
 */

import type { DaemonConfig } from '../types/index.js';

export interface DatabaseManager {
  dbPath: string;
  isInitialized: boolean;
  initialize(): void;
  close(): void;
}

export interface MigrationRunner {
  runPendingMigrations(): number;
}

export function createDatabaseManager(config: DaemonConfig): DatabaseManager {
  return {
    dbPath: config.dbPath,
    isInitialized: false,
    initialize() {
      this.isInitialized = true;
    },
    close() {
      this.isInitialized = false;
    },
  };
}

export const DB_SUBSYSTEM = 'db';
