import type { DrainPhase, HarnessKind, TaskStatus } from '../types/index.js';
import type { PipelineRecord, PipelineStageConfig } from '../db/types.js';

export type { DrainPhase, HarnessKind, TaskStatus, PipelineRecord, PipelineStageConfig };

export type HaltReason =
  | 'REWORK_CAP_EXCEEDED'
  | 'BLOCKED_SELF_CHECK'
  | 'INTERRUPTED_IMPLEMENTATION'
  | 'NEEDS_CLARIFICATION'
  | 'UNEXPECTED_STATUS'
  | 'MISSING_TASK_FILE';

export interface DispatchPhaseDecision {
  action: 'dispatch';
  phase: DrainPhase;
  taskStatus: TaskStatus;
  stageConfig?: PipelineStageConfig;
  failedRounds?: number;
  reason: string;
}

export interface HaltPhaseDecision {
  action: 'halt';
  reason: HaltReason;
  taskStatus: TaskStatus;
  message: string;
  clarificationQuestions?: string[];
  failedRounds?: number;
}

export interface CompletePhaseDecision {
  action: 'complete';
  taskStatus: 'Done';
  message: string;
}

export type DrainDispatchDecision =
  DispatchPhaseDecision | HaltPhaseDecision | CompletePhaseDecision;

export interface StateMachineOptions {
  repoRoot?: string;
  maxReworkRounds?: number;
  pipeline?: PipelineRecord;
}
