import type { Database as SqliteDatabase } from 'better-sqlite3';

const STAGES = ['refine', 'implement', 'review', 'rework'] as const;
type Stage = (typeof STAGES)[number];
type StageValues = Record<Stage, readonly [harness: string, model: string, effort: string]>;

/**
 * Built-ins as seeded before this migration, and their current replacements. Hard-coded so the
 * migration keeps its meaning however the seeds change later.
 */
const BUILTINS: ReadonlyArray<{
  seedKey: string;
  original: { description: string; stages: StageValues };
  current: { description: string; stages: StageValues };
}> = [
  {
    seedKey: 'triple-check',
    original: {
      description:
        'Claude Code + Opus planning, Codex + GPT-5 implementation, and Codex adversarial review',
      stages: {
        refine: ['claude', 'claude-3-opus-latest', 'high'],
        implement: ['codex', 'gpt-5-codex', 'high'],
        review: ['codex', 'gpt-5-codex', 'high'],
        rework: ['claude', 'claude-3-7-sonnet-latest', 'high'],
      },
    },
    current: {
      description:
        'Claude Code + Opus 5.5 planning and rework, Codex + GPT-6.1 Sol implementation and adversarial review',
      stages: {
        refine: ['claude', 'claude-opus-5-5', 'high'],
        implement: ['codex', 'gpt-6.1-sol', 'high'],
        review: ['codex', 'gpt-6.1-sol', 'high'],
        rework: ['claude', 'claude-opus-5-5', 'high'],
      },
    },
  },
  {
    seedKey: 'high-throughput',
    original: {
      description: 'Fast turnaround pipeline with Sonnet and GPT-5 across stages',
      stages: {
        refine: ['claude', 'claude-3-7-sonnet-latest', 'medium'],
        implement: ['codex', 'gpt-5-codex', 'medium'],
        review: ['claude', 'claude-3-7-sonnet-latest', 'medium'],
        rework: ['codex', 'gpt-5-codex', 'medium'],
      },
    },
    current: {
      description: 'Fast turnaround pipeline with Sonnet 5.5 and GPT-6.1 Sol across stages',
      stages: {
        refine: ['claude', 'claude-sonnet-5-5', 'medium'],
        implement: ['codex', 'gpt-6.1-sol', 'medium'],
        review: ['claude', 'claude-sonnet-5-5', 'medium'],
        rework: ['codex', 'gpt-6.1-sol', 'medium'],
      },
    },
  },
];

const stageColumns = STAGES.flatMap((stage) => [
  `${stage}_harness`,
  `${stage}_model`,
  `${stage}_effort`,
]);

/** Moves built-ins nobody edited from retired models to current ones; edited ones stay as they are. */
export const migration010 = {
  id: 10,
  name: '010_current_builtin_models',
  up(db: SqliteDatabase): void {
    for (const builtin of BUILTINS) {
      const row = db
        .prepare(`SELECT ${stageColumns.join(', ')} FROM pipelines WHERE seed_key = ?`)
        .get(builtin.seedKey) as Record<string, string | null> | undefined;
      if (!row) continue;
      const untouched = STAGES.every((stage) => {
        const [harness, model, effort] = builtin.original.stages[stage];
        return (
          row[`${stage}_harness`] === harness &&
          row[`${stage}_model`] === model &&
          row[`${stage}_effort`] === effort
        );
      });
      if (!untouched) continue;
      const values = STAGES.flatMap((stage) => [...builtin.current.stages[stage]]);
      db.prepare(
        `UPDATE pipelines SET ${stageColumns.map((column) => `${column} = ?`).join(', ')},
           description = CASE WHEN description = ? THEN ? ELSE description END,
           updated_at = CURRENT_TIMESTAMP
         WHERE seed_key = ?`,
      ).run(...values, builtin.original.description, builtin.current.description, builtin.seedKey);
    }
  },
  down(db: SqliteDatabase): void {
    for (const builtin of BUILTINS) {
      const row = db
        .prepare(`SELECT ${stageColumns.join(', ')} FROM pipelines WHERE seed_key = ?`)
        .get(builtin.seedKey) as Record<string, string | null> | undefined;
      if (!row) continue;
      const current = STAGES.every((stage) => {
        const [harness, model, effort] = builtin.current.stages[stage];
        return (
          row[`${stage}_harness`] === harness &&
          row[`${stage}_model`] === model &&
          row[`${stage}_effort`] === effort
        );
      });
      if (!current) continue;
      const values = STAGES.flatMap((stage) => [...builtin.original.stages[stage]]);
      db.prepare(
        `UPDATE pipelines SET ${stageColumns.map((column) => `${column} = ?`).join(', ')},
           description = CASE WHEN description = ? THEN ? ELSE description END
         WHERE seed_key = ?`,
      ).run(...values, builtin.current.description, builtin.original.description, builtin.seedKey);
    }
  },
};
