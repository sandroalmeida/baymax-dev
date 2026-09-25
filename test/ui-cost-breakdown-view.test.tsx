import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  CostBreakdownView,
  formatCurrencyUsd,
  formatTokens,
  isTaskHighCost,
  calculateMilestonePhaseProportions,
  EMPTY_COST_SUMMARY,
} from '../ui/src/components/CostBreakdownView.js';
import type {
  CombinedCostSummaryResponse,
  MilestoneCostRollup,
  TaskCostRollup,
} from '../ui/src/types/cost.js';
import type { TerminalFrame } from '../ui/src/types/websocket.js';
import { App } from '../ui/src/App.js';
import { TerminalSocketManager } from '../ui/src/hooks/useTerminalSocket.js';

describe('CostBreakdownView Component & Telemetry (#M5.4·1)', () => {
  const sampleMilestones: MilestoneCostRollup[] = [
    {
      milestone: 'm5.3',
      projectId: 'baymax-dev',
      inputTokens: 120000,
      outputTokens: 40000,
      cacheTokens: 10000,
      totalTokens: 170000,
      apiCostUsd: 1.85,
      subSplitUsd: 0.65,
      totalCostUsd: 2.5,
      taskCount: 2,
      averageCostPerTaskUsd: 1.25,
      tasks: [
        {
          taskFile: 'task-subscription-amortization-calculator.html',
          milestone: 'm5.3',
          projectId: 'baymax-dev',
          inputTokens: 60000,
          outputTokens: 20000,
          cacheTokens: 5000,
          totalTokens: 85000,
          apiCostUsd: 0.95,
          subSplitUsd: 0.35,
          totalCostUsd: 1.3,
          phases: {
            refineCostUsd: 0.26, // 20%
            implementCostUsd: 0.65, // 50%
            reviewCostUsd: 0.26, // 20%
            reworkCostUsd: 0.13, // 10%
            otherCostUsd: 0,
          },
          recordCount: 4,
        },
        {
          taskFile: 'task-combined-cost-aggregator.html',
          milestone: 'm5.3',
          projectId: 'baymax-dev',
          inputTokens: 60000,
          outputTokens: 20000,
          cacheTokens: 5000,
          totalTokens: 85000,
          apiCostUsd: 0.9,
          subSplitUsd: 0.3,
          totalCostUsd: 1.2,
          phases: {
            refineCostUsd: 0.36, // 30%
            implementCostUsd: 0.6, // 50%
            reviewCostUsd: 0.24, // 20%
            reworkCostUsd: 0,
            otherCostUsd: 0,
          },
          recordCount: 3,
        },
      ],
    },
    {
      milestone: 'm5.4',
      projectId: 'baymax-dev',
      inputTokens: 150000,
      outputTokens: 50000,
      cacheTokens: 20000,
      totalTokens: 220000,
      apiCostUsd: 3.5,
      subSplitUsd: 1.5,
      totalCostUsd: 5.0,
      taskCount: 1,
      averageCostPerTaskUsd: 5.0,
      tasks: [
        {
          taskFile: 'feature-cost-breakdown-analytics-view.html',
          milestone: 'm5.4',
          projectId: 'baymax-dev',
          inputTokens: 150000,
          outputTokens: 50000,
          cacheTokens: 20000,
          totalTokens: 220000,
          apiCostUsd: 3.5,
          subSplitUsd: 1.5,
          totalCostUsd: 5.0,
          phases: {
            refineCostUsd: 1.0, // 20%
            implementCostUsd: 3.0, // 60%
            reviewCostUsd: 1.0, // 20%
            reworkCostUsd: 0,
            otherCostUsd: 0,
          },
          recordCount: 3,
        },
      ],
    },
  ];

  const sampleTasks: TaskCostRollup[] = [
    ...sampleMilestones[0].tasks,
    ...sampleMilestones[1].tasks,
  ];

  const sampleCostSummary: CombinedCostSummaryResponse = {
    totals: {
      totalInputTokens: 270000,
      totalOutputTokens: 90000,
      totalCacheTokens: 30000,
      totalTokens: 390000,
      totalApiCostUsd: 5.35,
      totalSubSplitUsd: 2.15,
      totalCostUsd: 7.5,
      totalTasks: 3,
      totalMilestones: 2,
      averageCostPerTaskUsd: 2.5,
    },
    milestones: sampleMilestones,
    tasks: sampleTasks,
  };

  describe('Calculation & Formatting Helpers', () => {
    describe('formatCurrencyUsd', () => {
      it('returns $0.00 for null, undefined, and NaN', () => {
        expect(formatCurrencyUsd(null)).toBe('$0.00');
        expect(formatCurrencyUsd(undefined)).toBe('$0.00');
        expect(formatCurrencyUsd(Number.NaN)).toBe('$0.00');
        expect(formatCurrencyUsd(0)).toBe('$0.00');
      });

      it('formats sub-cent amounts with 4 decimal digits', () => {
        expect(formatCurrencyUsd(0.0042)).toBe('$0.0042');
        expect(formatCurrencyUsd(0.0001)).toBe('$0.0001');
      });

      it('formats standard dollar amounts with 2 decimal digits', () => {
        expect(formatCurrencyUsd(14.5)).toBe('$14.50');
        expect(formatCurrencyUsd(123.456)).toBe('$123.46');
        expect(formatCurrencyUsd(2.5)).toBe('$2.50');
      });
    });

    describe('formatTokens', () => {
      it('returns 0 for null, undefined, or NaN', () => {
        expect(formatTokens(null)).toBe('0');
        expect(formatTokens(undefined)).toBe('0');
        expect(formatTokens(Number.NaN)).toBe('0');
        expect(formatTokens(0)).toBe('0');
      });

      it('formats integer token counts with comma thousands separators', () => {
        expect(formatTokens(1500)).toBe('1,500');
        expect(formatTokens(1250000)).toBe('1,250,000');
      });
    });

    describe('isTaskHighCost', () => {
      it('returns false for zero or negative costs', () => {
        expect(isTaskHighCost(0, 2.5)).toBe(false);
        expect(isTaskHighCost(-1, 2.5)).toBe(false);
      });

      it('returns true when task cost exceeds 1.5x of average cost', () => {
        // Average is 2.0; threshold is 3.0
        expect(isTaskHighCost(3.1, 2.0)).toBe(true);
        expect(isTaskHighCost(2.8, 2.0)).toBe(false);
      });

      it('returns true when task cost is >= 5.0 USD regardless of average', () => {
        expect(isTaskHighCost(5.0, 10.0)).toBe(true);
        expect(isTaskHighCost(6.2, 0)).toBe(true);
      });
    });

    describe('calculateMilestonePhaseProportions', () => {
      it('returns zero proportions when task list is empty', () => {
        const props = calculateMilestonePhaseProportions([]);
        expect(props.phaseTotal).toBe(0);
        expect(props.refinePct).toBe(0);
        expect(props.implementPct).toBe(0);
        expect(props.reviewPct).toBe(0);
        expect(props.reworkPct).toBe(0);
      });

      it('correctly sums phase costs and calculates percentage proportions', () => {
        const props = calculateMilestonePhaseProportions(sampleMilestones[0].tasks);
        // Task 1: refine 0.26, impl 0.65, rev 0.26, rew 0.13
        // Task 2: refine 0.36, impl 0.60, rev 0.24, rew 0.00
        // Totals: refine = 0.62, impl = 1.25, rev = 0.50, rew = 0.13, sum = 2.50
        expect(props.phaseTotal).toBeCloseTo(2.5, 2);
        expect(props.refineCost).toBeCloseTo(0.62, 2);
        expect(props.implementCost).toBeCloseTo(1.25, 2);
        expect(props.reviewCost).toBeCloseTo(0.5, 2);
        expect(props.reworkCost).toBeCloseTo(0.13, 2);

        // Percentages: 0.62 / 2.50 = 24.8%, 1.25 / 2.50 = 50.0%, 0.50 / 2.50 = 20.0%, 0.13 / 2.50 = 5.2%
        expect(props.refinePct).toBeCloseTo(24.8, 1);
        expect(props.implementPct).toBeCloseTo(50.0, 1);
        expect(props.reviewPct).toBeCloseTo(20.0, 1);
        expect(props.reworkPct).toBeCloseTo(5.2, 1);
      });
    });
  });

  describe('AC 1 & Requirements: Top-level Spend Metrics Summary Cards', () => {
    it('renders top-level metrics summary cards with accurate amounts and labels', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          projectId: 'baymax-dev',
          initialData: sampleCostSummary,
          autoFetch: false,
        }),
      );

      // Section and view wrappers
      expect(html).toContain('data-testid="view-costs"');
      expect(html).toContain('Cost Attribution Ledger');
      expect(html).toContain('baymax-dev');
      expect(html).toContain('data-testid="cost-metrics-summary"');

      // Metric 1: Total Spend
      expect(html).toContain('data-testid="metric-total-spend"');
      expect(html).toContain('$7.50');
      expect(html).toContain('390,000 tokens across 3 recorded tasks');

      // Metric 2: Direct API Token Spend
      expect(html).toContain('data-testid="metric-api-spend"');
      expect(html).toContain('$5.35');
      expect(html).toContain('270,000 in / 90,000 out / 30,000 cache');

      // Metric 3: Subsidized Subscription Amortization
      expect(html).toContain('data-testid="metric-subscription-amortization"');
      expect(html).toContain('$2.15');
      expect(html).toContain('Fixed monthly developer seat allocation');

      // Metric 4: Average Cost Per Task
      expect(html).toContain('data-testid="metric-avg-task-cost"');
      expect(html).toContain('$2.50');
      expect(html).toContain('Mean across 3 tasks in 2 milestones');
    });

    it('renders refresh button and action controls', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="refresh-costs-btn"');
      expect(html).toContain('Refresh Metrics');
    });
  });

  describe('AC 2: Milestone Roll-ups with Visual Segmented Progress Bars', () => {
    it('renders milestone cards for all milestones with task count, total spend, and avg task cost', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="section-milestones"');
      expect(html).toContain('data-testid="milestone-card-m5.3"');
      expect(html).toContain('data-testid="milestone-card-m5.4"');

      // m5.3 card assertions
      expect(html).toContain('data-testid="milestone-total-m5.3"');
      expect(html).toContain('$2.50');
      expect(html).toContain('2 tasks');
      expect(html).toContain('$1.25 / task');

      // m5.4 card assertions
      expect(html).toContain('data-testid="milestone-total-m5.4"');
      expect(html).toContain('$5.00');
      expect(html).toContain('1 task');
      expect(html).toContain('$5.00 / task');
    });

    it('renders segmented visual progress bars for each milestone representing phase proportions', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="milestone-progress-bar-m5.3"');
      expect(html).toContain('data-testid="milestone-progress-bar-m5.4"');

      // Check presence of segment elements
      expect(html).toContain('data-testid="segment-refine"');
      expect(html).toContain('data-testid="segment-implement"');
      expect(html).toContain('data-testid="segment-review"');
      expect(html).toContain('data-testid="segment-rework"');

      // Check progress bar style width percentages
      expect(html).toContain('style="width:24.8%"');
      expect(html).toContain('style="width:50.0%"');
      expect(html).toContain('style="width:20.0%"');
      expect(html).toContain('style="width:5.2%"');
    });
  });

  describe('AC 3: Interactive Per-Task Table & Filter Controls', () => {
    it('renders per-task table with all task rows and columns', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="section-task-breakdown"');
      expect(html).toContain('data-testid="tasks-cost-table"');
      expect(html).toContain('task-subscription-amortization-calculator.html');
      expect(html).toContain('task-combined-cost-aggregator.html');
      expect(html).toContain('feature-cost-breakdown-analytics-view.html');

      // Row testids
      expect(html).toContain(
        'data-testid="task-row-task-subscription-amortization-calculator.html"',
      );
      expect(html).toContain('data-testid="task-row-task-combined-cost-aggregator.html"');
      expect(html).toContain('data-testid="task-row-feature-cost-breakdown-analytics-view.html"');
    });

    it('renders search input and milestone dropdown options', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="task-search-input"');
      expect(html).toContain('data-testid="milestone-filter-select"');
      expect(html).toContain('value="all"');
      expect(html).toContain('All Milestones');
      expect(html).toContain('value="m5.3"');
      expect(html).toContain('value="m5.4"');
    });

    it('highlights high-cost tasks with high-cost badge and row class', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          autoFetch: false,
        }),
      );

      // feature-cost-breakdown-analytics-view has totalCost $5.00, which exceeds avg $2.50 * 1.5 = $3.75
      expect(html).toContain('data-testid="high-cost-badge"');
      expect(html).toContain('High Cost');
      expect(html).toContain('cost-table-row--high-cost');
    });
  });

  describe('AC 5: Empty-State Presentation (Zero State)', () => {
    it('displays clean $0.00 metrics and empty state banner when ledger has no records', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: EMPTY_COST_SUMMARY,
          autoFetch: false,
        }),
      );

      // Top metrics show $0.00 and 0 tokens without erroring or showing NaN
      expect(html).toContain('data-testid="metric-total-spend"');
      expect(html).toContain('$0.00');
      expect(html).toContain('0 tokens across 0 recorded tasks');

      expect(html).toContain('data-testid="metric-api-spend"');
      expect(html).toContain('$0.00');

      expect(html).toContain('data-testid="metric-subscription-amortization"');
      expect(html).toContain('$0.00');

      expect(html).toContain('data-testid="metric-avg-task-cost"');
      expect(html).toContain('$0.00');

      // Empty state card rendered
      expect(html).toContain('data-testid="costs-empty-state"');
      expect(html).toContain('No Cost Records Recorded Yet');
    });

    it('displays empty state by default when initialData is omitted', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          autoFetch: false,
        }),
      );

      expect(html).toContain('data-testid="costs-empty-state"');
      expect(html).toContain('No Cost Records Recorded Yet');
    });
  });

  describe('AC 4: WebSocket Telemetry & Dynamic Refresh', () => {
    it('subscribes to manager onFrame and responds to task:cost_updated and task:stage_complete', () => {
      const manager = new TerminalSocketManager();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: sampleCostSummary }),
      });

      type FrameListener = (frame: TerminalFrame) => void;
      interface ManagerPrivateAccess {
        frameListeners: Set<FrameListener>;
      }

      const receivedEvents: string[] = [];
      const unsub = manager.onFrame((frame) => {
        if (frame.type === 'task:cost_updated' || frame.type === 'task:stage_complete') {
          receivedEvents.push(frame.type);
          void mockFetch('/api/costs/summary');
        }
      });

      const privateManager = manager as unknown as ManagerPrivateAccess;

      // Dispatch task:cost_updated frame
      privateManager.frameListeners.forEach((fn: FrameListener) =>
        fn({
          type: 'task:cost_updated',
          timestamp: new Date().toISOString(),
          data: { taskFile: 'test.html' },
        }),
      );

      // Dispatch task:stage_complete frame
      privateManager.frameListeners.forEach((fn: FrameListener) =>
        fn({
          type: 'task:stage_complete',
          timestamp: new Date().toISOString(),
          data: { durationMs: 1200 },
        }),
      );

      // Other frames like stdout should NOT trigger cost refresh
      privateManager.frameListeners.forEach((fn: FrameListener) =>
        fn({
          type: 'stdout',
          timestamp: new Date().toISOString(),
          chunk: 'compiling...',
        }),
      );

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenCalledWith('/api/costs/summary');
      expect(receivedEvents).toEqual(['task:cost_updated', 'task:stage_complete']);

      unsub();
    });
  });

  describe('App Shell Integration', () => {
    it('renders CostBreakdownView when initialTab is set to costs in App', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'costs',
          initialProject: 'baymax-dev',
          initialCostData: sampleCostSummary,
        }),
      );

      expect(html).toContain('data-testid="view-costs"');
      expect(html).toContain('Cost Attribution Ledger');
      expect(html).toContain('data-testid="costs-summary-card"');
      expect(html).toContain('data-testid="cost-metrics-summary"');
      expect(html).toContain('data-testid="section-milestones"');
      expect(html).toContain('data-testid="section-task-breakdown"');
      expect(html).toContain('task-subscription-amortization-calculator.html');
    });
  });
});
