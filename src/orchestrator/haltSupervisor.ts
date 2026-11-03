import { EventEmitter } from 'node:events';
import { checkWorkingTreeCleanliness } from '../catalog/cleanliness.js';
import type { WorkingTreeCleanlinessOptions } from '../catalog/types.js';
import type { TerminalFrame, TerminalHaltPayload } from '../server/types.js';
import { DEFAULT_MAX_REWORK_ROUNDS } from './stateMachine.js';
import { requireRepositoryDirectory } from './repository.js';
import { agentHaltFields, type OutcomeReport } from './outcomeReport.js';
import type {
  HaltEvent,
  HaltEventPayload,
  HaltReason,
  HaltResolutionOptions,
  HaltResolutionResult,
  HaltSupervisorOptions,
  TaskStatus,
} from './types.js';

/**
 * HaltSupervisor detects halting conditions across the queue lifecycle:
 * - Review round limit reached (the pipeline's maxReviewRounds, 3 by default)
 * - Harness CLI crashes, non-zero exit codes, or unhandled exceptions
 * - Foreign uncommitted git conflicts or safety check failures
 *
 * It prevents subsequent queue advancement, preserves working tree data on disk,
 * and broadcasts task:halt and task:halted WebSocket frames with detailed error explanations.
 */
export class HaltSupervisor extends EventEmitter {
  private _isHalted: boolean = false;
  private _currentHalt?: HaltEvent;
  private _haltHistory: HaltEvent[] = [];
  private _workingDirectory?: string;
  private _maxReworkRounds: number;
  private _multiplexer?: {
    broadcast: <T = unknown>(frame: TerminalFrame<T>) => number;
  };

  constructor(options?: HaltSupervisorOptions) {
    super();
    this._workingDirectory = options?.workingDirectory;
    this._maxReworkRounds = options?.maxReworkRounds ?? DEFAULT_MAX_REWORK_ROUNDS;
    this._multiplexer = options?.multiplexer;
  }

  get isHalted(): boolean {
    return this._isHalted;
  }

  get currentHalt(): HaltEvent | undefined {
    return this._currentHalt;
  }

  get haltHistory(): HaltEvent[] {
    return [...this._haltHistory];
  }

  get workingDirectory(): string | undefined {
    return this._workingDirectory;
  }

  get maxReworkRounds(): number {
    return this._maxReworkRounds;
  }

  get hasMultiplexer(): boolean {
    return Boolean(this._multiplexer);
  }

  attachMultiplexer(multiplexer: {
    broadcast: <T = unknown>(frame: TerminalFrame<T>) => number;
  }): void {
    this._multiplexer = multiplexer;
  }

  /**
   * Triggers a hard halt, transitions state, stores the event, and broadcasts WebSocket frames.
   */
  triggerHalt(payload: HaltEventPayload): HaltEvent {
    // A halt restored from disk keeps the time it was first raised.
    const timestamp = payload.timestamp ?? new Date().toISOString();
    const haltEvent: HaltEvent = {
      ...payload,
      timestamp,
    };

    this._isHalted = true;
    this._currentHalt = haltEvent;
    this._haltHistory.push(haltEvent);

    if (this._multiplexer) {
      const dataPayload: TerminalHaltPayload = {
        reason: String(haltEvent.reason),
        message: haltEvent.message,
        taskId: haltEvent.taskId,
        processId: haltEvent.processId,
        timestamp: haltEvent.timestamp,
        error: haltEvent.error,
        exitCode: haltEvent.exitCode,
        failedRounds: haltEvent.failedRounds,
        maxReworkRounds: haltEvent.maxReworkRounds,
        clarificationQuestions: haltEvent.clarificationQuestions,
        agentSummary: haltEvent.agentSummary,
        agentQuestions: haltEvent.agentQuestions,
        foreignFiles: haltEvent.foreignFiles,
        metadata: haltEvent.metadata,
      };

      const run = runFields(haltEvent);

      // Broadcast canonical task:halt frame
      this._multiplexer.broadcast<TerminalHaltPayload>({
        type: 'task:halt',
        timestamp: haltEvent.timestamp,
        processId: haltEvent.processId,
        taskId: haltEvent.taskId,
        ...run,
        chunk: haltEvent.message,
        data: dataPayload,
      });

      // Broadcast task:halted frame for direct event subscribers
      this._multiplexer.broadcast<TerminalHaltPayload>({
        type: 'task:halted',
        timestamp: haltEvent.timestamp,
        processId: haltEvent.processId,
        taskId: haltEvent.taskId,
        ...run,
        chunk: haltEvent.message,
        data: dataPayload,
      });
    }

    this.emit('halt', haltEvent);
    return haltEvent;
  }

  /**
   * Evaluates phase runner or state machine decision results. If shouldHalt is true,
   * triggers a halt event and returns it.
   */
  evaluatePhaseResult(
    result: {
      shouldHalt?: boolean;
      haltReason?: HaltReason | string;
      error?: string;
      exitCode?: number;
      taskStatus?: TaskStatus;
      message?: string;
      clarificationQuestions?: string[];
      failedRounds?: number;
      outcomeReport?: OutcomeReport | null;
    },
    context?: { taskId?: string; processId?: string },
  ): HaltEvent | null {
    if (!result.shouldHalt) {
      return null;
    }

    const reason = result.haltReason ?? 'UNEXPECTED_STATUS';
    const message =
      result.message ??
      result.error ??
      `Queue halted due to ${reason}${result.taskStatus ? ` (status: ${result.taskStatus})` : ''}.`;

    return this.triggerHalt({
      taskId: context?.taskId,
      processId: context?.processId,
      reason,
      message,
      error: result.error,
      exitCode: result.exitCode,
      failedRounds: result.failedRounds,
      clarificationQuestions: result.clarificationQuestions,
      ...agentHaltFields(result.outcomeReport),
    });
  }

  /**
   * Evaluates whether rework iteration count has reached or exceeded the cap.
   * If exceeded, triggers a halt with REWORK_CAP_EXCEEDED.
   */
  checkReworkCap(
    failedRounds: number,
    maxRounds?: number,
    context?: { taskId?: string; processId?: string },
  ): boolean {
    const limit = maxRounds ?? this._maxReworkRounds;
    if (failedRounds >= limit) {
      this.triggerHalt({
        taskId: context?.taskId,
        processId: context?.processId,
        reason: 'REWORK_CAP_EXCEEDED',
        message: `Halted: Rework attempt cap exceeded (${failedRounds}/${limit} failed review rounds).`,
        failedRounds,
      });
      return true;
    }
    return false;
  }

  /**
   * Checks working tree cleanliness and detects foreign uncommitted files or conflicts.
   */
  async checkWorkingTreeCleanliness(
    options?: WorkingTreeCleanlinessOptions,
    context?: { taskId?: string; processId?: string },
  ): Promise<HaltEvent | null> {
    try {
      const repoRoot = requireRepositoryDirectory(
        options?.repoRoot ?? options?.cwd ?? this._workingDirectory,
      );
      const cleanlinessOptions: WorkingTreeCleanlinessOptions = {
        repoRoot,
        allowedPatterns: options?.allowedPatterns,
        cwd: repoRoot,
      };
      const res = await checkWorkingTreeCleanliness(cleanlinessOptions);
      if (!res.clean) {
        const foreignPaths = res.foreignFiles.map((f) => f.path);
        return this.triggerHalt({
          taskId: context?.taskId,
          processId: context?.processId,
          reason: 'FOREIGN_GIT_CONFLICT',
          message: `Halted: Foreign uncommitted files or conflicts detected in working tree: ${foreignPaths.join(', ')}`,
          foreignFiles: foreignPaths,
        });
      }
      return null;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return this.triggerHalt({
        taskId: context?.taskId,
        processId: context?.processId,
        reason: 'FOREIGN_GIT_CONFLICT',
        message: `Halted: Git working tree cleanliness check failed: ${errorMsg}`,
        error: errorMsg,
      });
    }
  }

  /**
   * Captures an unexpected CLI crash or thrown exception and triggers a halt
   * without mutating or destroying working tree files.
   */
  handleHarnessCrash(
    err: unknown,
    context?: { taskId?: string; processId?: string; exitCode?: number },
  ): HaltEvent {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const exitCode =
      context?.exitCode ??
      (typeof err === 'object' && err !== null && 'exitCode' in err
        ? Number((err as { exitCode: unknown }).exitCode)
        : 1);

    return this.triggerHalt({
      taskId: context?.taskId,
      processId: context?.processId,
      reason: 'HARNESS_EXECUTION_FAILED',
      message: `Harness execution failed: ${errorMsg}`,
      error: errorMsg,
      exitCode,
    });
  }

  /**
   * Resolves a halted state with an explicit developer action (retry, skip, abort).
   */
  resolve(options: HaltResolutionOptions): HaltResolutionResult {
    const timestamp = new Date().toISOString();
    const previousHalt = this._currentHalt;
    const taskId = options.taskId ?? previousHalt?.taskId;

    this._isHalted = false;
    this._currentHalt = undefined;

    let message = '';
    let frameType: string = 'task:resumed';

    switch (options.action) {
      case 'retry':
        message = `Halt resolved via retry${taskId ? ` for task ${taskId}` : ''}.${options.note ? ` Note: ${options.note}` : ''}`;
        frameType = 'task:resumed';
        break;
      case 'add_budget':
        message = `Budget limit raised${taskId ? ` for task ${taskId}` : ''}.`;
        frameType = 'task:resumed';
        break;
      case 'extra_round':
        message = `One more rework and review round granted${taskId ? ` for task ${taskId}` : ''}.${options.note ? ` Note: ${options.note}` : ''}`;
        frameType = 'task:resumed';
        break;
      case 'skip':
        message = `Halt resolved via skip${taskId ? ` for task ${taskId}` : ''}.${options.note ? ` Note: ${options.note}` : ''}`;
        frameType = 'task:skipped';
        break;
      case 'abort':
        message = `Queue execution aborted by developer.${options.note ? ` Note: ${options.note}` : ''}`;
        frameType = 'queue:aborted';
        break;
      case 'clarify':
        message = `Clarification recorded${taskId ? ` for task ${taskId}` : ''}; ${options.detail ?? 'execution resuming.'}${options.note ? ` Note: ${options.note}` : ''}`;
        frameType = 'task:resumed';
        break;
      case 'reply':
        message = `Reply sent to the agent's session${taskId ? ` for task ${taskId}` : ''}; execution resuming.${options.note ? ` Note: ${options.note}` : ''}`;
        frameType = 'task:resumed';
        break;
      case 'approve':
        message = `Approved as is by the operator${taskId ? ` for task ${taskId}` : ''}; proceeding to commit.${options.note ? ` Note: ${options.note}` : ''}`;
        frameType = 'task:resumed';
        break;
    }

    if (this._multiplexer) {
      this._multiplexer.broadcast({
        type: frameType,
        timestamp,
        taskId,
        ...runFields(previousHalt),
        ...runFields(options),
        chunk: message,
        data: {
          action: options.action,
          taskId,
          note: options.note,
          previousHalt,
          timestamp,
        },
      });
    }

    const result: HaltResolutionResult = {
      action: options.action,
      resolved: true,
      timestamp,
      taskId,
      note: options.note,
      previousHalt,
      message,
    };

    this.emit('resolve', result);
    this.emit(options.action, result);
    if (
      options.action === 'retry' ||
      options.action === 'extra_round' ||
      options.action === 'clarify' ||
      options.action === 'approve' ||
      options.action === 'reply'
    ) {
      this.emit('resume', result);
    }

    return result;
  }

  /**
   * Resumes the queue after manual resolution.
   */
  resume(): void {
    this._isHalted = false;
    this._currentHalt = undefined;
    this.emit('resume');
  }

  /**
   * Resets the supervisor state and clears halt history.
   */
  reset(): void {
    this._isHalted = false;
    this._currentHalt = undefined;
    this._haltHistory = [];
    this.emit('reset');
  }
}

/** The run a halt or resolution belongs to, for the frames about it; nothing when it names none. */
function runFields(halt: { projectId?: string; runId?: string } | undefined): {
  projectId?: string;
  runId?: string;
} {
  return {
    ...(halt?.projectId ? { projectId: halt.projectId } : {}),
    ...(halt?.runId ? { runId: halt.runId } : {}),
  };
}
