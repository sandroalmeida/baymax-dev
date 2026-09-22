/**
 * Baymax SQLite Storage Manager & Schema Migration Subsystem
 */

export * from './paths.js';
export * from './connection.js';

export interface MigrationRunner {
  runPendingMigrations(): number;
}

export const DB_SUBSYSTEM = 'db';
