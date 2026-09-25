import { describe, it, expect } from 'vitest';
import {
  calculateSubscriptionHourlyRate,
  calculateTaskAmortization,
  resolveWorkingHours,
  apportionSubscriptionsForTask,
} from '../src/cost/amortization.js';
import type { DeveloperSubscriptionRecord } from '../src/db/types.js';

describe('Subscription Amortization Calculator (#M5.3·2)', () => {
  const claudePro: DeveloperSubscriptionRecord = {
    id: 'claude-pro',
    name: 'Claude Pro',
    monthlyFeeCents: 2000,
    currency: 'USD',
    harnesses: ['claude-code'],
    renewalDay: 1,
    isActive: true,
    createdAt: '2026-09-24T12:00:00Z',
    updatedAt: '2026-09-24T12:00:00Z',
  };

  const chatgptPlus: DeveloperSubscriptionRecord = {
    id: 'chatgpt-plus',
    name: 'ChatGPT Plus',
    monthlyFeeCents: 2000,
    currency: 'USD',
    harnesses: ['codex'],
    renewalDay: 1,
    isActive: true,
    createdAt: '2026-09-24T12:00:00Z',
    updatedAt: '2026-09-24T12:00:00Z',
  };

  const githubCopilot: DeveloperSubscriptionRecord = {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    monthlyFeeCents: 1000,
    currency: 'USD',
    harnesses: ['opencode'],
    renewalDay: 1,
    isActive: true,
    createdAt: '2026-09-24T12:00:00Z',
    updatedAt: '2026-09-24T12:00:00Z',
  };

  const inactiveSub: DeveloperSubscriptionRecord = {
    id: 'legacy-sub',
    name: 'Legacy Tool',
    monthlyFeeCents: 5000,
    currency: 'USD',
    harnesses: ['claude-code'],
    renewalDay: 1,
    isActive: false,
    createdAt: '2026-09-24T12:00:00Z',
    updatedAt: '2026-09-24T12:00:00Z',
  };

  describe('resolveWorkingHours', () => {
    it('returns 160 hours by default for monthly window (AC 3)', () => {
      expect(resolveWorkingHours()).toBe(160);
      expect(resolveWorkingHours({ window: 'monthly' })).toBe(160);
    });

    it('returns 80 hours by default for sprint window (AC 3)', () => {
      expect(resolveWorkingHours({ window: 'sprint' })).toBe(80);
    });

    it('respects custom working hours override', () => {
      expect(resolveWorkingHours({ customWorkingHours: 120 })).toBe(120);
      expect(resolveWorkingHours({ window: 'sprint', customWorkingHours: 65 })).toBe(65);
    });

    it('guards against division by zero with minimum threshold', () => {
      expect(resolveWorkingHours({ customWorkingHours: 0 })).toBe(0.001);
      expect(resolveWorkingHours({ sprintWorkingHours: 0, window: 'sprint' })).toBe(0.001);
    });
  });

  describe('calculateSubscriptionHourlyRate (AC 1)', () => {
    it('calculates hourly, minute, and second rates from fee cents and 160h', () => {
      const rates = calculateSubscriptionHourlyRate(claudePro, 160);

      expect(rates.subscriptionId).toBe('claude-pro');
      expect(rates.monthlyFeeCents).toBe(2000);
      expect(rates.monthlyFeeUsd).toBe(20.0);
      expect(rates.workingHours).toBe(160);
      // 20.0 / 160 = 0.125
      expect(rates.ratePerHourUsd).toBe(0.125);
      // 0.125 / 60 = 0.002083
      expect(rates.ratePerMinuteUsd).toBe(0.002083);
      // 0.125 / 3600 = 0.000035
      expect(rates.ratePerSecondUsd).toBe(0.000035);
      expect(rates.ratePerHourCents).toBe(12.5);
    });

    it('accepts raw monthly fee cents number', () => {
      const rates = calculateSubscriptionHourlyRate(1000, 100);
      expect(rates.monthlyFeeUsd).toBe(10.0);
      expect(rates.ratePerHourUsd).toBe(0.1);
      expect(rates.workingHours).toBe(100);
    });

    it('handles negative or invalid hours without crashing or returning NaN', () => {
      const rates = calculateSubscriptionHourlyRate(2000, 0);
      expect(Number.isFinite(rates.ratePerHourUsd)).toBe(true);
      expect(rates.workingHours).toBe(0.001);
    });
  });

  describe('calculateTaskAmortization (AC 2 & AC 4)', () => {
    it('calculates amortized cost for 1 hour task run accurately (AC 2)', () => {
      // 3600 seconds = 1 hour = 0.125 USD (approx 13 cents rounded)
      const result = calculateTaskAmortization(claudePro, 3600, {
        window: 'monthly',
        workingHoursPerMonth: 160,
      });

      expect(result.subscriptionId).toBe('claude-pro');
      expect(result.basis).toBe('duration');
      expect(result.ratePerHourUsd).toBe(0.125);
      expect(result.effectiveDurationSeconds).toBe(3600);
      expect(result.amortizedUsd).toBe(0.125); // exact $0.125 for 1 hour at $0.125/hr
      expect(result.amortizedCents).toBe(13);
    });

    it('calculates amortized cost for short 120s task run', () => {
      const result = calculateTaskAmortization(claudePro, 120);
      expect(result.effectiveDurationSeconds).toBe(120);
      expect(result.amortizedUsd).toBe(0.004167);
      expect(result.amortizedCents).toBe(0);
    });

    it('calculates task-count sharing basis (AC 4)', () => {
      // 2000 cents ($20) divided across 50 tasks = 40 cents ($0.40) per task
      const result = calculateTaskAmortization(claudePro, 0, {
        basis: 'task_count',
        totalTasksInWindow: 50,
      });

      expect(result.basis).toBe('task_count');
      expect(result.amortizedUsd).toBe(0.4);
      expect(result.amortizedCents).toBe(40);
    });

    it('returns zero cost for inactive subscriptions', () => {
      const result = calculateTaskAmortization(inactiveSub, 3600);
      expect(result.amortizedUsd).toBe(0.0);
      expect(result.amortizedCents).toBe(0);
    });

    it('clamps negative durations to 0', () => {
      const result = calculateTaskAmortization(claudePro, -500);
      expect(result.effectiveDurationSeconds).toBe(0);
      expect(result.amortizedUsd).toBe(0.0);
      expect(result.amortizedCents).toBe(0);
    });
  });

  describe('apportionSubscriptionsForTask (AC 5)', () => {
    const globalSub: DeveloperSubscriptionRecord = {
      id: 'global-sub',
      name: 'All-in-one Dev Pool',
      monthlyFeeCents: 3000,
      currency: 'USD',
      harnesses: [], // Global pool: applies to all harnesses
      renewalDay: 1,
      isActive: true,
      createdAt: '2026-09-24T12:00:00Z',
      updatedAt: '2026-09-24T12:00:00Z',
    };

    const allSubs = [claudePro, chatgptPlus, githubCopilot, globalSub, inactiveSub];

    it('apportions only matching active harness subscriptions (AC 5)', () => {
      const summary = apportionSubscriptionsForTask(allSubs, {
        taskFile: 'task-auth-fix.html',
        harness: 'claude-code',
        durationSeconds: 1800, // 30 minutes
      });

      expect(summary.taskFile).toBe('task-auth-fix.html');
      expect(summary.harness).toBe('claude-code');
      expect(summary.durationSeconds).toBe(1800);

      // Should include claudePro and globalSub, but NOT chatgptPlus, copilot, or inactiveSub
      const subIds = summary.breakdown.map((b) => b.subscriptionId);
      expect(subIds).toContain('claude-pro');
      expect(subIds).toContain('global-sub');
      expect(subIds).not.toContain('chatgpt-plus');
      expect(subIds).not.toContain('github-copilot');
      expect(subIds).not.toContain('legacy-sub');

      expect(summary.breakdown).toHaveLength(2);
      expect(summary.totalAmortizedUsd).toBeGreaterThan(0);
      expect(summary.totalAmortizedCents).toBeGreaterThan(0);
    });

    it('apportions codex harness correctly', () => {
      const summary = apportionSubscriptionsForTask(allSubs, {
        taskFile: 'task-indexer.html',
        harness: 'codex',
        durationSeconds: 1200,
      });

      const subIds = summary.breakdown.map((b) => b.subscriptionId);
      expect(subIds).toContain('chatgpt-plus');
      expect(subIds).toContain('global-sub');
      expect(subIds).not.toContain('claude-pro');
    });

    it('supports durationMs conversion', () => {
      const summary = apportionSubscriptionsForTask(allSubs, {
        taskFile: 'task-test.html',
        harness: 'opencode',
        durationMs: 60000, // 60 seconds
      });

      expect(summary.durationSeconds).toBe(60);
      const copilotResult = summary.breakdown.find((b) => b.subscriptionId === 'github-copilot');
      expect(copilotResult).toBeDefined();
    });

    it('apportions all active subscriptions when harness is omitted', () => {
      const summary = apportionSubscriptionsForTask(allSubs, {
        taskFile: 'task-unspecified.html',
        durationSeconds: 600,
      });

      expect(summary.breakdown).toHaveLength(4); // 4 active subs (claudePro, chatgptPlus, copilot, globalSub)
      const subIds = summary.breakdown.map((b) => b.subscriptionId);
      expect(subIds).not.toContain('legacy-sub');
    });
  });
});
