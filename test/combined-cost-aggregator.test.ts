import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CombinedCostAggregator } from '../src/cost/aggregator.js';
import { CostLedgerStore } from '../src/db/costLedger.js';
import { migration001 } from '../src/db/migrations/001_initial_schema.js';
import { migration002 } from '../src/db/migrations/002_pipelines.js';
import { migration003 } from '../src/db/migrations/003_cost_ledger.js';
import { migration013 } from '../src/db/migrations/013_cost_ledger_estimate_flag.js';
import { buildApp } from '../src/server/app.js';
import type { DatabaseManager } from '../src/db/connection.js';

describe('Combined Cost Aggregator (#M5.3·3)', () => {
  let db: InstanceType<typeof Database>;
  let costLedgerStore: CostLedgerStore;
  let aggregator: CombinedCostAggregator;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = new Database(':memory:');
    migration001.up(db);
    migration002.up(db);
    migration003.up(db);
    migration013.up(db);

    costLedgerStore = new CostLedgerStore(db);
    aggregator = new CombinedCostAggregator(db);

    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
      'proj-1',
      'Baymax Dev',
      '/projects/baymax-dev',
    );

    const mockDbManager: Partial<DatabaseManager> = {
      getDatabase: () => db,
      close: async () => {
        db.close();
      },
    };

    app = buildApp({
      db: mockDbManager as DatabaseManager,
      logger: false,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('Empty Ledger Edge Cases', () => {
    it('returns structured empty rollups and zero totals without throwing (AC 3)', () => {
      const summary = aggregator.getCombinedSummary();

      expect(summary.totals.totalCostUsd).toBe(0.0);
      expect(summary.totals.totalApiCostUsd).toBe(0.0);
      expect(summary.totals.totalSubSplitUsd).toBe(0.0);
      expect(summary.totals.totalTokens).toBe(0);
      expect(summary.totals.totalTasks).toBe(0);
      expect(summary.totals.totalMilestones).toBe(0);
      expect(summary.totals.averageCostPerTaskUsd).toBe(0.0);
      expect(summary.tasks).toHaveLength(0);
      expect(summary.milestones).toHaveLength(0);
    });

    it('returns empty list for task and milestone rollups', () => {
      expect(aggregator.aggregateTaskCosts()).toHaveLength(0);
      expect(aggregator.aggregateMilestoneCosts()).toHaveLength(0);
      expect(aggregator.aggregateProjectCosts()).toHaveLength(0);
    });
  });

  describe('Combined Cost Aggregation Math (AC 1 & AC 2)', () => {
    beforeEach(() => {
      // Task 1: M5.3·1 - Refine & Implement with direct API + subscription split
      costLedgerStore.insert({
        taskFile: 'task-sqlite-schema.html',
        milestone: 'M5.3',
        projectId: 'proj-1',
        phase: 'refine',
        harness: 'claude-code',
        model: 'claude-3-5-sonnet',
        inputTokens: 1000,
        outputTokens: 500,
        cacheTokens: 200,
        apiCostUsd: 0.0105,
        subSplitUsd: 0.005,
        totalCostUsd: 0.0155,
      });

      costLedgerStore.insert({
        taskFile: 'task-sqlite-schema.html',
        milestone: 'M5.3',
        projectId: 'proj-1',
        phase: 'implement',
        harness: 'claude-code',
        model: 'claude-3-5-sonnet',
        inputTokens: 4000,
        outputTokens: 2000,
        cacheTokens: 800,
        apiCostUsd: 0.042,
        subSplitUsd: 0.02,
        totalCostUsd: 0.062,
      });

      // Task 2: M5.3·2 - Review phase only (sub-split only, home-lab zero token cost)
      costLedgerStore.insert({
        taskFile: 'task-amortization-calc.html',
        milestone: 'M5.3',
        projectId: 'proj-1',
        phase: 'review',
        harness: 'opencode',
        model: 'gemma-4-local',
        inputTokens: 8000,
        outputTokens: 1000,
        cacheTokens: 0,
        apiCostUsd: 0.0,
        subSplitUsd: 0.0125,
        totalCostUsd: 0.0125,
      });

      // Task 3: M5.2·1 in M5.2 milestone
      costLedgerStore.insert({
        taskFile: 'task-rate-cards.html',
        milestone: 'M5.2',
        projectId: 'proj-1',
        phase: 'implement',
        harness: 'codex',
        model: 'o3-mini',
        inputTokens: 2000,
        outputTokens: 1000,
        cacheTokens: 500,
        apiCostUsd: 0.015,
        subSplitUsd: 0.008,
        totalCostUsd: 0.023,
      });
    });

    it('combines direct API cost and amortized subscription allocations (AC 1)', () => {
      const taskRollups = aggregator.aggregateTaskCosts();
      const task1 = taskRollups.find((t) => t.taskFile === 'task-sqlite-schema.html');

      expect(task1).toBeDefined();
      expect(task1!.inputTokens).toBe(5000);
      expect(task1!.outputTokens).toBe(2500);
      expect(task1!.cacheTokens).toBe(1000);
      expect(task1!.totalTokens).toBe(7500);
      expect(task1!.apiCostUsd).toBe(0.0525); // 0.0105 + 0.042
      expect(task1!.subSplitUsd).toBe(0.025); // 0.005 + 0.02
      expect(task1!.totalCostUsd).toBe(0.0775); // 0.0525 + 0.025
      expect(task1!.recordCount).toBe(2);

      // Verify phase breakdown
      expect(task1!.phases.refineCostUsd).toBe(0.0155);
      expect(task1!.phases.implementCostUsd).toBe(0.062);
      expect(task1!.phases.reviewCostUsd).toBe(0.0);
    });

    it('aggregates across tasks and milestones (AC 2)', () => {
      const milestoneRollups = aggregator.aggregateMilestoneCosts();
      expect(milestoneRollups).toHaveLength(2);

      const m53 = milestoneRollups.find((m) => m.milestone === 'M5.3');
      expect(m53).toBeDefined();
      expect(m53!.taskCount).toBe(2);
      // M5.3 total = 0.0775 (task 1) + 0.0125 (task 2) = 0.09
      expect(m53!.totalCostUsd).toBe(0.09);
      expect(m53!.apiCostUsd).toBe(0.0525);
      expect(m53!.subSplitUsd).toBe(0.0375);
      // Average cost per task = 0.09 / 2 = 0.045
      expect(m53!.averageCostPerTaskUsd).toBe(0.045);
      expect(m53!.tasks).toHaveLength(2);

      const m52 = milestoneRollups.find((m) => m.milestone === 'M5.2');
      expect(m52).toBeDefined();
      expect(m52!.taskCount).toBe(1);
      expect(m52!.totalCostUsd).toBe(0.023);
      expect(m52!.averageCostPerTaskUsd).toBe(0.023);
    });

    it('aggregates project level rollups', () => {
      const projectRollups = aggregator.aggregateProjectCosts();
      expect(projectRollups).toHaveLength(1);
      const proj = projectRollups[0];
      expect(proj.projectId).toBe('proj-1');
      expect(proj.milestoneCount).toBe(2);
      expect(proj.taskCount).toBe(3);
      // Total = 0.09 + 0.023 = 0.113
      expect(proj.totalCostUsd).toBe(0.113);
      // Average per task = 0.113 / 3 = 0.037667
      expect(proj.averageCostPerTaskUsd).toBe(0.037667);
    });

    it('filters by milestone', () => {
      const summary = aggregator.getCombinedSummary({ milestone: 'M5.3' });
      expect(summary.milestones).toHaveLength(1);
      expect(summary.milestones[0].milestone).toBe('M5.3');
      expect(summary.tasks).toHaveLength(2);
      expect(summary.totals.totalCostUsd).toBe(0.09);
      expect(summary.totals.totalTasks).toBe(2);
      expect(summary.totals.totalMilestones).toBe(1);
    });

    it('filters by taskFile', () => {
      const summary = aggregator.getCombinedSummary({ taskFile: 'task-rate-cards.html' });
      expect(summary.tasks).toHaveLength(1);
      expect(summary.tasks[0].taskFile).toBe('task-rate-cards.html');
      expect(summary.totals.totalCostUsd).toBe(0.023);
    });
  });

  describe('REST Endpoints (AC 4)', () => {
    beforeEach(() => {
      costLedgerStore.insert({
        taskFile: 'task-auth.html',
        milestone: 'M4.1',
        projectId: 'proj-1',
        phase: 'implement',
        harness: 'claude-code',
        model: 'claude-3-5-sonnet',
        inputTokens: 10000,
        outputTokens: 2000,
        cacheTokens: 500,
        apiCostUsd: 0.06,
        subSplitUsd: 0.02,
        totalCostUsd: 0.08,
      });
    });

    it('exposes GET /api/costs/summary endpoint (AC 4)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/costs/summary',
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json.data).toBeDefined();
      expect(json.data.totals.totalCostUsd).toBe(0.08);
      expect(json.data.totals.totalApiCostUsd).toBe(0.06);
      expect(json.data.totals.totalSubSplitUsd).toBe(0.02);
      expect(json.data.milestones).toHaveLength(1);
      expect(json.data.tasks).toHaveLength(1);
      expect(json.data.tasks[0].taskFile).toBe('task-auth.html');
    });

    it('exposes GET /api/analytics/costs alias endpoint', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/analytics/costs',
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json.data.totals.totalCostUsd).toBe(0.08);
    });

    it('supports query filtering on GET /api/costs/summary', async () => {
      const resMatch = await app.inject({
        method: 'GET',
        url: '/api/costs/summary?milestone=M4.1',
      });
      expect(resMatch.statusCode).toBe(200);
      const jsonMatch = JSON.parse(resMatch.payload);
      expect(jsonMatch.data.totals.totalTasks).toBe(1);

      const resEmpty = await app.inject({
        method: 'GET',
        url: '/api/costs/summary?milestone=M9.9',
      });
      expect(resEmpty.statusCode).toBe(200);
      const jsonEmpty = JSON.parse(resEmpty.payload);
      expect(jsonEmpty.data.totals.totalTasks).toBe(0);
      expect(jsonEmpty.data.totals.totalCostUsd).toBe(0.0);
    });

    it('exposes GET /api/costs/milestones', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/costs/milestones',
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json.data).toHaveLength(1);
      expect(json.data[0].milestone).toBe('M4.1');
      expect(json.data[0].totalCostUsd).toBe(0.08);
    });

    it('exposes GET /api/costs/tasks', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/costs/tasks',
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json.data).toHaveLength(1);
      expect(json.data[0].taskFile).toBe('task-auth.html');
      expect(json.data[0].totalCostUsd).toBe(0.08);
    });
  });
});
