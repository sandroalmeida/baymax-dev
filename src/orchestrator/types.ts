import type { DrainPhase, HarnessKind, TaskStatus } from '../types/index.js';
import type { PipelineRecord, PipelineStageConfig } from '../db/types.js';

export type { DrainPhase, HarnessKind, TaskStatus, PipelineRecord, PipelineStageConfig };

export type HaltReason =
  | 'REWORK_CAP_EXCEEDED'
  | 'BLOCKED_SELF_CHECK'
  | 'INTERRUPTED_IMPLEMENTATION'
  | 'BUDGET_LIMIT_REACHED'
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
  | 'REVIEW_GATE_FAILED'
  | 'NEEDS_OWNER_DECISION'
  | 'AGENT_HALTED'
  // A review stopped because its environment kept a required check from running.
  | 'ENVIRONMENT_LIMIT'
  | 'INVALID_OUTCOME_REPORT'
  | 'SESSION_LOST'
  // A harness failed because its account reached a usage limit; only that run halts.
  | 'USAGE_LIMIT_REACHED'
  // The tree to be committed is not the one the passing review (or the approval) judged.
  | 'REVIEWED_CHANGE_DIFFERS';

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
  /**
   * The failed review executions Baymax recorded for the task. A task's failed rounds are the
   * larger of this and the failed headings in its report; unset, only the headings count.
   */
  recordedFailedRounds?: () => number;
  /** Review rounds the owner granted the task past the limit, read at each decision; unset is 0. */
  extraReviewRounds?: () => number;
}

export interface RefinementPhaseOptions {
  taskFilePath: string;
  /** The note of the retry that starts this phase; it goes into the prompt. Unset otherwise. */
  operatorNote?: string;
  /** The key of the stage's skill, which the prompt names; unset runs the phase's built-in. */
  skill?: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  /**
   * Other local repositories the phase may read but never write: named in the prompt, and given to
   * the adapter, which grants read access where its harness can deny writes.
   */
  referenceRepositories?: readonly string[];
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  /**
   * The data directory the outcome schema file is kept under, for a CLI that reads it from a
   * file. Null when there is none; unset for the default Baymax directory.
   */
  outcomeSchemaDir?: string | null;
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
  /** The report the agent ended with; null when it gave none that holds, unset when no harness ran. */
  outcomeReport?: import('./outcomeReport.js').OutcomeReport | null;
}

export interface ReplyPhaseOptions {
  /** The phase of the execution the reply continues; the turn must leave that phase's badge. */
  phase: Exclude<DrainPhase, 'finalize'>;
  taskFilePath: string;
  /** The model, effort and sandbox the continued execution ran with, and its stage's parameters. */
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  /**
   * Other local repositories the phase may read but never write: named in the prompt, and given to
   * the adapter, which grants read access where its harness can deny writes.
   */
  referenceRepositories?: readonly string[];
  adapter: import('../supervisor/types.js').HarnessAdapter;
  /** The operator's reply: the session's next message. */
  message: string;
  /** The budget of this turn, when the operator raised it. */
  maxBudgetUsd?: number;
  /** The session the reply continues. There is no reply without one. */
  sessionId: string;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  outcomeSchemaDir?: string | null;
}

export type ReplyPhaseResult = RefinementPhaseResult;

export interface ImplementationPhaseOptions {
  taskFilePath: string;
  /** The note of the retry that starts this phase; it goes into the prompt. Unset otherwise. */
  operatorNote?: string;
  /** The key of the stage's skill, which the prompt names; unset runs the phase's built-in. */
  skill?: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  /**
   * Other local repositories the phase may read but never write: named in the prompt, and given to
   * the adapter, which grants read access where its harness can deny writes.
   */
  referenceRepositories?: readonly string[];
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  /**
   * The data directory the outcome schema file is kept under, for a CLI that reads it from a
   * file. Null when there is none; unset for the default Baymax directory.
   */
  outcomeSchemaDir?: string | null;
  initialCommitSha?: string;
  skipGitCheck?: boolean;
}

export interface ImplementationPhaseResult {
  success: boolean;
  taskStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  clarificationQuestions?: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  initialCommitSha?: string;
  finalCommitSha?: string;
  uncommittedFilesCount?: number;
  error?: string;
  /** The report the agent ended with; null when it gave none that holds, unset when no harness ran. */
  outcomeReport?: import('./outcomeReport.js').OutcomeReport | null;
}

export interface ReviewPhaseOptions {
  taskFilePath: string;
  /** The note of the retry that starts this phase; it goes into the prompt. Unset otherwise. */
  operatorNote?: string;
  /** The key of the stage's skill, which the prompt names; unset runs the phase's built-in. */
  skill?: string;
  writeupFilePath?: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  /**
   * Other local repositories the phase may read but never write: named in the prompt, and given to
   * the adapter, which grants read access where its harness can deny writes.
   */
  referenceRepositories?: readonly string[];
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  /**
   * The data directory the outcome schema file is kept under, for a CLI that reads it from a
   * file. Null when there is none; unset for the default Baymax directory.
   */
  outcomeSchemaDir?: string | null;
  confidenceThreshold?: number;
}

export interface ReviewPhaseResult {
  success: boolean;
  taskStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  clarificationQuestions?: string[];
  confidence?: number;
  verdict?: import('../catalog/types.js').ReviewVerdict | string;
  commentsCount?: number;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: string;
  /** The report the agent ended with; null when it gave none that holds, unset when no harness ran. */
  outcomeReport?: import('./outcomeReport.js').OutcomeReport | null;
}

export interface ReworkPhaseOptions {
  taskFilePath: string;
  /** The note of the retry that starts this phase; it goes into the prompt. Unset otherwise. */
  operatorNote?: string;
  /** The key of the stage's skill, which the prompt names; unset runs the phase's built-in. */
  skill?: string;
  stageConfig?: PipelineStageConfig;
  workingDirectory: string;
  /**
   * Other local repositories the phase may read but never write: named in the prompt, and given to
   * the adapter, which grants read access where its harness can deny writes.
   */
  referenceRepositories?: readonly string[];
  adapter?: import('../supervisor/types.js').HarnessAdapter;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  stateMachine?: import('./stateMachine.js').DrainStateMachine;
  /**
   * The data directory the outcome schema file is kept under, for a CLI that reads it from a
   * file. Null when there is none; unset for the default Baymax directory.
   */
  outcomeSchemaDir?: string | null;
  maxReworkRounds?: number;
  initialCommitSha?: string;
  skipGitCheck?: boolean;
}

export interface ReworkPhaseResult {
  success: boolean;
  taskStatus: TaskStatus;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  clarificationQuestions?: string[];
  round?: number;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  initialCommitSha?: string;
  finalCommitSha?: string;
  error?: string;
  /** The report the agent ended with; null when it gave none that holds, unset when no harness ran. */
  outcomeReport?: import('./outcomeReport.js').OutcomeReport | null;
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
  /** The summary the agent ended with, on a halt that follows a harness run that gave a report. */
  agentSummary?: string;
  /**
   * What the agent asked the owner. Not `clarificationQuestions`: those are answered in the
   * report file by a Clarify, which only a NEEDS_CLARIFICATION halt accepts.
   */
  agentQuestions?: string[];
  /** Heading of the report's newest review verdict, on halts an operator may approve past. */
  latestReview?: string;
  /**
   * The harness execution this halt followed. Unset when no agent ran for it: a halt read from
   * the report, one raised in finalize, or a phase that failed before its process started.
   */
  executionId?: string;
  /** True when the run raised the halt from what the report shows, before any dispatch. */
  readFromReport?: boolean;
  foreignFiles?: string[];
  metadata?: Record<string, unknown>;
  /** Set only when re-raising a recorded halt; a new halt is stamped with the current time. */
  timestamp?: string;
  /** The project of the run the halt holds. */
  projectId?: string;
  /** The run the halt holds. */
  runId?: string;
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

export type HaltResolutionAction =
  'retry' | 'skip' | 'abort' | 'clarify' | 'approve' | 'reply' | 'add_budget' | 'extra_round';

export interface HaltResolutionOptions {
  action: HaltResolutionAction;
  taskId?: string;
  note?: string;
  /** What a `clarify` does next, said in its message: the session it continues, or a new one. */
  detail?: string;
  metadata?: Record<string, unknown>;
  /** The run resolved; an abort of a running or paused run has no halt to take it from. */
  projectId?: string;
  runId?: string;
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
  /** Timeout for `git push`, which also runs pre-push hooks; a timeout is not retried. */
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
  /** When the Done step runs; the catalog's Last updated dates take its local date. */
  now?: Date;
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
