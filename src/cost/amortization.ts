import type { DeveloperSubscriptionRecord } from '../db/types.js';
import { roundCost } from './ledger.js';
import type {
  AmortizationBasis,
  AmortizationCalculationResult,
  AmortizationOptions,
  SubscriptionRateBreakdown,
  TaskAmortizationSummary,
} from './types.js';

/**
 * Resolves working hours based on window type or custom override.
 */
export function resolveWorkingHours(options?: AmortizationOptions): number {
  if (options?.customWorkingHours !== undefined && Number.isFinite(options.customWorkingHours)) {
    return Math.max(0.001, options.customWorkingHours);
  }

  if (options?.window === 'sprint') {
    return Math.max(0.001, options?.sprintWorkingHours ?? 80);
  }

  return Math.max(0.001, options?.workingHoursPerMonth ?? 160);
}

/**
 * Computes hourly, minute, and second rates from monthly subscription fee cents and working hours.
 */
export function calculateSubscriptionHourlyRate(
  subscriptionOrFee: DeveloperSubscriptionRecord | number,
  workingHours: number = 160,
): SubscriptionRateBreakdown {
  const isRecord = typeof subscriptionOrFee === 'object' && subscriptionOrFee !== null;
  const id = isRecord ? subscriptionOrFee.id : 'custom';
  const name = isRecord ? subscriptionOrFee.name : 'Custom Subscription';
  const feeCents = isRecord
    ? subscriptionOrFee.monthlyFeeCents
    : Math.max(0, Math.round(subscriptionOrFee));

  const safeHours = Math.max(0.001, Number.isFinite(workingHours) ? workingHours : 160);
  const monthlyFeeUsd = roundCost(feeCents / 100);
  const ratePerHourUsd = roundCost(monthlyFeeUsd / safeHours);
  const ratePerMinuteUsd = roundCost(ratePerHourUsd / 60);
  const ratePerSecondUsd = roundCost(ratePerHourUsd / 3600);
  const ratePerHourCents = roundCost(feeCents / safeHours);

  return {
    subscriptionId: id,
    subscriptionName: name,
    monthlyFeeCents: feeCents,
    monthlyFeeUsd,
    workingHours: safeHours,
    ratePerHourCents,
    ratePerHourUsd,
    ratePerMinuteUsd,
    ratePerSecondUsd,
  };
}

/**
 * Calculates amortized subscription expenditure for a task run based on duration or task count.
 */
export function calculateTaskAmortization(
  subscription: DeveloperSubscriptionRecord,
  durationSeconds: number,
  options?: AmortizationOptions,
): AmortizationCalculationResult {
  const safeDuration = Math.max(0, Number.isFinite(durationSeconds) ? durationSeconds : 0);
  const basis: AmortizationBasis = options?.basis ?? 'duration';

  if (!subscription.isActive) {
    return {
      subscriptionId: subscription.id,
      subscriptionName: subscription.name,
      monthlyFeeCents: subscription.monthlyFeeCents,
      amortizedCents: 0,
      amortizedUsd: 0.0,
      basis,
      effectiveDurationSeconds: safeDuration,
      ratePerHourUsd: 0.0,
    };
  }

  if (basis === 'task_count') {
    const totalTasks = Math.max(1, Math.round(options?.totalTasksInWindow ?? 1));
    const taskFeeUsd = roundCost(subscription.monthlyFeeCents / 100 / totalTasks);
    const taskFeeCents = Math.round(subscription.monthlyFeeCents / totalTasks);

    return {
      subscriptionId: subscription.id,
      subscriptionName: subscription.name,
      monthlyFeeCents: subscription.monthlyFeeCents,
      amortizedCents: taskFeeCents,
      amortizedUsd: taskFeeUsd,
      basis: 'task_count',
      ratePerHourUsd: 0.0,
    };
  }

  const workingHours = resolveWorkingHours(options);
  const rates = calculateSubscriptionHourlyRate(subscription, workingHours);
  const amortizedUsd = roundCost(
    (rates.monthlyFeeUsd / (rates.workingHours * 3600)) * safeDuration,
  );
  const amortizedCents = Math.round(amortizedUsd * 100);

  return {
    subscriptionId: subscription.id,
    subscriptionName: subscription.name,
    monthlyFeeCents: subscription.monthlyFeeCents,
    amortizedCents,
    amortizedUsd,
    basis: 'duration',
    effectiveDurationSeconds: safeDuration,
    ratePerHourUsd: rates.ratePerHourUsd,
  };
}

/**
 * Apportions active subscriptions matching a task's execution harness and computes total share.
 */
export function apportionSubscriptionsForTask(
  subscriptions: DeveloperSubscriptionRecord[],
  params: {
    taskFile: string;
    harness?: string;
    durationSeconds?: number;
    durationMs?: number;
    options?: AmortizationOptions;
  },
): TaskAmortizationSummary {
  const durationSeconds =
    params.durationSeconds !== undefined
      ? Math.max(0, params.durationSeconds)
      : params.durationMs !== undefined
        ? Math.max(0, params.durationMs / 1000)
        : 0;

  // Filter only active subscriptions
  const activeSubs = subscriptions.filter((s) => s.isActive);

  // Harness filtering: match subscriptions covering the harness or with empty harnesses (global pool)
  const matchingSubs = params.harness
    ? activeSubs.filter(
        (s) => !s.harnesses || s.harnesses.length === 0 || s.harnesses.includes(params.harness!),
      )
    : activeSubs;

  const breakdown: AmortizationCalculationResult[] = matchingSubs.map((sub) =>
    calculateTaskAmortization(sub, durationSeconds, params.options),
  );

  let totalAmortizedUsd = 0.0;
  let totalAmortizedCents = 0;

  for (const item of breakdown) {
    totalAmortizedUsd = roundCost(totalAmortizedUsd + item.amortizedUsd);
    totalAmortizedCents += item.amortizedCents;
  }

  return {
    taskFile: params.taskFile,
    harness: params.harness,
    durationSeconds,
    totalAmortizedCents,
    totalAmortizedUsd,
    breakdown,
  };
}
