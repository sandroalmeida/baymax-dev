import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  migration007,
  MigrationRunner,
  PipelineStore,
  QueueStore,
  seedDefaultPipelines,
} from '../src/db/index.js';

describe('Migration 007: pipeline archive, review rounds and seed keys (M7.1·1)', () => {
  let dbManager: DatabaseManager;

  const insertPipeline = (id: string, name: string, isBuiltin: boolean) =>
    dbManager
      .getDatabase()
      .prepare(
        `INSERT INTO pipelines (
          id, name, refine_harness, refine_model, implement_harness, implement_model,
          review_harness, review_model, rework_harness, rework_model, is_default, is_builtin
        ) VALUES (?, ?, 'claude', 'm', 'codex', 'm', 'codex', 'm', 'claude', 'm', ?, ?)`,
      )
      .run(id, name, id === 'p-triple' ? 1 : 0, isBuiltin ? 1 : 0);

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    const upTo006 = DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 6);
    new MigrationRunner(dbManager.getDatabase(), upTo006).runPendingMigrations();

    insertPipeline('p-triple', 'Triple-Check', true);
    insertPipeline('p-high', 'High Throughput', true);
    insertPipeline('p-econ', 'Economy Local', true);
    insertPipeline('p-user', 'Triple-Check Custom', false);
    const db = dbManager.getDatabase();
    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('proj', 'd', '/d');
    db.prepare(
      `INSERT INTO queue_items (
        id, project_id, task_file, task_id, title, milestone_id, milestone_title,
        priority_order, pipeline_id
      ) VALUES ('q1', 'proj', 'docs/tasks/a.html', '#1', 'A', 'M1', 'M1', 1, 'p-user')`,
    ).run();

    new MigrationRunner(db, DEFAULT_MIGRATIONS).runPendingMigrations();
  });

  afterEach(() => {
    dbManager.close();
  });

  it('keeps every pipeline active with a review limit of 3', () => {
    const store = new PipelineStore(dbManager.getDatabase());
    const all = store.listPipelines({ includeArchived: true });

    expect(all).toHaveLength(4);
    for (const pipeline of all) {
      expect(pipeline.maxReviewRounds).toBe(3);
      expect(pipeline.archivedAt).toBeUndefined();
    }
    expect(store.getDefaultPipeline()?.id).toBe('p-triple');
  });

  it('backfills seed keys for built-ins only', () => {
    const store = new PipelineStore(dbManager.getDatabase());

    expect(store.getPipeline('p-triple')?.seedKey).toBe('triple-check');
    expect(store.getPipeline('p-high')?.seedKey).toBe('high-throughput');
    expect(store.getPipeline('p-econ')?.seedKey).toBe('economy-local');
    expect(store.getPipeline('p-user')?.seedKey).toBeUndefined();
  });

  it('leaves existing queue items resolving to their pipeline', () => {
    const [item] = new QueueStore(dbManager.getDatabase()).list('proj');
    expect(item?.assignedPipeline).toBe('p-user');
    expect(new PipelineStore(dbManager.getDatabase()).getPipeline('p-user')).not.toBeNull();
  });

  it('rolls back to the 006 pipelines shape', () => {
    const db = dbManager.getDatabase();
    migration007.down(db);

    const columns = (db.prepare("PRAGMA table_info('pipelines')").all() as { name: string }[]).map(
      (column) => column.name,
    );
    expect(columns).not.toContain('archived_at');
    expect(columns).not.toContain('max_review_rounds');
    expect(columns).not.toContain('seed_key');
    expect((db.prepare('SELECT COUNT(*) AS n FROM pipelines').get() as { n: number }).n).toBe(4);
  });

  describe('a seed name held by a pipeline without the seed key', () => {
    it('seeds without throwing and without adding a row', () => {
      const db = dbManager.getDatabase();
      // Undo the migrated keys and recreate the pre-007 state: Triple-Check renamed, and a user
      // preset holding its original name.
      db.prepare("UPDATE pipelines SET seed_key = NULL WHERE id = 'p-triple'").run();
      db.prepare("UPDATE pipelines SET name = 'Triple-Check (mine)' WHERE id = 'p-triple'").run();
      db.prepare("UPDATE pipelines SET name = 'Triple-Check' WHERE id = 'p-user'").run();
      const before = (db.prepare('SELECT COUNT(*) AS n FROM pipelines').get() as { n: number }).n;

      expect(() => seedDefaultPipelines(db)).not.toThrow();
      expect(() => seedDefaultPipelines(db)).not.toThrow();

      expect((db.prepare('SELECT COUNT(*) AS n FROM pipelines').get() as { n: number }).n).toBe(
        before,
      );
      expect(new PipelineStore(db).getPipelineByName('Triple-Check')?.id).toBe('p-user');
    });
  });
});
