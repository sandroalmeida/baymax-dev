import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  DEFAULT_PIPELINE_SEEDS,
  MigrationRunner,
  PipelineStore,
  seedDefaultPipelines,
} from '../src/db/index.js';

describe('Default Pipeline Preset Seeding & Cloning (M3.1·2)', () => {
  let dbManager: DatabaseManager;
  let store: PipelineStore;

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    const runner = new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS);
    runner.runPendingMigrations();
    store = new PipelineStore(dbManager.getDatabase());
  });

  afterEach(() => {
    dbManager.close();
  });

  describe('Database Seeding', () => {
    it('seeds default presets into an empty pipelines table', () => {
      expect(store.listPipelines()).toHaveLength(0);

      const seeded = seedDefaultPipelines(store);
      expect(seeded).toHaveLength(3);

      const all = store.listPipelines();
      expect(all).toHaveLength(3);

      const names = all.map((p) => p.name);
      expect(names).toContain('Triple-Check');
      expect(names).toContain('High Throughput');
      expect(names).toContain('Economy Local');
    });

    it('seeds "Triple-Check" as the default built-in pipeline', () => {
      seedDefaultPipelines(store);

      const defaultPreset = store.getDefaultPipeline();
      expect(defaultPreset).not.toBeNull();
      expect(defaultPreset?.name).toBe('Triple-Check');
      expect(defaultPreset?.isDefault).toBe(true);
      expect(defaultPreset?.isBuiltin).toBe(true);

      // Verify stage routing
      expect(defaultPreset?.refine.harness).toBe('claude');
      expect(defaultPreset?.refine.model).toBe('claude-3-opus-latest');
      expect(defaultPreset?.refine.effort).toBe('high');

      expect(defaultPreset?.implement.harness).toBe('codex');
      expect(defaultPreset?.implement.model).toBe('gpt-5-codex');
      expect(defaultPreset?.implement.effort).toBe('high');

      expect(defaultPreset?.review.harness).toBe('codex');
      expect(defaultPreset?.review.model).toBe('gpt-5-codex');
      expect(defaultPreset?.review.effort).toBe('high');

      expect(defaultPreset?.rework.harness).toBe('claude');
      expect(defaultPreset?.rework.model).toBe('claude-3-7-sonnet-latest');
      expect(defaultPreset?.rework.effort).toBe('high');
    });

    it('seeds "High Throughput" with balanced models', () => {
      seedDefaultPipelines(store);

      const highThroughput = store.getPipelineByName('High Throughput');
      expect(highThroughput).not.toBeNull();
      expect(highThroughput?.isDefault).toBe(false);
      expect(highThroughput?.isBuiltin).toBe(true);
      expect(highThroughput?.refine.model).toBe('claude-3-7-sonnet-latest');
      expect(highThroughput?.implement.model).toBe('gpt-5-codex');
      expect(highThroughput?.review.model).toBe('claude-3-7-sonnet-latest');
      expect(highThroughput?.rework.model).toBe('gpt-5-codex');
    });

    it('seeds "Economy Local" with explicit home-lab endpoints', () => {
      seedDefaultPipelines(store);

      const economy = store.getPipelineByName('Economy Local');
      expect(economy).not.toBeNull();
      expect(economy?.isDefault).toBe(false);
      expect(economy?.isBuiltin).toBe(true);

      // Verify OpenCode harness and local model endpoints
      expect(economy?.refine.harness).toBe('opencode');
      expect(economy?.refine.model).toBe('gemma-4-26b');
      expect(economy?.refine.parameters?.endpoint).toBe('http://llm-server:8080');

      expect(economy?.implement.harness).toBe('opencode');
      expect(economy?.implement.model).toBe('qwen-3.8-27b');
      expect(economy?.implement.parameters?.endpoint).toBe('http://tesla-server:8080');

      expect(economy?.review.harness).toBe('opencode');
      expect(economy?.review.model).toBe('qwen-3.8-27b');
      expect(economy?.review.parameters?.endpoint).toBe('http://tesla-server:8080');

      expect(economy?.rework.harness).toBe('opencode');
      expect(economy?.rework.model).toBe('qwen-3.8-27b');
      expect(economy?.rework.parameters?.endpoint).toBe('http://tesla-server:8080');
    });

    it('is idempotent when re-running on an already seeded database', () => {
      seedDefaultPipelines(store);
      expect(store.listPipelines()).toHaveLength(3);

      // Second run
      const secondRun = seedDefaultPipelines(store);
      expect(secondRun).toHaveLength(3);
      expect(store.listPipelines()).toHaveLength(3);
    });

    it('accepts raw SqliteDatabase instance in seedDefaultPipelines', () => {
      const seeded = seedDefaultPipelines(dbManager.getDatabase());
      expect(seeded).toHaveLength(DEFAULT_PIPELINE_SEEDS.length);
    });
  });

  describe('Built-in Preset Deletion Guard', () => {
    it('blocks deletion of all seeded built-in presets', () => {
      seedDefaultPipelines(store);

      const presets = store.listPipelines();
      for (const preset of presets) {
        expect(() => store.deletePipeline(preset.id)).toThrowError(
          /Cannot delete built-in pipeline preset/,
        );
      }

      // Verify all still exist
      expect(store.listPipelines()).toHaveLength(3);
    });
  });

  describe('Pipeline Preset Cloning', () => {
    it('clones a built-in preset into an editable user preset', () => {
      seedDefaultPipelines(store);
      const tripleCheck = store.getPipelineByName('Triple-Check')!;

      const cloned = store.clonePipeline(tripleCheck.id);

      expect(cloned.id).not.toBe(tripleCheck.id);
      expect(cloned.name).toBe('Triple-Check (Copy)');
      expect(cloned.isBuiltin).toBe(false);
      expect(cloned.isDefault).toBe(false);

      // Verify stages match original
      expect(cloned.refine).toEqual(tripleCheck.refine);
      expect(cloned.implement).toEqual(tripleCheck.implement);
      expect(cloned.review).toEqual(tripleCheck.review);
      expect(cloned.rework).toEqual(tripleCheck.rework);

      // Cloned preset CAN be deleted
      expect(store.deletePipeline(cloned.id)).toBe(true);
      expect(store.getPipeline(cloned.id)).toBeNull();
      // Builtin original remains
      expect(store.getPipeline(tripleCheck.id)).not.toBeNull();
    });

    it('auto-increments copy count when cloning multiple times', () => {
      seedDefaultPipelines(store);
      const tripleCheck = store.getPipelineByName('Triple-Check')!;

      const clone1 = store.clonePipeline(tripleCheck.id);
      expect(clone1.name).toBe('Triple-Check (Copy)');

      const clone2 = store.clonePipeline(tripleCheck.id);
      expect(clone2.name).toBe('Triple-Check (Copy 2)');

      const clone3 = store.clonePipeline(tripleCheck.id);
      expect(clone3.name).toBe('Triple-Check (Copy 3)');
    });

    it('supports custom name when cloning', () => {
      seedDefaultPipelines(store);
      const economy = store.getPipelineByName('Economy Local')!;

      const customClone = store.clonePipeline(economy.id, 'My Custom Local Cluster');
      expect(customClone.name).toBe('My Custom Local Cluster');
      expect(customClone.isBuiltin).toBe(false);
      expect(customClone.refine.parameters?.endpoint).toBe('http://llm-server:8080');
    });

    it('throws when cloning a non-existent pipeline', () => {
      expect(() => store.clonePipeline('missing-id')).toThrowError(
        /Cannot clone pipeline: preset not found with id "missing-id"/,
      );
    });
  });
});
