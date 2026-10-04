import type { DrainPhase, HarnessKind, TaskStatus } from '../types/index.js';
import type { PipelineRecord, PipelineStageConfig } from '../db/types.js';

export type { DrainPhase, HarnessKind, TaskStatus, PipelineRecord, PipelineStageConfig };

export type HaltReason =
  | 'REWORK_CAP_EXCEEDED'
  | 'BLOCKED_SELF_CHECK'
  | 'INTERRUPTED_IMPLEMENTATION'
  | 'NEEDS_CLARIFICATION'
  | 'UNEXPECTED_STATUS'
  | 'MISSING_TASK_FILE'
  | 'HARNESS_EXECUTION_FAILED'
  | 'STATUS_UNCHANGED'
  | 'UNAUTHORIZED_COMMITS_DETECTED'
  | 'REMOTE_DIVERGED'
  | 'DAEMON_STOPPED'
  | 'MISSING_CONFIDENCE_SCORE'
  | 'INVALID_CONFIDENCE_SCORE'
  | 'FOREIGN_GIT_CONFLICT'
  | 'FORBIDDEN_FILES_DETECTED'
  | 'VERIFICATION_TEST_FAILED'
  | 'BRANCH_MISMATCH'
  | 'NOTHING_TO_COMMIT'
  | 'GIT_COMMIT_FAILED'
  | 'GIT_PUSH_FAILED'
  | 'ENVIRONMENT_INTEGRITY_COMPROMISED'
  | 'REVIEW_GATE_FAILED';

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
  /** The review round limit the decision was made against (set on REWORK_CAP_EXCEEDED). */
  maxReworkRounds?: number;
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

export interface RefinementPhaseOptions {
  taskFilePath: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
}

export interface RefinementPhaseResult {
  success: boolean;
  taskStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  clarificationQuestions?: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: string;
}

export interface ImplementationPhaseOptions {
  taskFilePath: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  initialCommitSha?: string;
  skipGitCheck?: boolean;
}

export interface ImplementationPhaseResult {
  success: boolean;
  taskStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  initialCommitSha?: string;
  finalCommitSha?: string;
  uncommittedFilesCount?: number;
  error?: string;
}

export interface ReviewPhaseOptions {
  taskFilePath: string;
  writeupFilePath?: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  confidenceThreshold?: number;
}

export interface ReviewPhaseResult {
  success: boolean;
  taskStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  confidence?: number;
  verdict?: import('../catalog/types.js').ReviewVerdict | string;
  commentsCount?: number;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: string;
}

export interface ReworkPhaseOptions {
  taskFilePath: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  maxReworkRounds?: number;
  initialCommitSha?: string;
  skipGitCheck?: boolean;
}

export interface ReworkPhaseResult {
  success: boolean;
  taskStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  round?: number;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  initialCommitSha?: string;
  finalCommitSha?: string;
  error?: string;
}

export type ConfidenceEvaluationAction = 'promote' | 'rework' | 'halt';

export type ConfidenceEvaluationRouting = 'QA' | 'rework' | 'halt';

export type ConfidenceHaltReason = 'MISSING_CONFIDENCE_SCORE' | 'INVALID_CONFIDENCE_SCORE';

export interface ReportReviewGateResult {
  /**
   * True only when the report is at QA and its newest review is a passing score at or above the
   * threshold, or an operator approval the run recorded.
   */
  authorized: boolean;
  score: number | null;
  threshold: number;
  /** Heading text of the newest review verdict callout, when one exists. */
  latestReview?: string;
  haltReason?: ConfidenceHaltReason | 'REVIEW_GATE_FAILED';
  message: string;
}

export interface ConfidenceEvaluatorOptions {
  threshold?: number;
}

export interface ReportReviewGateOptions extends ConfidenceEvaluatorOptions {
  /**
   * True only when the run's own audit trail holds an operator `approve` resolution for this
   * task. A `human approval` verdict in the report counts for nothing without it.
   */
  humanApproved?: boolean;
}

export interface ConfidenceEvaluationResult {
  score: number | null;
  threshold: number;
  action: ConfidenceEvaluationAction;
  routing: ConfidenceEvaluationRouting;
  targetStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: ConfidenceHaltReason;
  message: string;
}

export interface HaltEventPayload {
  taskId?: string;
  processId?: string;
  reason: HaltReason | string;
  message: string;
  error?: string;
  exitCode?: number;
  failedRounds?: number;
  /** The review round limit a REWORK_CAP_EXCEEDED halt was raised against. */
  maxReworkRounds?: number;
  clarificationQuestions?: string[];
  /** Heading of the report's newest review verdict, on halts an operator may approve past. */
  latestReview?: string;
  foreignFiles?: string[];
  metadata?: Record<string, unknown>;
  /** Set only when re-raising a recorded halt; a new halt is stamped with the current time. */
  timestamp?: string;
}

export interface HaltEvent extends HaltEventPayload {
  timestamp: string;
}

export interface HaltSupervisorOptions {
  workingDirectory?: string;
  maxReworkRounds?: number;
  multiplexer?: {
    broadcast: <T = unknown>(frame: import('../server/types.js').TerminalFrame<T>) => number;
  };
}

export type HaltResolutionAction = 'retry' | 'skip' | 'abort' | 'clarify' | 'approve';

export interface HaltResolutionOptions {
  action: HaltResolutionAction;
  taskId?: string;
  note?: string;
  metadata?: Record<string, unknown>;
}

export interface HaltResolutionResult {
  action: HaltResolutionAction;
  resolved: boolean;
  timestamp: string;
  taskId?: string;
  note?: string;
  previousHalt?: HaltEvent;
  message?: string;
}

export type FinalizeHaltReason =
  | 'FORBIDDEN_FILES_DETECTED'
  | 'VERIFICATION_TEST_FAILED'
  | 'MISSING_TASK_SPEC'
  | 'MISSING_WRITEUP'
  | 'GIT_STATUS_FAILED'
  | 'BRANCH_MISMATCH'
  | 'NOTHING_TO_COMMIT'
  | 'GIT_COMMIT_FAILED'
  | 'GIT_PUSH_FAILED'
  | 'ENVIRONMENT_INTEGRITY_COMPROMISED'
  | 'UNEXPECTED_ERROR';

export interface FinalizeVerificationOptions {
  taskFilePath: string;
  writeupFilePath?: string;
  repoRoot?: string;
  workingDirectory?: string;
  forbiddenPatterns?: (string | RegExp)[];
  verifyCommand?: string;
  verifyArgs?: string[];
  verifyTimeoutMs?: number;
  skipVerifyTest?: boolean;
  stageConfig?: PipelineStageConfig;
  env?: NodeJS.ProcessEnv;
}

export interface FinalizeTestExecutionOutput {
  command: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface FinalizeVerificationResult {
  success: boolean;
  shouldHalt: boolean;
  haltReason?: FinalizeHaltReason;
  message: string;
  modifiedFiles: string[];
  forbiddenFiles: string[];
  missingFiles: string[];
  testOutput?: FinalizeTestExecutionOutput;
  durationMs: number;
}

export interface GitCommitAuthor {
  name?: string;
  email?: string;
}

export interface AtomicCommitAndPushOptions {
  workingDirectory?: string;
  repoRoot?: string;
  files?: string[];
  taskFilePath?: string;
  taskTitle?: string;
  taskType?: string;
  taskId?: string;
  commitMessage?: string;
  commitBody?: string;
  trailers?: Record<string, string>;
  author?: GitCommitAuthor;
  remote?: string;
  branch?: string;
  pushRetries?: number;
  pushRetryDelayMs?: number;
  /** Timeout for `git commit`, which also runs commit hooks. Defaults to minutes, not seconds. */
  commitTimeoutMs?: number;
  /** Timeout for each `git push` attempt. Defaults to minutes, not seconds. */
  pushTimeoutMs?: number;
  dryRun?: boolean;
  skipPush?: boolean;
  stageConfig?: PipelineStageConfig;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
}

export interface AtomicCommitAndPushResult {
  success: boolean;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  message: string;
  stagedFiles: string[];
  commitSha?: string;
  shortSha?: string;
  commitMessage?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  retriesAttempted: number;
  durationMs: number;
  error?: string;
}

export interface TaskCompletedEventPayload {
  taskId?: string;
  taskTitle?: string;
  taskFilePath: string;
  writeupFilePath?: string;
  catalogPath?: string;
  commitSha?: string;
  timestamp: string;
}

export interface PostPushDoneOptions {
  taskFilePath: string;
  catalogPath?: string;
  writeupFilePath?: string;
  taskId?: string;
  taskTitle?: string;
  commitMessage?: string;
  repoRoot?: string;
  workingDirectory?: string;
  skipCommit?: boolean;
  skipPush?: boolean;
  pushRetries?: number;
  pushRetryDelayMs?: number;
  commitTimeoutMs?: number;
  pushTimeoutMs?: number;
  onTaskCompleted?: (payload: TaskCompletedEventPayload) => void;
  multiplexer?: {
    broadcast: <T = unknown>(frame: import('../server/types.js').TerminalFrame<T>) => number;
  };
}

export interface PostPushDoneResult {
  success: boolean;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  message: string;
  taskId?: string;
  taskTitle?: string;
  taskFilePath: string;
  updatedFiles: string[];
  commitSha?: string;
  shortSha?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  /** Non-fatal document issues, e.g. no companion writeup or no catalog row for the task. */
  warnings?: string[];
  eventEmitted: boolean;
  durationMs: number;
  error?: string;
}
