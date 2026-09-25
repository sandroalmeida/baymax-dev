import type { Database as SqliteDatabase } from 'better-sqlite3';
import { PipelineStore } from '../pipelines.js';
import type { CreatePipelineInput, PipelineRecord } from '../types.js';

export const DEFAULT_PIPELINE_SEEDS: CreatePipelineInput[] = [
  {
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
    const existing = store.getPipelineByName(seed.name);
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
