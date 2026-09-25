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

export interface CombinedCostSummaryResponse {
  filter?: CostSummaryFilter;
  totals: CombinedCostTotals;
  milestones: MilestoneCostRollup[];
  tasks: TaskCostRollup[];
}
