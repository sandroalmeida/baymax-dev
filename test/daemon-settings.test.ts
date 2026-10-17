import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabaseManager,
  createMigrationRunner,
  migration028,
  SettingsStore,
  type DatabaseManager,
} from '../src/db/index.js';

describe('the limit on running projects (M10.3·3)', () => {
  let manager: DatabaseManager;

  beforeEach(() => {
    manager = createDatabaseManager({ dbPath: ':memory:' });
    createMigrationRunner(manager.getDatabase()).runPendingMigrations();
  });

  afterEach(() => manager.close());

  it('is 1 until it is set, and keeps what is set', () => {
    const settings = new SettingsStore(manager.getDatabase());
    expect(settings.maxRunningProjects).toBe(1);
    settings.setMaxRunningProjects(3);
    expect(settings.maxRunningProjects).toBe(3);
    settings.setMaxRunningProjects(2);
    expect(new SettingsStore(manager.getDatabase()).maxRunningProjects).toBe(2);
  });

  it('refuses a limit that is not a whole number of at least 1, and keeps the old one', () => {
    const settings = new SettingsStore(manager.getDatabase());
    settings.setMaxRunningProjects(2);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => settings.setMaxRunningProjects(bad)).toThrow(
        'The limit on running projects must be a whole number of at least 1',
      );
    }
    expect(settings.maxRunningProjects).toBe(2);
  });

  it('reads a stored value that is not a usable limit as 1', () => {
    manager
      .getDatabase()
      .prepare(
        "INSERT INTO daemon_settings (key, value, updated_at) VALUES ('maxRunningProjects', 'x', '')",
      )
      .run();
    expect(new SettingsStore(manager.getDatabase()).maxRunningProjects).toBe(1);
  });

  it('migration 028 creates daemon_settings and its down drops it', () => {
    const db = manager.getDatabase();
    const table = () =>
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'daemon_settings'")
        .get();
    expect(table()).toBeDefined();
    migration028.down(db);
    expect(table()).toBeUndefined();
    migration028.up(db);
    expect(table()).toBeDefined();
    expect(new SettingsStore(db).maxRunningProjects).toBe(1);
  });
});
