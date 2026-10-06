import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calculateExecutionCost, recordExecutionCost, roundCost } from '../src/cost/ledger.js';
import type { ParsedTokenUsage } from '../src/cost/types.js';
import { CostLedgerStore } from '../src/db/costLedger.js';
import { migration001 } from '../src/db/migrations/001_initial_schema.js';
import { migration002 } from '../src/db/migrations/002_pipelines.js';
import { migration003 } from '../src/db/migrations/003_cost_ledger.js';
import { migration013 } from '../src/db/migrations/013_cost_ledger_estimate_flag.js';
import { RateCardStore } from '../src/db/rateCards.js';
import { seedDefaultRateCards } from '../src/db/seeds/rateCards.js';
import type { RateCardRecord } from '../src/db/types.js';

describe('Cost Computation and Ledger Appender (#M5.2·3)', () => {
  let db: InstanceType<typeof Database>;
  let rateCardStore: RateCardStore;
  let costLedgerStore: CostLedgerStore;

  beforeEach(() => {
    db = new Database(':memory:');
    migration001.up(db);
    migration002.up(db);
    migration003.up(db);
    migration013.up(db);

    rateCardStore = new RateCardStore(db);
    costLedgerStore = new CostLedgerStore(db);
    seedDefaultRateCards(db);

    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
      'proj-123',
      'Test Project',
      '/test/path',
    );
  });

  describe('roundCost', () => {
    it('rounds numbers to 6 decimal places', () => {
      expect(roundCost(0.123456789)).toBe(0.123457);
      expect(roundCost(0.05)).toBe(0.05);
      expect(roundCost(-10)).toBe(0.0);
      expect(roundCost(NaN)).toBe(0.0);
    });
  });

  describe('calculateExecutionCost', () => {
    it('calculates exact cost for Claude 3.5 Sonnet across all token dimensions', () => {
      const rateCard: RateCardRecord = {
        model: 'claude-3-5-sonnet',
        provider: 'anthropic',
        displayName: 'Claude 3.5 Sonnet',
        inputRatePerMillion: 3.0,
        outputRatePerMillion: 15.0,
        cacheReadRatePerMillion: 0.3,
        cacheWriteRatePerMillion: 3.75,
        isHomelab: false,
        createdAt: '2026-09-24T00:00:00Z',
        updatedAt: '2026-09-24T00:00:00Z',
      };

      const tokens: ParsedTokenUsage = {
        harness: 'claude',
        inputTokens: 10000, // (10000 * 3.0) / 1M = 0.03
        outputTokens: 2000, // (2000 * 15.0) / 1M = 0.03
        cacheReadTokens: 5000, // (5000 * 0.3) / 1M = 0.0015
        cacheWriteTokens: 1000, // (1000 * 3.75) / 1M = 0.00375
        totalTokens: 18000,
        isEstimated: false,
      };

      const result = calculateExecutionCost(tokens, rateCard, 0.02);

      expect(result.inputCostUsd).toBe(0.03);
      expect(result.outputCostUsd).toBe(0.03);
      expect(result.cacheReadCostUsd).toBe(0.0015);
      expect(result.cacheWriteCostUsd).toBe(0.00375);
      expect(result.apiCostUsd).toBe(0.06525);
      expect(result.subSplitUsd).toBe(0.02);
      expect(result.totalCostUsd).toBe(0.08525);
      expect(result.isHomelab).toBe(false);
      expect(result.isEstimated).toBe(false);
    });

    it('calculates strictly $0.00 for home-lab models regardless of token usage', () => {
      const rateCard = rateCardStore.getRateCard('gemma-4-26b');
      expect(rateCard).not.toBeNull();
      expect(rateCard!.isHomelab).toBe(true);

      const tokens: ParsedTokenUsage = {
        harness: 'opencode',
        inputTokens: 500000,
        outputTokens: 100000,
        cacheReadTokens: 200000,
        cacheWriteTokens: 50000,
        totalTokens: 850000,
        isEstimated: false,
      };

      const result = calculateExecutionCost(tokens, rateCard);

      expect(result.inputCostUsd).toBe(0.0);
      expect(result.outputCostUsd).toBe(0.0);
      expect(result.cacheReadCostUsd).toBe(0.0);
      expect(result.cacheWriteCostUsd).toBe(0.0);
      expect(result.apiCostUsd).toBe(0.0);
      expect(result.totalCostUsd).toBe(0.0);
      expect(result.isHomelab).toBe(true);
    });

    it('handles null rate card gracefully with zero cost', () => {
      const tokens: ParsedTokenUsage = {
        harness: 'claude',
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1500,
        isEstimated: true,
      };

      const result = calculateExecutionCost(tokens, null);
      expect(result.apiCostUsd).toBe(0.0);
      expect(result.rateCardModel).toBe('unknown');
      expect(result.isEstimated).toBe(true);
    });
  });

  describe('CostLedgerStore repository', () => {
    it('inserts and retrieves ledger audit records', () => {
      const inserted = costLedgerStore.insert({
        taskFile: 'docs/tasks/m5/m5.2/task-test.html',
        milestone: 'M5.2',
        projectId: 'proj-123',
        phase: 'implement',
        harness: 'claude',
        model: 'claude-3-5-sonnet',
        inputTokens: 12000,
        outputTokens: 3000,
        cacheTokens: 4000,
        apiCostUsd: 0.081,
        subSplitUsd: 0.015,
        totalCostUsd: 0.096,
      });

      expect(inserted.id).toBeDefined();
      expect(inserted.taskFile).toBe('docs/tasks/m5/m5.2/task-test.html');
      expect(inserted.apiCostUsd).toBe(0.081);
      expect(inserted.recordedAt).toBeDefined();

      const byId = costLedgerStore.getById(inserted.id);
      expect(byId).toEqual(inserted);

      const byTask = costLedgerStore.getByTaskFile('docs/tasks/m5/m5.2/task-test.html');
      expect(byTask.length).toBe(1);
      expect(byTask[0].id).toBe(inserted.id);
    });

    it('aggregates cost summary correctly across multiple records', () => {
      costLedgerStore.insert({
        taskFile: 'docs/tasks/m5/task-1.html',
        milestone: 'M5.2',
        projectId: 'proj-1',
        phase: 'implement',
        harness: 'claude',
        model: 'claude-3-5-sonnet',
        inputTokens: 10000,
        outputTokens: 2000,
        apiCostUsd: 0.06,
        subSplitUsd: 0.01,
        totalCostUsd: 0.07,
      });

      costLedgerStore.insert({
        taskFile: 'docs/tasks/m5/task-2.html',
        milestone: 'M5.2',
        projectId: 'proj-1',
        phase: 'review',
        harness: 'codex',
        model: 'gpt-5-codex',
        inputTokens: 8000,
        outputTokens: 1500,
        apiCostUsd: 0.04,
        subSplitUsd: 0.01,
        totalCostUsd: 0.05,
      });

      const summary = costLedgerStore.getSummary({ milestone: 'M5.2' });
      expect(summary.count).toBe(2);
      expect(summary.totalInputTokens).toBe(18000);
      expect(summary.totalOutputTokens).toBe(3500);
      expect(summary.totalTokens).toBe(21500);
      expect(summary.totalApiCostUsd).toBe(0.1);
      expect(summary.totalSubSplitUsd).toBe(0.02);
      expect(summary.totalCostUsd).toBe(0.12);
    });
  });

  describe('execution identity (#M6.4·1)', () => {
    it('keeps the first row when the same execution ID is inserted again', () => {
      const first = costLedgerStore.insert({
        id: 'exec-1',
        taskFile: 'docs/tasks/A1.html',
        phase: 'refine',
        harness: 'claude',
        model: 'claude-3-opus-latest',
        inputTokens: 10,
        totalCostUsd: 1,
      });
      const second = costLedgerStore.insert({
        id: 'exec-1',
        taskFile: 'docs/tasks/A1.html',
        phase: 'refine',
        harness: 'claude',
        model: 'claude-3-opus-latest',
        inputTokens: 99,
        totalCostUsd: 99,
      });
      expect(second).toEqual(first);
      expect(costLedgerStore.getAll()).toHaveLength(1);
    });
  });

  describe('recordExecutionCost integration', () => {
    it('computes, stores, and broadcasts cost telemetry', () => {
      const broadcastSpy = vi.fn();
      const emitEventSpy = vi.fn();

      const multiplexer = {
        broadcast: broadcastSpy,
      };

      const tokens: ParsedTokenUsage = {
        harness: 'claude',
        inputTokens: 15000,
        outputTokens: 3000,
        cacheReadTokens: 2000,
        cacheWriteTokens: 1000,
        totalTokens: 21000,
        isEstimated: false,
      };

      const { record, calculation: priced } = recordExecutionCost({
        taskFile: 'docs/tasks/m5/m5.2/task-cli-token-usage-output-parser.html',
        milestone: 'M5.2',
        projectId: 'proj-baymax',
        phase: 'implement',
        harness: 'claude',
        model: 'claude-3-5-sonnet',
        tokens,
        subSplitUsd: 0.01,
        db,
        multiplexer,
        emitEvent: emitEventSpy,
      });
      const calculation = priced!;

      expect(record.id).toBeDefined();
      expect(record.taskFile).toBe('docs/tasks/m5/m5.2/task-cli-token-usage-output-parser.html');
      expect(calculation.apiCostUsd).toBeGreaterThan(0);
      expect(record.apiCostUsd).toBe(calculation.apiCostUsd);

      // Verify WebSocket broadcast
      expect(broadcastSpy).toHaveBeenCalledTimes(1);
      const broadcastArg = broadcastSpy.mock.calls[0][0];
      expect(broadcastArg.type).toBe('task:cost_updated');
      expect(broadcastArg.taskId).toBe(
        'docs/tasks/m5/m5.2/task-cli-token-usage-output-parser.html',
      );
      expect(broadcastArg.data.apiCostUsd).toBe(calculation.apiCostUsd);

      // Verify event emission
      expect(emitEventSpy).toHaveBeenCalledWith('task:cost_updated', expect.any(Object));

      // Verify database record
      const stored = costLedgerStore.getByTaskFile(
        'docs/tasks/m5/m5.2/task-cli-token-usage-output-parser.html',
      );
      expect(stored.length).toBe(1);
      expect(stored[0].totalCostUsd).toBe(calculation.totalCostUsd);
    });

    it('records home-lab execution at strictly zero USD api cost', () => {
      const tokens: ParsedTokenUsage = {
        harness: 'opencode',
        inputTokens: 25000,
        outputTokens: 8000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 33000,
        isEstimated: false,
      };

      const { record, calculation: priced } = recordExecutionCost({
        taskFile: 'docs/tasks/m5/m5.1/task-home-lab-probe.html',
        milestone: 'M5.1',
        phase: 'implement',
        harness: 'opencode',
        model: 'gemma-4-26b',
        tokens,
        db,
      });
      const calculation = priced!;

      expect(calculation.isHomelab).toBe(true);
      expect(calculation.apiCostUsd).toBe(0.0);
      expect(record.apiCostUsd).toBe(0.0);
      expect(record.totalCostUsd).toBe(0.0);
    });

    it('tolerates multiplexer broadcast exceptions gracefully', () => {
      const faultyMultiplexer = {
        broadcast: () => {
          throw new Error('Socket disconnected');
        },
      };

      const tokens: ParsedTokenUsage = {
        harness: 'codex',
        inputTokens: 5000,
        outputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 6000,
        isEstimated: false,
      };

      expect(() => {
        recordExecutionCost({
          taskFile: 'docs/tasks/m5/task-fault.html',
          phase: 'review',
          harness: 'codex',
          model: 'gpt-5-codex',
          tokens,
          db,
          multiplexer: faultyMultiplexer,
        });
      }).not.toThrow();
    });
  });
});
