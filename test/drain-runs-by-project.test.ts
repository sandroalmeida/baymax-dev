import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabaseManager,
  createMigrationRunner,
  type DatabaseManager,
} from '../src/db/index.js';
import { DrainRunStore, type DrainRunRecord } from '../src/db/drainRuns.js';
import { migration027 } from '../src/db/migrations/index.js';

type RunInput = Omit<DrainRunRecord, 'updatedAt'>;

const run = (id: string, projectId: string, state: RunInput['state']): RunInput => ({
  id,
  projectId,
  repositoryPath: `/repo/${projectId}`,
  state,
  taskId: null,
  phase: null,
  completedTasks: 0,
  message: null,
  halt: null,
  skipped: [],
  resolutions: [],
});

describe("each project's run on record (M10.3·1)", () => {
  let manager: DatabaseManager;
  let store: DrainRunStore;

  beforeEach(() => {
    manager = createDatabaseManager({ dbPath: ':memory:' });
    const db = manager.getDatabase();
    createMigrationRunner(db).runPendingMigrations();
    const project = db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)');
    project.run('pa', 'Project A', '/repo/pa');
    project.run('pb', 'Project B', '/repo/pb');
    project.run('pc', 'Project C', '/repo/pc');
    store = new DrainRunStore(db);
  });

  afterEach(() => manager.close());

  it("returns a project's latest run, ignoring a newer run of another project", () => {
    store.save(run('a-old', 'pa', 'completed'));
    store.save(run('a-new', 'pa', 'halted'));
    store.save(run('b-newest', 'pb', 'running'));

    expect(store.latestForProject('pa')?.id).toBe('a-new');
    expect(store.latestForProject('pb')?.id).toBe('b-newest');
    expect(store.latestForProject('pc')).toBeNull();
    // The daemon's single coordinator still restores from the newest run of any project.
    expect(store.latest()?.id).toBe('b-newest');
  });

  it("follows a run's own updates: the run saved last is the project's latest", async () => {
    // Saves in one millisecond tie on updated_at and fall back to insertion order, as latest()
    // does; a real run saves far apart.
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    store.save(run('a-1', 'pa', 'halted'));
    await later();
    store.save(run('a-2', 'pa', 'completed'));
    await later();
    store.save({ ...run('a-1', 'pa', 'running') });

    expect(store.latestForProject('pa')).toMatchObject({ id: 'a-1', state: 'running' });
  });

  it('lists every unfinished run across projects, newest first, and no finished one', () => {
    store.save(run('a-done', 'pa', 'completed'));
    store.save(run('a-halted', 'pa', 'halted'));
    store.save(run('b-aborted', 'pb', 'aborted'));
    store.save(run('b-paused', 'pb', 'paused'));
    store.save(run('c-running', 'pc', 'running'));

    expect(store.unfinished().map((record) => [record.id, record.projectId, record.state])).toEqual(
      [
        ['c-running', 'pc', 'running'],
        ['b-paused', 'pb', 'paused'],
        ['a-halted', 'pa', 'halted'],
      ],
    );
  });

  it('lists nothing when every run is over', () => {
    store.save(run('a-done', 'pa', 'completed'));
    store.save(run('b-aborted', 'pb', 'aborted'));
    expect(store.unfinished()).toEqual([]);
  });

  it('migration 027 adds the per-project index and its down removes it', () => {
    const db = manager.getDatabase();
    const index = () =>
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_drain_runs_project_updated'",
        )
        .get() as { sql: string } | undefined;
    expect(index()?.sql).toBe(
      'CREATE INDEX idx_drain_runs_project_updated ON drain_runs(project_id, updated_at)',
    );
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM drain_runs WHERE project_id = 'pa' ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      )
      .all() as Array<{ detail: string }>;
    expect(plan.map((step) => step.detail).join(' ')).toContain('idx_drain_runs_project_updated');

    migration027.down(db);
    expect(index()).toBeUndefined();
    // The queries still answer without it.
    store.save(run('a-1', 'pa', 'halted'));
    expect(store.latestForProject('pa')?.id).toBe('a-1');

    migration027.up(db);
    expect(index()).toBeDefined();
  });
});
