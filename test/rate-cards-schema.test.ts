import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database, { type Database as SqliteDatabase } from 'better-sqlite3';
import { MigrationRunner } from '../src/db/migrator.js';
import { migration001 } from '../src/db/migrations/001_initial_schema.js';
import { migration002 } from '../src/db/migrations/002_pipelines.js';
import { migration003 } from '../src/db/migrations/003_cost_ledger.js';
import { DEFAULT_MIGRATIONS } from '../src/db/migrations/index.js';
import { RateCardStore } from '../src/db/rateCards.js';
import { DEFAULT_RATE_CARD_SEEDS, seedDefaultRateCards } from '../src/db/seeds/rateCards.js';

describe('Model Rate Cards & Cost Ledger Schema (#M5.2·1)', () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => {
    db.close();
  });

  describe('Migration 003 Lifecycle', () => {
    it('applies migration 003 and creates rate_cards and cost_ledger tables (AC 1)', () => {
      const runner = new MigrationRunner(db, [migration001, migration002, migration003]);
      const result = runner.runPendingMigrations();

      expect(result.appliedCount).toBe(3);
      expect(result.appliedNames).toContain('003_cost_ledger');

      // Verify rate_cards table structure
      const rateCardColumns = db.prepare('PRAGMA table_info(rate_cards)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }>;

      const colNames = rateCardColumns.map((c) => c.name);
      expect(colNames).toContain('model');
      expect(colNames).toContain('provider');
      expect(colNames).toContain('display_name');
      expect(colNames).toContain('input_rate_per_million');
      expect(colNames).toContain('output_rate_per_million');
      expect(colNames).toContain('cache_read_rate_per_million');
      expect(colNames).toContain('cache_write_rate_per_million');
      expect(colNames).toContain('is_homelab');
      expect(colNames).toContain('created_at');
      expect(colNames).toContain('updated_at');

      const modelCol = rateCardColumns.find((c) => c.name === 'model');
      expect(modelCol?.pk).toBe(1);

      // Verify cost_ledger table structure
      const costLedgerColumns = db.prepare('PRAGMA table_info(cost_ledger)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }>;

      const ledgerColNames = costLedgerColumns.map((c) => c.name);
      expect(ledgerColNames).toContain('id');
      expect(ledgerColNames).toContain('task_file');
      expect(ledgerColNames).toContain('milestone');
      expect(ledgerColNames).toContain('project_id');
      expect(ledgerColNames).toContain('phase');
      expect(ledgerColNames).toContain('harness');
      expect(ledgerColNames).toContain('model');
      expect(ledgerColNames).toContain('input_tokens');
      expect(ledgerColNames).toContain('output_tokens');
      expect(ledgerColNames).toContain('cache_tokens');
      expect(ledgerColNames).toContain('api_cost_usd');
      expect(ledgerColNames).toContain('sub_split_usd');
      expect(ledgerColNames).toContain('total_cost_usd');
      expect(ledgerColNames).toContain('recorded_at');

      const idCol = costLedgerColumns.find((c) => c.name === 'id');
      expect(idCol?.pk).toBe(1);
    });

    it('reverses migration 003 cleanly without affecting earlier tables (AC 5)', () => {
      const runner = new MigrationRunner(db, [migration001, migration002, migration003]);
      runner.runPendingMigrations();

      // Rollback migration 003
      migration003.down(db);

      const tablesAfterRollback = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('rate_cards', 'cost_ledger', 'projects', 'pipelines')",
          )
          .all() as Array<{ name: string }>
      ).map((t) => t.name);

      expect(tablesAfterRollback).not.toContain('rate_cards');
      expect(tablesAfterRollback).not.toContain('cost_ledger');
      expect(tablesAfterRollback).toContain('projects');
      expect(tablesAfterRollback).toContain('pipelines');
    });

    it('includes migration003 in DEFAULT_MIGRATIONS export', () => {
      expect(DEFAULT_MIGRATIONS.some((m) => m.name === '003_cost_ledger')).toBe(true);
      expect(DEFAULT_MIGRATIONS.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('RateCardStore Repository Operations', () => {
    let store: RateCardStore;

    beforeEach(() => {
      const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
      runner.runPendingMigrations();
      store = new RateCardStore(db);
    });

    it('inserts and retrieves rate cards via getRateCard (AC 2)', () => {
      const created = store.upsertRateCard({
        model: 'claude-3-7-sonnet-latest',
        provider: 'anthropic',
        displayName: 'Claude 3.7 Sonnet',
        inputRatePerMillion: 3.0,
        outputRatePerMillion: 15.0,
        cacheReadRatePerMillion: 0.3,
        cacheWriteRatePerMillion: 3.75,
        isHomelab: false,
      });

      expect(created.model).toBe('claude-3-7-sonnet-latest');
      expect(created.provider).toBe('anthropic');
      expect(created.displayName).toBe('Claude 3.7 Sonnet');
      expect(created.inputRatePerMillion).toBe(3.0);
      expect(created.outputRatePerMillion).toBe(15.0);
      expect(created.cacheReadRatePerMillion).toBe(0.3);
      expect(created.cacheWriteRatePerMillion).toBe(3.75);
      expect(created.isHomelab).toBe(false);

      const retrieved = store.getRateCard('claude-3-7-sonnet-latest');
      expect(retrieved).not.toBeNull();
      expect(retrieved?.model).toBe('claude-3-7-sonnet-latest');
      expect(retrieved?.inputRatePerMillion).toBe(3.0);
    });

    it('supports case-insensitive fallback in getRateCard', () => {
      store.upsertRateCard({
        model: 'gpt-5-codex',
        provider: 'openai',
        displayName: 'GPT-5 Codex',
        inputRatePerMillion: 2.5,
        outputRatePerMillion: 10.0,
      });

      const retrievedLower = store.getRateCard('gpt-5-codex');
      expect(retrievedLower).not.toBeNull();
      expect(retrievedLower?.displayName).toBe('GPT-5 Codex');

      const retrievedUpper = store.getRateCard('GPT-5-CODEX');
      expect(retrievedUpper).not.toBeNull();
      expect(retrievedUpper?.model).toBe('gpt-5-codex');

      const retrievedMixed = store.getRateCard('Gpt-5-Codex');
      expect(retrievedMixed).not.toBeNull();
      expect(retrievedMixed?.model).toBe('gpt-5-codex');
    });

    it('returns null for non-existent or empty model queries', () => {
      expect(store.getRateCard('non-existent-model')).toBeNull();
      expect(store.getRateCard('')).toBeNull();
    });

    it('updates existing rate card on conflict', () => {
      store.upsertRateCard({
        model: 'deepseek-chat',
        provider: 'deepseek',
        displayName: 'DeepSeek V3',
        inputRatePerMillion: 0.14,
        outputRatePerMillion: 0.28,
      });

      expect(store.getRateCard('deepseek-chat')?.outputRatePerMillion).toBe(0.28);

      // Price update
      store.upsertRateCard({
        model: 'deepseek-chat',
        provider: 'deepseek',
        displayName: 'DeepSeek V3 (Updated)',
        inputRatePerMillion: 0.12,
        outputRatePerMillion: 0.24,
      });

      const updated = store.getRateCard('deepseek-chat');
      expect(updated?.displayName).toBe('DeepSeek V3 (Updated)');
      expect(updated?.inputRatePerMillion).toBe(0.12);
      expect(updated?.outputRatePerMillion).toBe(0.24);
      expect(store.count()).toBe(1);
    });

    it('lists all rate cards and filters homelab rate cards', () => {
      store.upsertRateCard({
        model: 'claude-3-7-sonnet-latest',
        provider: 'anthropic',
        displayName: 'Claude 3.7 Sonnet',
        inputRatePerMillion: 3.0,
        outputRatePerMillion: 15.0,
        isHomelab: false,
      });
      store.upsertRateCard({
        model: 'gemma-4-26b',
        provider: 'homelab',
        displayName: 'Gemma 4 26B (Tailscale)',
        inputRatePerMillion: 0.0,
        outputRatePerMillion: 0.0,
        isHomelab: true,
      });
      store.upsertRateCard({
        model: 'qwen-3.8-27b',
        provider: 'homelab',
        displayName: 'Qwen 3.8 27B (Tailscale)',
        inputRatePerMillion: 0.0,
        outputRatePerMillion: 0.0,
        isHomelab: true,
      });

      expect(store.count()).toBe(3);
      expect(store.getAllRateCards().length).toBe(3);

      const homelabCards = store.getHomeLabRateCards();
      expect(homelabCards.length).toBe(2);
      expect(homelabCards.every((c) => c.isHomelab)).toBe(true);
      expect(homelabCards.map((c) => c.model)).toEqual(['gemma-4-26b', 'qwen-3.8-27b']);
    });

    it('deletes a rate card by model name', () => {
      store.upsertRateCard({
        model: 'to-delete',
        provider: 'test',
        displayName: 'Test',
        inputRatePerMillion: 1.0,
        outputRatePerMillion: 1.0,
      });
      expect(store.getRateCard('to-delete')).not.toBeNull();

      expect(store.deleteRateCard('to-delete')).toBe(true);
      expect(store.getRateCard('to-delete')).toBeNull();
      expect(store.deleteRateCard('to-delete')).toBe(false);
    });
  });

  describe('Seed Rate Cards & Pricing Verification', () => {
    let store: RateCardStore;

    beforeEach(() => {
      const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
      runner.runPendingMigrations();
      store = new RateCardStore(db);
    });

    it('seeds all default rate cards idempotently', () => {
      const seeded = seedDefaultRateCards(store);
      expect(seeded.length).toBe(DEFAULT_RATE_CARD_SEEDS.length);
      expect(store.count()).toBe(DEFAULT_RATE_CARD_SEEDS.length);

      // Re-running seed does not duplicate rows
      const reseeded = seedDefaultRateCards(store);
      expect(reseeded.length).toBe(DEFAULT_RATE_CARD_SEEDS.length);
      expect(store.count()).toBe(DEFAULT_RATE_CARD_SEEDS.length);
    });

    it('verifies published vendor pricing for Claude models (AC 2)', () => {
      seedDefaultRateCards(store);

      const sonnet = store.getRateCard('claude-3-7-sonnet-latest');
      expect(sonnet).not.toBeNull();
      expect(sonnet?.provider).toBe('anthropic');
      expect(sonnet?.inputRatePerMillion).toBe(3.0);
      expect(sonnet?.outputRatePerMillion).toBe(15.0);
      expect(sonnet?.cacheReadRatePerMillion).toBe(0.3);
      expect(sonnet?.cacheWriteRatePerMillion).toBe(3.75);

      const opus = store.getRateCard('claude-3-opus-latest');
      expect(opus).not.toBeNull();
      expect(opus?.inputRatePerMillion).toBe(15.0);
      expect(opus?.outputRatePerMillion).toBe(75.0);
      expect(opus?.cacheReadRatePerMillion).toBe(1.5);
      expect(opus?.cacheWriteRatePerMillion).toBe(18.75);
    });

    it('verifies published vendor pricing for OpenAI & Codex models (AC 2)', () => {
      seedDefaultRateCards(store);

      const gpt5 = store.getRateCard('gpt-5-codex');
      expect(gpt5).not.toBeNull();
      expect(gpt5?.provider).toBe('openai');
      expect(gpt5?.inputRatePerMillion).toBe(2.5);
      expect(gpt5?.outputRatePerMillion).toBe(10.0);

      const gpt4oMini = store.getRateCard('gpt-4o-mini');
      expect(gpt4oMini).not.toBeNull();
      expect(gpt4oMini?.inputRatePerMillion).toBe(0.15);
      expect(gpt4oMini?.outputRatePerMillion).toBe(0.6);
    });

    it('verifies published vendor pricing for DeepSeek models (AC 2)', () => {
      seedDefaultRateCards(store);

      const coder = store.getRateCard('deepseek-coder-v2');
      expect(coder).not.toBeNull();
      expect(coder?.provider).toBe('deepseek');
      expect(coder?.inputRatePerMillion).toBe(0.14);
      expect(coder?.outputRatePerMillion).toBe(0.28);

      const reasoner = store.getRateCard('deepseek-reasoner');
      expect(reasoner).not.toBeNull();
      expect(reasoner?.inputRatePerMillion).toBe(0.55);
      expect(reasoner?.outputRatePerMillion).toBe(2.19);
    });

    it('verifies Home-Lab models have exactly 0.00 rates and isHomelab flag (AC 4)', () => {
      seedDefaultRateCards(store);

      const gemma = store.getRateCard('gemma-4-26b');
      expect(gemma).not.toBeNull();
      expect(gemma?.provider).toBe('homelab');
      expect(gemma?.inputRatePerMillion).toBe(0.0);
      expect(gemma?.outputRatePerMillion).toBe(0.0);
      expect(gemma?.cacheReadRatePerMillion).toBe(0.0);
      expect(gemma?.cacheWriteRatePerMillion).toBe(0.0);
      expect(gemma?.isHomelab).toBe(true);

      const qwen = store.getRateCard('qwen-3.8-27b');
      expect(qwen).not.toBeNull();
      expect(qwen?.provider).toBe('homelab');
      expect(qwen?.inputRatePerMillion).toBe(0.0);
      expect(qwen?.outputRatePerMillion).toBe(0.0);
      expect(qwen?.cacheReadRatePerMillion).toBe(0.0);
      expect(qwen?.cacheWriteRatePerMillion).toBe(0.0);
      expect(qwen?.isHomelab).toBe(true);
    });
  });
});
