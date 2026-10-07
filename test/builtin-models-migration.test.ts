import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabaseManager,
  DEFAULT_MIGRATIONS,
  migration010,
  MigrationRunner,
  RateCardStore,
  seedDefaultRateCards,
  type DatabaseManager,
} from '../src/db/index.js';

type Row = Record<string, unknown>;

const ORIGINAL_TRIPLE = {
  description:
    'Claude Code + Opus planning, Codex + GPT-5 implementation, and Codex adversarial review',
  stages: [
    ['claude', 'claude-3-opus-latest', 'high'],
    ['codex', 'gpt-5-codex', 'high'],
    ['codex', 'gpt-5-codex', 'high'],
    ['claude', 'claude-3-7-sonnet-latest', 'high'],
  ],
};
const ORIGINAL_HIGH = {
  description: 'Fast turnaround pipeline with Sonnet and GPT-5 across stages',
  stages: [
    ['claude', 'claude-3-7-sonnet-latest', 'medium'],
    ['codex', 'gpt-5-codex', 'medium'],
    ['claude', 'claude-3-7-sonnet-latest', 'medium'],
    ['codex', 'gpt-5-codex', 'medium'],
  ],
};

describe('migration 010: built-ins move to current models (M7.2·3)', () => {
  let dbManager: DatabaseManager;

  const insert = (
    id: string,
    name: string,
    seedKey: string | null,
    pipeline: { description: string; stages: string[][] },
  ) =>
    dbManager
      .getDatabase()
      .prepare(
        `INSERT INTO pipelines (
          id, name, description, seed_key, is_builtin,
          refine_harness, refine_model, refine_effort,
          implement_harness, implement_model, implement_effort,
          review_harness, review_model, review_effort,
          rework_harness, rework_model, rework_effort
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, pipeline.description, seedKey, seedKey ? 1 : 0, ...pipeline.stages.flat());
  const row = (id: string) =>
    dbManager.getDatabase().prepare('SELECT * FROM pipelines WHERE id = ?').get(id) as Row;
  const stages = (id: string) => {
    const r = row(id);
    return ['refine', 'implement', 'review', 'rework'].map((stage) => [
      r[`${stage}_harness`],
      r[`${stage}_model`],
      r[`${stage}_effort`],
    ]);
  };

  beforeEach(() => {
    dbManager = createDatabaseManager({ dbPath: ':memory:' });
    const upTo009 = DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 9);
    new MigrationRunner(dbManager.getDatabase(), upTo009).runPendingMigrations();
  });

  afterEach(() => {
    dbManager.close();
  });

  it('moves an unedited built-in to the current models and description', () => {
    insert('triple', 'Triple-Check', 'triple-check', ORIGINAL_TRIPLE);
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();

    expect(stages('triple')).toEqual([
      ['claude', 'claude-opus-5-5', 'high'],
      ['codex', 'gpt-6.1-sol', 'high'],
      ['codex', 'gpt-6.1-sol', 'high'],
      ['claude', 'claude-opus-5-5', 'high'],
    ]);
    expect(row('triple').description).toBe(
      'Claude Code + Opus 5.5 planning and rework, Codex + GPT-6.1 Sol implementation and adversarial review',
    );
  });

  it('leaves an edited built-in and a user pipeline exactly as they were', () => {
    const editedHigh = {
      ...ORIGINAL_HIGH,
      stages: ORIGINAL_HIGH.stages.map((stage, index) =>
        index === 2 ? [stage[0]!, stage[1]!, 'low'] : stage,
      ),
    };
    insert('high', 'High Throughput', 'high-throughput', editedHigh);
    insert('mine', 'Mine', null, ORIGINAL_TRIPLE);
    const before = { high: row('high'), mine: row('mine') };

    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();

    // Later migrations add columns; every value the rows held is still what it was.
    expect(row('high')).toMatchObject(before.high);
    expect(row('mine')).toMatchObject(before.mine);
  });

  it('keeps an edited description while moving unedited stages', () => {
    insert('high', 'High Throughput', 'high-throughput', {
      ...ORIGINAL_HIGH,
      description: 'My own words',
    });
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    expect(stages('high')[0]).toEqual(['claude', 'claude-sonnet-5-5', 'medium']);
    expect(row('high').description).toBe('My own words');
  });

  it('down returns migrated built-ins to the original models', () => {
    insert('triple', 'Triple-Check', 'triple-check', ORIGINAL_TRIPLE);
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    migration010.down(dbManager.getDatabase());
    expect(stages('triple')).toEqual(ORIGINAL_TRIPLE.stages);
    expect(row('triple').description).toBe(ORIGINAL_TRIPLE.description);
  });

  it('seeds no rate card for the new models', () => {
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    seedDefaultRateCards(dbManager.getDatabase());
    const cards = new RateCardStore(dbManager.getDatabase());
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol']) {
      expect(cards.getRateCard(model), model).toBeNull();
    }
  });
});
