import os from 'node:os';
import path from 'node:path';

/**
 * Returns the default Baymax data directory (~/.baymax or $BAYMAX_HOME).
 */
export function getDefaultBaymaxDir(): string {
  const envHome = process.env.BAYMAX_HOME?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), '.baymax');
}

/**
 * Returns the default SQLite database path (~/.baymax/baymax.db).
 */
export function getDefaultDbPath(): string {
  return path.join(getDefaultBaymaxDir(), 'baymax.db');
}

/**
 * Returns the directory for execution transcripts: `transcripts/` beside the database file, which
 * is `$BAYMAX_HOME/transcripts` by default. A transcript stays with the execution records that
 * name it. An in-memory database has no directory, so nothing is written for it.
 */
export function getTranscriptsDir(dbPath: string): string | null {
  if (dbPath === ':memory:') return null;
  return path.join(path.dirname(dbPath), 'transcripts');
}

/**
 * Resolves a database path, expanding '~' and handling ':memory:'.
 */
export function resolveDbPath(customPath?: string): string {
  if (!customPath) {
    return getDefaultDbPath();
  }

  const trimmed = customPath.trim();
  if (trimmed === ':memory:') {
    return ':memory:';
  }

  if (trimmed.startsWith('~/') || trimmed === '~') {
    return path.join(os.homedir(), trimmed.slice(1));
  }

  return path.resolve(trimmed);
}
