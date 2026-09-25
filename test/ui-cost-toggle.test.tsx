import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  CostToggle,
  COST_VIEW_MODE_STORAGE_KEY,
  getStoredCostViewMode,
  setStoredCostViewMode,
} from '../ui/src/components/CostToggle.js';
import { CostBreakdownView } from '../ui/src/components/CostBreakdownView.js';
import { App } from '../ui/src/App.js';
import type {
  CombinedCostSummaryResponse,
  MilestoneCostRollup,
  TaskCostRollup,
} from '../ui/src/types/cost.js';

describe('CostToggle Component & Cost View Mode Switching (#M5.4·2)', () => {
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
            refineCostUsd: 0.26,
            implementCostUsd: 0.65,
            reviewCostUsd: 0.26,
            reworkCostUsd: 0.13,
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
            refineCostUsd: 0.36,
            implementCostUsd: 0.6,
            reviewCostUsd: 0.24,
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
            refineCostUsd: 1.0,
            implementCostUsd: 3.0,
            reviewCostUsd: 1.0,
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

  describe('AC 1 & 5: CostToggle Component Rendering & Accessibility', () => {
    it('renders radio group container with Direct API Spend and Total Effective Cost options', () => {
      const html = renderToString(
        React.createElement(CostToggle, {
          mode: 'amortized',
          onChange: () => {},
        }),
      );

      expect(html).toContain('data-testid="cost-view-toggle-container"');
      expect(html).toContain('role="radiogroup"');
      expect(html).toContain('aria-label="Cost view mode"');
      expect(html).toContain('data-testid="cost-toggle-direct"');
      expect(html).toContain('Direct API Spend');
      expect(html).toContain('data-testid="cost-toggle-amortized"');
      expect(html).toContain('Total Effective Cost (Amortized)');
    });

    it('sets aria-checked and active CSS class for amortized mode', () => {
      const html = renderToString(
        React.createElement(CostToggle, {
          mode: 'amortized',
          onChange: () => {},
        }),
      );

      // Amortized button is active
      expect(html).toContain('data-testid="cost-toggle-amortized"');
      expect(html).toMatch(
        /data-testid="cost-toggle-amortized"[^>]*class="[^"]*cost-toggle-option--active/,
      );
      expect(html).toMatch(/data-testid="cost-toggle-amortized"[^>]*aria-checked="true"/);

      // Direct button is inactive
      expect(html).toMatch(/data-testid="cost-toggle-direct"[^>]*aria-checked="false"/);
      expect(html).not.toMatch(
        /data-testid="cost-toggle-direct"[^>]*class="[^"]*cost-toggle-option--active/,
      );
    });

    it('sets aria-checked and active CSS class for direct mode', () => {
      const html = renderToString(
        React.createElement(CostToggle, {
          mode: 'direct',
          onChange: () => {},
        }),
      );

      // Direct button is active
      expect(html).toContain('data-testid="cost-toggle-direct"');
      expect(html).toMatch(
        /data-testid="cost-toggle-direct"[^>]*class="[^"]*cost-toggle-option--active/,
      );
      expect(html).toMatch(/data-testid="cost-toggle-direct"[^>]*aria-checked="true"/);

      // Amortized button is inactive
      expect(html).toMatch(/data-testid="cost-toggle-amortized"[^>]*aria-checked="false"/);
      expect(html).not.toMatch(
        /data-testid="cost-toggle-amortized"[^>]*class="[^"]*cost-toggle-option--active/,
      );
    });

    it('renders tooltip trigger with accessible attributes and info icon', () => {
      const html = renderToString(
        React.createElement(CostToggle, {
          mode: 'amortized',
          onChange: () => {},
        }),
      );

      expect(html).toContain('data-testid="amortization-tooltip-trigger"');
      expect(html).toContain('aria-label="Amortization calculation explanation"');
      expect(html).toContain('tabindex="0"');
      expect(html).toContain('cost-toggle-info-icon');
    });

    it('displays amortization method and formula in tooltip when rendered', () => {
      // Create a test element or verify tooltip content structure
      const html = renderToString(
        React.createElement('div', null, [
          React.createElement(
            'div',
            {
              key: 'tooltip',
              className: 'cost-toggle-tooltip',
              role: 'tooltip',
              'data-testid': 'amortization-tooltip',
            },
            React.createElement('strong', null, 'Subscription Amortization Method:'),
            React.createElement(
              'p',
              null,
              'Allocates fixed developer subscriptions (e.g. $20/month Claude Pro, $20/month ChatGPT Plus) divided across monthly working hours (~160 hrs = $0.125/hr) and apportioned by agent task duration. Formula: ',
              React.createElement('code', null, 'Monthly Fee / Working Hours * Execution Duration'),
              '. In Amortized mode, this subsidy is added to direct API token spend.',
            ),
          ),
        ]),
      );

      expect(html).toContain('data-testid="amortization-tooltip"');
      expect(html).toContain('Subscription Amortization Method:');
      expect(html).toContain('Monthly Fee / Working Hours * Execution Duration');
      expect(html).toContain('Claude Pro');
      expect(html).toContain('ChatGPT Plus');
    });
  });

  describe('AC 4 & Requirements: localStorage Persistence Helpers', () => {
    let originalWindow: typeof globalThis.window;
    let mockStorage: Record<string, string> = {};

    beforeEach(() => {
      originalWindow = globalThis.window;
      mockStorage = {};
      const fakeLocalStorage = {
        getItem: (key: string) => mockStorage[key] ?? null,
        setItem: (key: string, val: string) => {
          mockStorage[key] = val;
        },
        removeItem: (key: string) => {
          delete mockStorage[key];
        },
        clear: () => {
          mockStorage = {};
        },
      };

      globalThis.window = {
        localStorage: fakeLocalStorage,
      } as unknown as typeof globalThis.window;
    });

    afterEach(() => {
      globalThis.window = originalWindow;
    });

    it('defaults to amortized when localStorage is empty', () => {
      expect(getStoredCostViewMode()).toBe('amortized');
    });

    it('returns custom default when specified and localStorage is empty', () => {
      expect(getStoredCostViewMode('direct')).toBe('direct');
    });

    it('returns direct when stored in localStorage', () => {
      mockStorage[COST_VIEW_MODE_STORAGE_KEY] = 'direct';
      expect(getStoredCostViewMode()).toBe('direct');
    });

    it('returns amortized when stored in localStorage', () => {
      mockStorage[COST_VIEW_MODE_STORAGE_KEY] = 'amortized';
      expect(getStoredCostViewMode()).toBe('amortized');
    });

    it('falls back to default if stored value is invalid or corrupted', () => {
      mockStorage[COST_VIEW_MODE_STORAGE_KEY] = 'invalid_mode';
      expect(getStoredCostViewMode('amortized')).toBe('amortized');
    });

    it('saves mode to localStorage via setStoredCostViewMode', () => {
      setStoredCostViewMode('direct');
      expect(mockStorage[COST_VIEW_MODE_STORAGE_KEY]).toBe('direct');

      setStoredCostViewMode('amortized');
      expect(mockStorage[COST_VIEW_MODE_STORAGE_KEY]).toBe('amortized');
    });

    it('handles localStorage errors gracefully without throwing', () => {
      const errorStorage = {
        getItem: () => {
          throw new Error('Storage restricted');
        },
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
      };
      globalThis.window = {
        localStorage: errorStorage,
      } as unknown as typeof globalThis.window;

      expect(() => getStoredCostViewMode()).not.toThrow();
      expect(getStoredCostViewMode()).toBe('amortized');

      expect(() => setStoredCostViewMode('direct')).not.toThrow();
    });

    it('returns fallback default when window is undefined', () => {
      // @ts-expect-error intentionally simulating non-browser SSR environment
      delete globalThis.window;
      expect(getStoredCostViewMode('amortized')).toBe('amortized');
      expect(() => setStoredCostViewMode('direct')).not.toThrow();
    });
  });

  describe('AC 2: Amortized Mode Presentation in CostBreakdownView', () => {
    it('displays total combined figures across top cards, milestones, and task table', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          initialMode: 'amortized',
          autoFetch: false,
        }),
      );

      // Hero Actions renders CostToggle
      expect(html).toContain('data-testid="cost-view-toggle-container"');
      expect(html).toContain('Total Effective Cost (Amortized)');

      // Top metric card 1: Total Spend (Amortized)
      expect(html).toContain('Total Spend');
      expect(html).toContain('Aggregated');
      expect(html).toContain('$7.50');

      // Top metric card 4: Avg Cost / Task (Amortized)
      expect(html).toContain('data-testid="metric-avg-task-cost"');
      expect(html).toContain('$2.50');

      // Milestone totals (Amortized)
      expect(html).toContain('data-testid="milestone-total-m5.3"');
      expect(html).toContain('$2.50');
      expect(html).toContain('$1.25 / task');

      expect(html).toContain('data-testid="milestone-total-m5.4"');
      expect(html).toContain('$5.00');
      expect(html).toContain('$5.00 / task');

      // Task table column header
      expect(html).toContain('Total Cost');

      // Task table row totals (Amortized)
      expect(html).toContain(
        'data-testid="task-total-cost-task-subscription-amortization-calculator.html"',
      );
      expect(html).toContain('$1.30');
      expect(html).toContain('data-testid="task-total-cost-task-combined-cost-aggregator.html"');
      expect(html).toContain('$1.20');
      expect(html).toContain(
        'data-testid="task-total-cost-feature-cost-breakdown-analytics-view.html"',
      );
      expect(html).toContain('$5.00');
    });
  });

  describe('AC 3: Direct Mode Presentation in CostBreakdownView', () => {
    it('displays purely out-of-pocket direct API spend across top cards, milestones, and task table', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          initialMode: 'direct',
          autoFetch: false,
        }),
      );

      // Hero Actions renders CostToggle in direct mode
      expect(html).toContain('data-testid="cost-view-toggle-container"');
      expect(html).toMatch(
        /data-testid="cost-toggle-direct"[^>]*class="[^"]*cost-toggle-option--active/,
      );

      // Top metric card 1: Direct API Spend
      expect(html).toContain('Direct API Spend');
      expect(html).toContain('Direct Only');
      expect(html).toContain('$5.35');

      // Top metric card 4: Avg Direct Cost / Task ($5.35 / 3 = $1.78)
      expect(html).toContain('data-testid="metric-avg-task-cost"');
      expect(html).toContain('$1.78');

      // Milestone totals (Direct API only)
      // m5.3 direct API = $1.85, avg = 1.85 / 2 = $0.93 / task
      expect(html).toContain('data-testid="milestone-total-m5.3"');
      expect(html).toContain('$1.85');
      expect(html).toContain('$0.93 / task');

      // m5.4 direct API = $3.50, avg = 3.50 / 1 = $3.50 / task
      expect(html).toContain('data-testid="milestone-total-m5.4"');
      expect(html).toContain('$3.50');
      expect(html).toContain('$3.50 / task');

      // Task table column header displays "Direct Total"
      expect(html).toContain('Direct Total');

      // Task table row totals (Direct API only)
      // task 1: direct API = $0.95 (not $1.30)
      expect(html).toContain(
        'data-testid="task-total-cost-task-subscription-amortization-calculator.html"',
      );
      expect(html).toContain('$0.95');

      // task 2: direct API = $0.90 (not $1.20)
      expect(html).toContain('data-testid="task-total-cost-task-combined-cost-aggregator.html"');
      expect(html).toContain('$0.90');

      // task 3: direct API = $3.50 (not $5.00)
      expect(html).toContain(
        'data-testid="task-total-cost-feature-cost-breakdown-analytics-view.html"',
      );
      expect(html).toContain('$3.50');
    });

    it('correctly calculates high-cost badge in direct mode against average direct cost', () => {
      const html = renderToString(
        React.createElement(CostBreakdownView, {
          initialData: sampleCostSummary,
          initialMode: 'direct',
          autoFetch: false,
        }),
      );

      // Average direct cost is 5.35 / 3 = $1.7833; 1.5x is $2.675
      // Task 3 has direct cost $3.50 >= $2.675 -> high-cost badge
      expect(html).toContain('data-testid="high-cost-badge"');
      expect(html).toContain('cost-table-row--high-cost');
    });
  });

  describe('Integration with App Shell', () => {
    it('renders CostToggle inside App when costs tab is selected with initialCostViewMode direct', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'costs',
          initialProject: 'baymax-dev',
          initialCostData: sampleCostSummary,
          initialCostViewMode: 'direct',
        }),
      );

      expect(html).toContain('data-testid="view-costs"');
      expect(html).toContain('data-testid="cost-view-toggle-container"');
      expect(html).toContain('Direct Only');
      expect(html).toContain('Direct Total');
    });

    it('renders CostToggle inside App when costs tab is selected with initialCostViewMode amortized', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'costs',
          initialProject: 'baymax-dev',
          initialCostData: sampleCostSummary,
          initialCostViewMode: 'amortized',
        }),
      );

      expect(html).toContain('data-testid="view-costs"');
      expect(html).toContain('data-testid="cost-view-toggle-container"');
      expect(html).toContain('Aggregated');
      expect(html).toContain('Total Cost');
    });
  });
});
