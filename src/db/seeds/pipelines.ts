import type { Database as SqliteDatabase } from 'better-sqlite3';
import { PipelineStore } from '../pipelines.js';
import type { CreatePipelineInput, PipelineRecord } from '../types.js';

export const DEFAULT_PIPELINE_SEEDS: CreatePipelineInput[] = [
  {
    seedKey: 'triple-check',
    name: 'Triple-Check',
    description:
      'Claude Code + Opus 5.5 planning and rework, Codex + GPT-6.1 Sol implementation and adversarial review',
    refine: {
      skill: 'refine-report',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
    },
    implement: {
      skill: 'implement-report',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'high',
    },
    review: {
      skill: 'review-report',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'high',
    },
    rework: {
      skill: 'address-report-review',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
    },
    isDefault: true,
    isBuiltin: true,
  },
  {
    seedKey: 'high-throughput',
    name: 'High Throughput',
    description: 'Fast turnaround pipeline with Sonnet 5.5 and GPT-6.1 Sol across stages',
    refine: {
      skill: 'refine-report',
      harness: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
    },
    implement: {
      skill: 'implement-report',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'medium',
    },
    review: {
      skill: 'review-report',
      harness: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
    },
    rework: {
      skill: 'address-report-review',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'medium',
    },
    isDefault: false,
    isBuiltin: true,
  },
  {
    seedKey: 'economy-local',
    name: 'Economy Local',
    description:
      'Home-lab self-hosted inference on local GPUs with Gemma 4 and Qwen 3.8 via OpenCode',
    refine: {
      skill: 'refine-report',
      harness: 'opencode',
      model: 'gemma-4-26b',
      effort: 'low',
      parameters: { endpoint: 'http://llm-server:8080' },
    },
    implement: {
      skill: 'implement-report',
      harness: 'opencode',
      model: 'qwen-3.8-27b',
      effort: 'medium',
      parameters: { endpoint: 'http://tesla-server:8080' },
    },
    review: {
      skill: 'review-report',
      harness: 'opencode',
      model: 'qwen-3.8-27b',
      effort: 'high',
      parameters: { endpoint: 'http://tesla-server:8080' },
    },
    rework: {
      skill: 'address-report-review',
      harness: 'opencode',
      model: 'qwen-3.8-27b',
      effort: 'medium',
      parameters: { endpoint: 'http://tesla-server:8080' },
    },
    isDefault: false,
    isBuiltin: true,
  },
];

export function seedDefaultPipelines(storeOrDb: PipelineStore | SqliteDatabase): PipelineRecord[] {
  const store = storeOrDb instanceof PipelineStore ? storeOrDb : new PipelineStore(storeOrDb);
  const results: PipelineRecord[] = [];

  for (const seed of DEFAULT_PIPELINE_SEEDS) {
    // Match on the stable seed key: a built-in the user renamed or archived must not come back.
    // With no keyed row, a pipeline already holding the seed's name (e.g. a user preset that took
    // the name of a built-in renamed before migration 007) wins: seeding skips, as the name match
    // did, because a throw here would stop the daemon from starting.
    const existing =
      (seed.seedKey ? store.getPipelineBySeedKey(seed.seedKey) : null) ??
      store.getPipelineByName(seed.name);
    if (existing) {
      results.push(existing);
    } else {
      results.push(
        store.createPipeline({
          ...seed,
          isDefault: seed.isDefault && store.getDefaultPipeline() === null,
        }),
      );
    }
  }

  return results;
}
