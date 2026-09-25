import type { HarnessKind } from '../types/index.js';

export interface ParsedTokenUsage {
  harness: HarnessKind;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  isEstimated: boolean;
  rawSnippet?: string;
}

export interface TokenParserOptions {
  prompt?: string;
  charsPerToken?: number;
}

export interface TokenEstimationOptions {
  prompt?: string;
  charsPerToken?: number;
}

export interface CostCalculationResult {
  inputCostUsd: number;
  outputCostUsd: number;
  cacheReadCostUsd: number;
  cacheWriteCostUsd: number;
  apiCostUsd: number;
  subSplitUsd: number;
  totalCostUsd: number;
  isEstimated: boolean;
  isHomelab: boolean;
  rateCardModel: string;
}

export interface CostBroadcaster {
  broadcast: <T = unknown>(frame: import('../server/types.js').TerminalFrame<T>) => number;
}

export interface RecordExecutionCostOptions {
  taskFile: string;
  milestone?: string | null;
  projectId?: string | null;
  phase: string;
  harness: HarnessKind;
  model: string;
  tokens: ParsedTokenUsage;
  subSplitUsd?: number;
  db?: import('better-sqlite3').Database;
  multiplexer?: CostBroadcaster;
  emitEvent?: (type: string, payload: unknown) => void;
}

export interface TaskCostUpdatedPayload {
  taskFile: string;
  milestone?: string | null;
  projectId?: string | null;
  phase: string;
  harness: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  apiCostUsd: number;
  subSplitUsd: number;
  totalCostUsd: number;
  recordedAt: string;
}

export type AmortizationWindow = 'monthly' | 'sprint' | 'custom';
export type AmortizationBasis = 'duration' | 'task_count';

export interface AmortizationOptions {
  window?: AmortizationWindow;
  workingHoursPerMonth?: number;
  sprintWorkingHours?: number;
  customWorkingHours?: number;
  basis?: AmortizationBasis;
  totalTasksInWindow?: number;
}

export interface SubscriptionRateBreakdown {
  subscriptionId: string;
  subscriptionName: string;
  monthlyFeeCents: number;
  monthlyFeeUsd: number;
  workingHours: number;
  ratePerHourCents: number;
  ratePerHourUsd: number;
  ratePerMinuteUsd: number;
  ratePerSecondUsd: number;
}

export interface AmortizationCalculationResult {
  subscriptionId: string;
  subscriptionName: string;
  monthlyFeeCents: number;
  amortizedCents: number;
  amortizedUsd: number;
  basis: AmortizationBasis;
  effectiveDurationSeconds?: number;
  ratePerHourUsd: number;
}

export interface TaskAmortizationSummary {
  taskFile: string;
  harness?: string;
  durationSeconds: number;
  totalAmortizedCents: number;
  totalAmortizedUsd: number;
  breakdown: AmortizationCalculationResult[];
}
