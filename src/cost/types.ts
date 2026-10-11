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
  billingMode?: 'subscription' | 'api';
  /** CLI estimate for this turn, after subtracting the prior conversation total on replies. */
  reportedApiCostUsd?: number;
  /** One ID per harness execution; recording the same execution again returns its existing row. */
  executionId?: string;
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
  /** True when the token counts are a character-count estimate, not what the CLI reported. */
  isEstimated: boolean | null;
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

export interface PhaseCostBreakdown {
  refineCostUsd: number;
  implementCostUsd: number;
  reviewCostUsd: number;
  reworkCostUsd: number;
  otherCostUsd: number;
}

export interface TaskCostRollup {
  taskFile: string;
  milestone?: string | null;
  projectId?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  totalTokens: number;
  apiCostUsd: number;
  subSplitUsd: number;
  totalCostUsd: number;
  phases: PhaseCostBreakdown;
  recordCount: number;
}

export interface MilestoneCostRollup {
  milestone: string;
  projectId?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  totalTokens: number;
  apiCostUsd: number;
  subSplitUsd: number;
  totalCostUsd: number;
  taskCount: number;
  averageCostPerTaskUsd: number;
  tasks: TaskCostRollup[];
}

export interface ProjectCostRollup {
  projectId: string;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  totalTokens: number;
  apiCostUsd: number;
  subSplitUsd: number;
  totalCostUsd: number;
  taskCount: number;
  milestoneCount: number;
  averageCostPerTaskUsd: number;
  milestones: MilestoneCostRollup[];
}

export interface CostSummaryFilter {
  projectId?: string;
  milestone?: string;
  taskFile?: string;
  phase?: string;
  harness?: string;
  model?: string;
  startDate?: string;
  endDate?: string;
}

export interface CombinedCostTotals {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheTokens: number;
  totalTokens: number;
  totalApiCostUsd: number;
  totalSubSplitUsd: number;
  totalCostUsd: number;
  totalTasks: number;
  totalMilestones: number;
  averageCostPerTaskUsd: number;
}

export interface CombinedCostSummaryResponse {
  filter?: CostSummaryFilter;
  totals: CombinedCostTotals;
  milestones: MilestoneCostRollup[];
  tasks: TaskCostRollup[];
}
