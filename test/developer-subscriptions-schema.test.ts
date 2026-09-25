import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database, { type Database as SqliteDatabase } from 'better-sqlite3';
import { MigrationRunner } from '../src/db/migrator.js';
import { migration001 } from '../src/db/migrations/001_initial_schema.js';
import { migration002 } from '../src/db/migrations/002_pipelines.js';
import { migration003 } from '../src/db/migrations/003_cost_ledger.js';
import { migration004 } from '../src/db/migrations/004_subscriptions.js';
import { DEFAULT_MIGRATIONS } from '../src/db/migrations/index.js';
import { SubscriptionStore, mapDeveloperSubscriptionRow } from '../src/db/subscriptions.js';
import {
  DEFAULT_SUBSCRIPTION_SEEDS,
  seedDefaultSubscriptions,
} from '../src/db/seeds/subscriptions.js';
import type { DeveloperSubscriptionRow } from '../src/db/types.js';

describe('Developer Subscriptions Schema & Store (#M5.3·1)', () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => {
    db.close();
  });

  describe('Migration 004 Lifecycle', () => {
    it('applies migration 004 and creates developer_subscriptions table and user_subscriptions view (AC 1)', () => {
      const runner = new MigrationRunner(db, [
        migration001,
        migration002,
        migration003,
        migration004,
      ]);
      const result = runner.runPendingMigrations();

      expect(result.appliedCount).toBe(4);
      expect(result.appliedNames).toContain('004_subscriptions');

      // Verify developer_subscriptions table structure
      const columns = db.prepare('PRAGMA table_info(developer_subscriptions)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }>;

      const colNames = columns.map((c) => c.name);
      expect(colNames).toContain('id');
      expect(colNames).toContain('name');
      expect(colNames).toContain('monthly_fee_cents');
      expect(colNames).toContain('currency');
      expect(colNames).toContain('harnesses');
      expect(colNames).toContain('renewal_day');
      expect(colNames).toContain('is_active');
      expect(colNames).toContain('created_at');
      expect(colNames).toContain('updated_at');

      const idCol = columns.find((c) => c.name === 'id');
      expect(idCol?.pk).toBe(1);

      // Verify indexes exist
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>;
      const indexNames = indexes.map((i) => i.name);
      expect(indexNames).toContain('idx_developer_subscriptions_active');
      expect(indexNames).toContain('idx_developer_subscriptions_name');

      // Verify user_subscriptions compatibility view exists and is queryable
      const viewQuery = db.prepare('SELECT COUNT(*) as count FROM user_subscriptions').get() as {
        count: number;
      };
      expect(viewQuery.count).toBe(0);
    });

    it('rolls back migration 004 dropping view and table cleanly (AC 5)', () => {
      const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
      runner.runPendingMigrations();

      // Trigger down migration
      migration004.down(db);

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name IN ('developer_subscriptions', 'user_subscriptions')",
        )
        .all() as Array<{ name: string }>;
      expect(tables).toHaveLength(0);
    });
  });

  describe('Default Seeds (AC 2)', () => {
    beforeEach(() => {
      const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
      runner.runPendingMigrations();
    });

    it('populates Claude Pro ($20/mo), ChatGPT Plus ($20/mo), and GitHub Copilot ($10/mo)', () => {
      expect(DEFAULT_SUBSCRIPTION_SEEDS).toHaveLength(3);
      const seeds = seedDefaultSubscriptions(db);
      expect(seeds).toHaveLength(3);

      const store = new SubscriptionStore(db);
      const claude = store.getById('claude-pro');
      expect(claude).not.toBeNull();
      expect(claude?.name).toBe('Claude Pro');
      expect(claude?.monthlyFeeCents).toBe(2000);
      expect(claude?.currency).toBe('USD');
      expect(claude?.harnesses).toContain('claude-code');
      expect(claude?.isActive).toBe(true);

      const chatgpt = store.getById('chatgpt-plus');
      expect(chatgpt).not.toBeNull();
      expect(chatgpt?.name).toBe('ChatGPT Plus');
      expect(chatgpt?.monthlyFeeCents).toBe(2000);
      expect(chatgpt?.harnesses).toContain('codex');
      expect(chatgpt?.isActive).toBe(true);

      const copilot = store.getById('github-copilot');
      expect(copilot).not.toBeNull();
      expect(copilot?.name).toBe('GitHub Copilot');
      expect(copilot?.monthlyFeeCents).toBe(1000);
      expect(copilot?.harnesses).toContain('opencode');
      expect(copilot?.isActive).toBe(true);

      // Verify user_subscriptions view also reflects the seeded rows
      const viewRows = db
        .prepare('SELECT id, name, monthly_fee_cents FROM user_subscriptions')
        .all() as Array<{
        id: string;
        name: string;
        monthly_fee_cents: number;
      }>;
      expect(viewRows).toHaveLength(3);
    });

    it('is idempotent when seedDefaultSubscriptions is called multiple times', () => {
      seedDefaultSubscriptions(db);
      const secondRun = seedDefaultSubscriptions(db);
      expect(secondRun).toHaveLength(3);

      const store = new SubscriptionStore(db);
      expect(store.getAll()).toHaveLength(3);
    });
  });

  describe('SubscriptionStore CRUD Operations (AC 3 & AC 4)', () => {
    let store: SubscriptionStore;

    beforeEach(() => {
      const runner = new MigrationRunner(db, DEFAULT_MIGRATIONS);
      runner.runPendingMigrations();
      store = new SubscriptionStore(db);
    });

    it('creates a custom subscription with valid fields', () => {
      const created = store.create({
        id: 'super-llm',
        name: 'Super LLM Team',
        monthlyFeeCents: 5000,
        currency: 'USD',
        harnesses: ['claude-code', 'codex'],
        renewalDay: 15,
        isActive: true,
      });

      expect(created.id).toBe('super-llm');
      expect(created.name).toBe('Super LLM Team');
      expect(created.monthlyFeeCents).toBe(5000);
      expect(created.currency).toBe('USD');
      expect(created.harnesses).toEqual(['claude-code', 'codex']);
      expect(created.renewalDay).toBe(15);
      expect(created.isActive).toBe(true);
      expect(created.createdAt).toBeDefined();

      const fetched = store.getById('super-llm');
      expect(fetched).toEqual(created);
    });

    it('supports modifying monthly fees and updating attributes (AC 4)', () => {
      store.create({
        id: 'claude-pro',
        name: 'Claude Pro',
        monthlyFeeCents: 2000,
        harnesses: ['claude-code'],
      });

      // Price update (e.g. inflation adjustment or team expansion)
      const updated = store.update('claude-pro', {
        monthlyFeeCents: 2500,
        renewalDay: 20,
      });

      expect(updated).not.toBeNull();
      expect(updated?.monthlyFeeCents).toBe(2500);
      expect(updated?.renewalDay).toBe(20);
      expect(updated?.name).toBe('Claude Pro');
    });

    it('supports disabling and re-enabling active status (AC 4)', () => {
      store.create({
        id: 'chatgpt-plus',
        name: 'ChatGPT Plus',
        monthlyFeeCents: 2000,
        isActive: true,
      });

      // Disable subscription
      const disabled = store.setActive('chatgpt-plus', false);
      expect(disabled?.isActive).toBe(false);

      expect(store.getActive()).toHaveLength(0);
      expect(store.getAll()).toHaveLength(1);

      // Re-enable subscription
      const reEnabled = store.setActive('chatgpt-plus', true);
      expect(reEnabled?.isActive).toBe(true);
      expect(store.getActive()).toHaveLength(1);
    });

    it('deletes a subscription and handles non-existent IDs', () => {
      store.create({
        id: 'temp-sub',
        name: 'Temporary Subscription',
        monthlyFeeCents: 500,
      });

      expect(store.getById('temp-sub')).not.toBeNull();
      const deleted = store.delete('temp-sub');
      expect(deleted).toBe(true);
      expect(store.getById('temp-sub')).toBeNull();

      // Deleting already deleted or non-existent returns false
      expect(store.delete('temp-sub')).toBe(false);
      expect(store.delete('non-existent')).toBe(false);
    });

    it('upsert updates existing records or creates new ones', () => {
      const created = store.upsert({
        id: 'copilot',
        name: 'GitHub Copilot Individual',
        monthlyFeeCents: 1000,
        harnesses: ['opencode'],
      });
      expect(created.name).toBe('GitHub Copilot Individual');

      const updated = store.upsert({
        id: 'copilot',
        name: 'GitHub Copilot Business',
        monthlyFeeCents: 1900,
        harnesses: ['opencode', 'claude-code'],
      });
      expect(updated.name).toBe('GitHub Copilot Business');
      expect(updated.monthlyFeeCents).toBe(1900);
      expect(store.getAll()).toHaveLength(1);
    });

    it('clamps negative monthly fee values to 0', () => {
      const created = store.create({
        id: 'free-tier',
        name: 'Free Sponsored Plan',
        monthlyFeeCents: -1500,
      });
      expect(created.monthlyFeeCents).toBe(0);

      const updated = store.update('free-tier', {
        monthlyFeeCents: -500,
      });
      expect(updated?.monthlyFeeCents).toBe(0);
    });

    it('safely handles malformed JSON in harnesses database column', () => {
      const rawRow: DeveloperSubscriptionRow = {
        id: 'bad-json-sub',
        name: 'Bad JSON Test',
        monthly_fee_cents: 1000,
        currency: 'USD',
        harnesses: 'invalid-json-content',
        renewal_day: 1,
        is_active: 1,
        created_at: '2026-09-24 12:00:00',
        updated_at: '2026-09-24 12:00:00',
      };

      const mapped = mapDeveloperSubscriptionRow(rawRow);
      expect(mapped.harnesses).toEqual([]);
    });

    it('rejects creation without id or name', () => {
      expect(() =>
        store.create({
          id: '',
          name: 'Missing ID',
          monthlyFeeCents: 1000,
        }),
      ).toThrow();

      expect(() =>
        store.create({
          id: 'valid-id',
          name: '',
          monthlyFeeCents: 1000,
        }),
      ).toThrow();
    });

    it('rejects duplicate primary keys', () => {
      store.create({
        id: 'duplicate-id',
        name: 'First',
        monthlyFeeCents: 1000,
      });

      expect(() =>
        store.create({
          id: 'duplicate-id',
          name: 'Second',
          monthlyFeeCents: 2000,
        }),
      ).toThrow();
    });
  });
});
