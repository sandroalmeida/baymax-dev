/**
 * Baymax Core Domain Types
 */

export type TaskStatus =
  | 'Open'
  | 'Ready'
  | 'In progress'
  | 'In Review'
  | 'QA'
  | 'Done'
  | 'Needs clarification'
  | 'Proposed';

export type ReportKind = 'task' | 'bug' | 'feature';

export type HarnessKind = 'claude' | 'codex' | 'opencode' | 'agy';

export type DrainPhase = 'refine' | 'implement' | 'review' | 'rework' | 'finalize';

export interface Project {
  id: string;
  name: string;
  path: string;
  isActive: boolean;
  createdAt: string;
}

export interface Catalog {
  id: string;
  projectId: string;
  name: string;
  relativePath: string;
  isHub: boolean;
  createdAt: string;
}

export interface PipelineStageConfig {
  harness: HarnessKind;
  model: string;
  effort?: string;
}

export interface PipelinePreset {
  id: string;
  name: string;
  refine: PipelineStageConfig;
  implement: PipelineStageConfig;
  review: PipelineStageConfig;
  rework: PipelineStageConfig;
  isDefault: boolean;
}

export type QueueItemStatus = 'staged' | 'running' | 'completed' | 'halted';

export interface QueueItem {
  id: string;
  projectId: string;
  catalogId: string;
  taskFile: string;
  priorityOrder: number;
  pipelineId?: string;
  status: QueueItemStatus;
  createdAt: string;
}

export interface CostRecord {
  id: string;
  taskFile: string;
  milestone?: string;
  projectId?: string;
  phase: DrainPhase;
  harness: HarnessKind;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  apiCostUsd: number;
  subSplitUsd: number;
  totalCostUsd: number;
  recordedAt: string;
}

export interface DaemonConfig {
  host: string;
  port: number;
  dbPath: string;
}
