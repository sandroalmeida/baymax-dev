import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  migration002,
  MigrationRunner,
  PipelineStore,
  QueueStore,
  type CreatePipelineInput,
} from '../src/db/index.js';

describe('PipelineStore & SQLite Schema Migrations (M3.1·1)', () => {
  let dbManager: DatabaseManager;
  let store: PipelineStore;

  const samplePipelineInput: CreatePipelineInput = {
    name: 'Triple-Check Multi-Harness',
    description: 'Claude Opus planning with Codex implementation and review',
    refine: {
      harness: 'claude',
      model: 'claude-3-7-sonnet-20250219',
      effort: 'high',
      parameters: { temperature: 0.2 },
    },
    implement: {
      harness: 'claude',
      model: 'claude-3-7-sonnet-20250219',
      effort: 'high',
    },
    review: {
      harness: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      parameters: { adversarial_mode: true },
    },
    rework: {
      harness: 'claude',
      model: 'claude-3-7-sonnet-20250219',
      effort: 'high',
    },
    isDefault: true,
  };

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    const runner = new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS);
    runner.runPendingMigrations();
    store = new PipelineStore(dbManager.getDatabase());
  });

  afterEach(() => {
    dbManager.close();
  });

  describe('Migration 002 Lifecycle', () => {
    it('creates pipelines table with unique index and columns', () => {
      const db = dbManager.getDatabase();
      const tableInfo = db.prepare("PRAGMA table_info('pipelines')").all() as Array<{
        name: string;
        type: string;
      }>;
      const columnNames = tableInfo.map((col) => col.name);

      expect(columnNames).toContain('id');
      expect(columnNames).toContain('name');
      expect(columnNames).toContain('description');
      expect(columnNames).toContain('refine_harness');
      expect(columnNames).toContain('refine_model');
      expect(columnNames).toContain('implement_harness');
      expect(columnNames).toContain('review_harness');
      expect(columnNames).toContain('rework_harness');
      expect(columnNames).toContain('stage_overrides');
      expect(columnNames).toContain('is_default');
      expect(columnNames).toContain('is_builtin');
      expect(columnNames).toContain('created_at');
      expect(columnNames).toContain('updated_at');
    });

    it('rolls down cleanly via down migration', () => {
      const db = dbManager.getDatabase();
      migration002.down(db);

      const tableExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pipelines'")
        .get();
      expect(tableExists).toBeUndefined();

      // Can roll back up
      migration002.up(db);
      const reCreated = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pipelines'")
        .get();
      expect(reCreated).toBeDefined();
    });
  });

  describe('Pipeline Creation & Retrieval', () => {
    it('creates a pipeline preset and maps row to typed record', () => {
      const created = store.createPipeline(samplePipelineInput);

      expect(created.id).toBeTypeOf('string');
      expect(created.name).toBe('Triple-Check Multi-Harness');
      expect(created.description).toBe('Claude Opus planning with Codex implementation and review');
      expect(created.isDefault).toBe(true);
      expect(created.isBuiltin).toBe(false);
      expect(created.createdAt).toBeTypeOf('string');
      expect(created.updatedAt).toBeTypeOf('string');

      // Verify stages
      expect(created.refine).toEqual({
        harness: 'claude',
        model: 'claude-3-7-sonnet-20250219',
        effort: 'high',
        skill: 'refine-report',
        parameters: { temperature: 0.2 },
      });
      expect(created.implement).toEqual({
        harness: 'claude',
        model: 'claude-3-7-sonnet-20250219',
        effort: 'high',
        skill: 'implement-report',
      });
      expect(created.review).toEqual({
        harness: 'codex',
        model: 'gpt-5-codex',
        effort: 'high',
        skill: 'review-report',
        parameters: { adversarial_mode: true },
      });
      expect(created.rework).toEqual({
        harness: 'claude',
        model: 'claude-3-7-sonnet-20250219',
        effort: 'high',
        skill: 'address-report-review',
      });

      // Verify retrieval by ID
      const fetched = store.getPipeline(created.id);
      expect(fetched).toEqual(created);

      // Verify retrieval by name
      const byName = store.getPipelineByName('Triple-Check Multi-Harness');
      expect(byName).toEqual(created);
    });

    it('enforces non-empty name validation', () => {
      expect(() =>
        store.createPipeline({
          ...samplePipelineInput,
          name: '   ',
        }),
      ).toThrowError(/Pipeline name is required/);
    });

    it('enforces unique name constraint', () => {
      store.createPipeline(samplePipelineInput);

      expect(() => store.createPipeline(samplePipelineInput)).toThrowError(
        /Pipeline preset already exists with name: "Triple-Check Multi-Harness"/,
      );
    });

    it('validates stage configurations for harness and model', () => {
      expect(() =>
        store.createPipeline({
          ...samplePipelineInput,
          name: 'Invalid Pipeline',
          refine: { harness: '', model: 'some-model' },
        }),
      ).toThrowError(/requires a valid harness string/);

      expect(() =>
        store.createPipeline({
          ...samplePipelineInput,
          name: 'Invalid Pipeline',
          review: { harness: 'codex', model: '  ' },
        }),
      ).toThrowError(/requires a valid model string/);
    });

    it('returns null for non-existent pipeline query', () => {
      expect(store.getPipeline('non-existent-id')).toBeNull();
      expect(store.getPipelineByName('Unknown Name')).toBeNull();
    });
  });

  describe('Default Pipeline Management', () => {
    it('sets single default pipeline and clears previous default atomically', () => {
      const p1 = store.createPipeline({
        ...samplePipelineInput,
        name: 'Pipeline 1',
        isDefault: true,
      });
      expect(store.getDefaultPipeline()?.id).toBe(p1.id);

      const p2 = store.createPipeline({
        ...samplePipelineInput,
        name: 'Pipeline 2',
        isDefault: true,
      });

      // p2 becomes the new default, p1 is cleared
      expect(store.getDefaultPipeline()?.id).toBe(p2.id);
      expect(store.getPipeline(p1.id)?.isDefault).toBe(false);
      expect(store.getPipeline(p2.id)?.isDefault).toBe(true);

      // Explicitly set p1 back to default
      const updatedP1 = store.setDefaultPipeline(p1.id);
      expect(updatedP1.isDefault).toBe(true);
      expect(store.getDefaultPipeline()?.id).toBe(p1.id);
      expect(store.getPipeline(p2.id)?.isDefault).toBe(false);
    });

    it('throws when setting a non-existent pipeline as default', () => {
      expect(() => store.setDefaultPipeline('missing-id')).toThrowError(
        /preset not found with id "missing-id"/,
      );
    });
  });

  describe('Listing & Sorting', () => {
    it('lists pipelines sorted by default status first, then builtin, then name', () => {
      store.createPipeline({
        ...samplePipelineInput,
        name: 'Beta Custom',
        isDefault: false,
        isBuiltin: false,
      });
      store.createPipeline({
        ...samplePipelineInput,
        name: 'Alpha Builtin',
        isDefault: false,
        isBuiltin: true,
      });
      store.createPipeline({
        ...samplePipelineInput,
        name: 'Default Active',
        isDefault: true,
        isBuiltin: false,
      });

      const list = store.listPipelines();
      expect(list.length).toBe(3);
      expect(list[0].name).toBe('Default Active');
      expect(list[1].name).toBe('Alpha Builtin');
      expect(list[2].name).toBe('Beta Custom');
    });
  });

  describe('Pipeline Updates', () => {
    it('updates pipeline fields and partial stage configurations', () => {
      const original = store.createPipeline(samplePipelineInput);

      const updated = store.updatePipeline(original.id, {
        name: 'Triple-Check Renamed',
        description: 'New description',
        implement: {
          model: 'claude-3-opus-latest',
        },
        stageOverrides: {
          implement: { extra_flag: '--verbose' },
        },
      });

      expect(updated.name).toBe('Triple-Check Renamed');
      expect(updated.description).toBe('New description');
      expect(updated.implement.harness).toBe('claude'); // preserved from original
      expect(updated.implement.model).toBe('claude-3-opus-latest');
      expect(updated.implement.parameters).toEqual({ extra_flag: '--verbose' });

      // Unchanged stages remain intact
      expect(updated.review).toEqual(original.review);
    });

    it('rejects update with conflicting duplicate name', () => {
      store.createPipeline({
        ...samplePipelineInput,
        name: 'Existing Preset',
        isDefault: false,
      });
      const p2 = store.createPipeline({
        ...samplePipelineInput,
        name: 'Second Preset',
        isDefault: false,
      });

      expect(() =>
        store.updatePipeline(p2.id, {
          name: 'Existing Preset',
        }),
      ).toThrowError(/Pipeline with name "Existing Preset" already exists/);
    });

    it('throws when updating non-existent pipeline', () => {
      expect(() => store.updatePipeline('missing-id', { name: 'New Name' })).toThrowError(
        /preset not found with id "missing-id"/,
      );
    });
  });

  describe('Review Round Limit', () => {
    it('defaults maxReviewRounds to 3 and stores an explicit value', () => {
      const defaulted = store.createPipeline({ ...samplePipelineInput, name: 'Defaulted' });
      expect(defaulted.maxReviewRounds).toBe(3);

      const five = store.createPipeline({
        ...samplePipelineInput,
        name: 'Five Rounds',
        isDefault: false,
        maxReviewRounds: 5,
      });
      expect(five.maxReviewRounds).toBe(5);
      expect(store.updatePipeline(five.id, { maxReviewRounds: 1 }).maxReviewRounds).toBe(1);
      expect(store.updatePipeline(five.id, { name: 'Renamed' }).maxReviewRounds).toBe(1);
    });

    it.each([0, -1, 2.5, Number.NaN])('rejects maxReviewRounds %s', (value) => {
      expect(() =>
        store.createPipeline({ ...samplePipelineInput, name: 'Bad', maxReviewRounds: value }),
      ).toThrowError(/maxReviewRounds must be an integer of at least 1/);
      const created = store.createPipeline({ ...samplePipelineInput, name: `Good ${value}` });
      expect(() => store.updatePipeline(created.id, { maxReviewRounds: value })).toThrowError(
        /maxReviewRounds must be an integer of at least 1/,
      );
    });
  });

  describe('Pipeline Archive', () => {
    const createUserPipeline = (name: string) =>
      store.createPipeline({ ...samplePipelineInput, name, isDefault: false });

    it('keeps a seed key only on built-ins', () => {
      const user = store.createPipeline({
        ...samplePipelineInput,
        name: 'From Seed',
        isDefault: false,
        seedKey: 'triple-check',
      });
      expect(user.seedKey).toBeUndefined();
      const builtin = store.createPipeline({
        ...samplePipelineInput,
        name: 'Seeded',
        isDefault: false,
        isBuiltin: true,
        seedKey: 'seeded',
      });
      expect(builtin.seedKey).toBe('seeded');
    });

    it('has no hard delete', () => {
      expect((store as unknown as Record<string, unknown>).deletePipeline).toBeUndefined();
    });

    it('hides archived pipelines from the default list but still resolves them by id', () => {
      const archived = store.archivePipeline(createUserPipeline('Old').id);
      expect(archived.archivedAt).toBeDefined();

      expect(store.listPipelines().map((p) => p.id)).not.toContain(archived.id);
      expect(store.listPipelines({ includeArchived: true }).map((p) => p.id)).toContain(
        archived.id,
      );
      expect(store.getPipeline(archived.id)?.archivedAt).toBe(archived.archivedAt);
    });

    it('restores an archived pipeline', () => {
      const created = createUserPipeline('Restorable');
      store.archivePipeline(created.id);

      const restored = store.unarchivePipeline(created.id);

      expect(restored.archivedAt).toBeUndefined();
      expect(store.listPipelines().map((p) => p.id)).toContain(created.id);
    });

    it('refuses to archive the default pipeline', () => {
      const defaultPipeline = store.createPipeline(samplePipelineInput);
      expect(() => store.archivePipeline(defaultPipeline.id)).toThrowError(
        /Cannot archive the default pipeline/,
      );
      expect(store.getPipeline(defaultPipeline.id)?.archivedAt).toBeUndefined();
    });

    it('refuses to make an archived pipeline the default', () => {
      const created = createUserPipeline('Archived Candidate');
      store.archivePipeline(created.id);
      expect(() => store.setDefaultPipeline(created.id)).toThrowError(/archived pipeline/);
      expect(() => store.updatePipeline(created.id, { isDefault: true })).toThrowError(
        /archived pipeline/,
      );
    });

    it('rejects an archived pipeline when staging or reassigning queue items', () => {
      const db = dbManager.getDatabase();
      db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
        'proj-1',
        'demo',
        '/tmp/demo',
      );
      const active = createUserPipeline('Active');
      const archived = createUserPipeline('Retired');
      store.archivePipeline(archived.id);
      const queue = new QueueStore(db);
      const item = {
        href: 'docs/tasks/task-a.html',
        id: '#1',
        title: 'A',
        milestoneId: 'M1',
        milestoneTitle: 'M1',
        type: 'task',
      };

      expect(() => queue.stage('proj-1', [{ ...item, pipelineId: archived.id }])).toThrowError(
        /is archived/,
      );
      const [staged] = queue.stage('proj-1', [{ ...item, pipelineId: active.id }]);
      expect(() => queue.assignPipeline('proj-1', staged!.queueId, archived.id)).toThrowError(
        /is archived/,
      );
    });
  });
});
