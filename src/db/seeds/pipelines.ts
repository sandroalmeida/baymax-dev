import type { Database as SqliteDatabase } from 'better-sqlite3';
import { PipelineStore } from '../pipelines.js';
import type { CreatePipelineInput, PipelineRecord } from '../types.js';

export const DEFAULT_PIPELINE_SEEDS: CreatePipelineInput[] = [
  {
    seedKey: 'triple-check',
    name: 'Triple-Check',
    description:
      'Claude Code + Opus planning, Codex + GPT-5 implementation, and Codex adversarial review',
    refine: {
      harness: 'claude',
      model: 'claude-3-opus-latest',
      effort: 'high',
    },
    implement: {
      harness: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
    },
    review: {
      harness: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
    },
    rework: {
      harness: 'claude',
      model: 'claude-3-7-sonnet-latest',
      effort: 'high',
    },
    isDefault: true,
    isBuiltin: true,
  },
  {
    seedKey: 'high-throughput',
    name: 'High Throughput',
    description: 'Fast turnaround pipeline with Sonnet and GPT-5 across stages',
    refine: {
      harness: 'claude',
      model: 'claude-3-7-sonnet-latest',
      effort: 'medium',
    },
    implement: {
      harness: 'codex',
      model: 'gpt-5-codex',
      effort: 'medium',
    },
    review: {
      harness: 'claude',
      model: 'claude-3-7-sonnet-latest',
      effort: 'medium',
    },
    rework: {
      harness: 'codex',
      model: 'gpt-5-codex',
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
      harness: 'opencode',
      model: 'gemma-4-26b',
      effort: 'low',
      parameters: { endpoint: 'http://llm-server:8080' },
    },
    implement: {
      harness: 'opencode',
      model: 'qwen-3.8-27b',
      effort: 'medium',
      parameters: { endpoint: 'http://tesla-server:8080' },
    },
    review: {
      harness: 'opencode',
      model: 'qwen-3.8-27b',
      effort: 'high',
      parameters: { endpoint: 'http://tesla-server:8080' },
    },
    rework: {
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
