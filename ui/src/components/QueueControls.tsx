import { useState, useEffect, useMemo } from 'react';
import { displayTaskId } from '../taskId.js';
import type { QueuedTaskItem } from './QueueTable.js';

export type QueueExecutionState = 'idle' | 'running' | 'paused' | 'completed' | 'halted';

export interface QueueControlManagerOptions {
  state?: QueueExecutionState;
  totalTasks?: number;
  currentTaskIndex?: number;
  activeTask?: QueuedTaskItem | null;
  onStart?: () => void;
  /**
   * When set, Start only asks for a run: the manager's state stays put until the server confirms
   * the run and it is applied through `syncFromServer`.
   */
  onRequestStart?: () => void;
  /** Like `onRequestStart`: Pause and Resume only ask; the server's snapshot changes the state. */
  onRequestPause?: () => void;
  onRequestResume?: () => void;
  /** When set, resetting a halted queue asks the owner (which resolves the daemon halt) instead. */
  onRequestReset?: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onClear?: () => void;
  onComplete?: () => void;
  onHalt?: (reason?: string) => void;
}

/**
 * Pure TypeScript state machine encapsulating queue execution lifecycle,
 * active task progression, pause toggles, clear confirmation safeguards,
 * and subscriber change notifications decoupled from the React DOM.
 */
export class QueueControlManager {
  private state: QueueExecutionState = 'idle';
  private currentTaskIndex = 0;
  private totalTasks = 0;
  private activeTask: QueuedTaskItem | null = null;
  private isClearConfirmOpen = false;
  private haltReason: string | null = null;
  private onStart?: () => void;
  private onRequestStart?: () => void;
  private onRequestPause?: () => void;
  private onRequestResume?: () => void;
  private onRequestReset?: () => void;
  private onPause?: () => void;
  private onResume?: () => void;
  private onClear?: () => void;
  private onComplete?: () => void;
  private onHalt?: (reason?: string) => void;
  private listeners = new Set<() => void>();

  constructor(options: QueueControlManagerOptions = {}) {
    if (options.state) {
      this.state = options.state;
    }
    if (typeof options.totalTasks === 'number') {
      this.totalTasks = options.totalTasks;
    }
    if (typeof options.currentTaskIndex === 'number') {
      this.currentTaskIndex = options.currentTaskIndex;
    }
    if (options.activeTask !== undefined) {
      this.activeTask = options.activeTask;
    }
    this.onStart = options.onStart;
    this.onRequestStart = options.onRequestStart;
    this.onRequestPause = options.onRequestPause;
    this.onRequestResume = options.onRequestResume;
    this.onRequestReset = options.onRequestReset;
    this.onPause = options.onPause;
    this.onResume = options.onResume;
    this.onClear = options.onClear;
    this.onComplete = options.onComplete;
    this.onHalt = options.onHalt;
  }

  public getState(): QueueExecutionState {
    return this.state;
  }

  public getCurrentIndex(): number {
    return this.currentTaskIndex;
  }

  public getTotalTasks(): number {
    return this.totalTasks;
  }

  public getActiveTask(): QueuedTaskItem | null {
    return this.activeTask;
  }

  public isConfirmingClear(): boolean {
    return this.isClearConfirmOpen;
  }

  public updateOptions(options: Partial<QueueControlManagerOptions>): void {
    let hasChanged = false;

    if (options.onStart !== undefined) this.onStart = options.onStart;
    if (options.onRequestStart !== undefined) this.onRequestStart = options.onRequestStart;
    if (options.onRequestPause !== undefined) this.onRequestPause = options.onRequestPause;
    if (options.onRequestResume !== undefined) this.onRequestResume = options.onRequestResume;
    if (options.onRequestReset !== undefined) this.onRequestReset = options.onRequestReset;
    if (options.onPause !== undefined) this.onPause = options.onPause;
    if (options.onResume !== undefined) this.onResume = options.onResume;
    if (options.onClear !== undefined) this.onClear = options.onClear;
    if (options.onComplete !== undefined) this.onComplete = options.onComplete;
    if (options.onHalt !== undefined) this.onHalt = options.onHalt;

    if (typeof options.totalTasks === 'number' && options.totalTasks !== this.totalTasks) {
      this.totalTasks = options.totalTasks;
      if (this.totalTasks === 0 && (this.state === 'running' || this.state === 'paused')) {
        this.state = 'idle';
        this.currentTaskIndex = 0;
        this.activeTask = null;
      }
      hasChanged = true;
    }

    if (options.activeTask !== undefined && options.activeTask !== this.activeTask) {
      this.activeTask = options.activeTask;
      hasChanged = true;
    }

    if (hasChanged) {
      this.notifyListeners();
    }
  }

  public setTotalTasks(count: number): void {
    if (this.totalTasks === count) return;
    this.totalTasks = Math.max(0, count);
    if (this.totalTasks === 0 && (this.state === 'running' || this.state === 'paused')) {
      this.state = 'idle';
      this.currentTaskIndex = 0;
      this.activeTask = null;
    }
    this.notifyListeners();
  }

  public setActiveTask(task: QueuedTaskItem | null): void {
    this.activeTask = task;
    this.notifyListeners();
  }

  public start(): boolean {
    if (this.totalTasks === 0) return false;
    if (this.state === 'running') return false;
    if (this.onRequestStart) {
      this.isClearConfirmOpen = false;
      this.onRequestStart();
      return true;
    }

    if (this.state === 'completed') {
      this.currentTaskIndex = 0;
    }
    this.state = 'running';
    this.isClearConfirmOpen = false;
    this.notifyListeners();
    this.onStart?.();
    return true;
  }

  public pause(): boolean {
    if (this.state !== 'running') return false;
    if (this.onRequestPause) {
      this.onRequestPause();
      return true;
    }

    this.state = 'paused';
    this.notifyListeners();
    this.onPause?.();
    return true;
  }

  public resume(): boolean {
    if (this.state !== 'paused') return false;
    if (this.onRequestResume) {
      this.onRequestResume();
      return true;
    }

    this.state = 'running';
    this.notifyListeners();
    this.onResume?.();
    return true;
  }

  public advanceTask(nextTask?: QueuedTaskItem): boolean {
    if (this.state !== 'running') return false;

    if (this.currentTaskIndex + 1 >= this.totalTasks) {
      this.complete();
      return true;
    }

    this.currentTaskIndex += 1;
    this.activeTask = nextTask || null;
    this.notifyListeners();
    return true;
  }

  public complete(): void {
    this.state = 'completed';
    this.activeTask = null;
    this.notifyListeners();
    this.onComplete?.();
  }

  public halt(reason?: string): boolean {
    this.state = 'halted';
    this.haltReason = reason || 'Emergency halt triggered';
    this.notifyListeners();
    this.onHalt?.(this.haltReason);
    return true;
  }

  /** Mirrors the server run: its state, the active task's index, and that task. */
  public syncFromServer(
    state: QueueExecutionState,
    currentTaskIndex: number,
    activeTask: QueuedTaskItem | null,
  ): void {
    if (
      state === this.state &&
      currentTaskIndex === this.currentTaskIndex &&
      activeTask === this.activeTask
    ) {
      return;
    }
    this.state = state;
    this.currentTaskIndex = currentTaskIndex;
    this.activeTask = activeTask;
    this.notifyListeners();
  }

  public getHaltReason(): string | null {
    return this.haltReason;
  }

  public resetHalt(): void {
    this.haltReason = null;
    this.state = 'idle';
    this.notifyListeners();
  }

  /** The halted queue's Reset: routed to the owner when it resolves halts on the daemon. */
  public resetHalted(): void {
    if (this.onRequestReset) {
      this.onRequestReset();
      return;
    }
    this.reset();
  }

  public reset(): void {
    this.state = 'idle';
    this.currentTaskIndex = 0;
    this.activeTask = null;
    this.haltReason = null;
    this.isClearConfirmOpen = false;
    this.notifyListeners();
  }

  public requestClearConfirm(): boolean {
    if (this.state === 'running' || this.totalTasks === 0) return false;

    this.isClearConfirmOpen = true;
    this.notifyListeners();
    return true;
  }

  public cancelClearConfirm(): void {
    if (!this.isClearConfirmOpen) return;
    this.isClearConfirmOpen = false;
    this.notifyListeners();
  }

  public confirmClear(): boolean {
    this.isClearConfirmOpen = false;
    this.state = 'idle';
    this.currentTaskIndex = 0;
    this.totalTasks = 0;
    this.activeTask = null;
    this.notifyListeners();
    this.onClear?.();
    return true;
  }

  public onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export interface QueueControlsProps {
  items: QueuedTaskItem[];
  manager?: QueueControlManager;
  onStart?: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onClear?: () => void;
  onStageTasks?: () => void;
  activeTaskId?: string;
  /**
   * Why the daemon would refuse a start now (another run holds the repository, or the limit on
   * running projects is reached), in its own words: Start and Re-run stay disabled while it is set.
   */
  startBlockedReason?: string | null;
  className?: string;
}

export function QueueControls(props: QueueControlsProps) {
  const {
    items,
    manager: propManager,
    onStart,
    onPause,
    onResume,
    onClear,
    onStageTasks,
    activeTaskId,
    startBlockedReason,
    className,
  } = props;
  const blockedTitle = startBlockedReason || null;

  const internalManager = useMemo(
    () =>
      propManager ||
      new QueueControlManager({
        totalTasks: items.length,
        onStart,
        onPause,
        onResume,
        onClear,
      }),
    [propManager],
  );

  const manager = propManager || internalManager;

  const [, setTick] = useState(0);

  useEffect(() => {
    manager.updateOptions({
      totalTasks: items.length,
      onStart,
      onPause,
      onResume,
      onClear,
    });
  }, [manager, items.length, onStart, onPause, onResume, onClear]);

  useEffect(() => {
    const unsub = manager.onChange(() => {
      setTick((t) => t + 1);
    });
    return unsub;
  }, [manager]);

  const state = manager.getState();
  const currentIndex = manager.getCurrentIndex();
  const totalTasks = items.length;
  const isConfirming = manager.isConfirmingClear();

  const activeTask = useMemo(() => {
    if (activeTaskId) {
      return items.find((t) => t.id === activeTaskId) || null;
    }
    if (manager.getActiveTask()) {
      return manager.getActiveTask();
    }
    if (totalTasks > 0 && (state === 'running' || state === 'paused')) {
      return items[Math.min(currentIndex, totalTasks - 1)] || null;
    }
    return null;
  }, [items, activeTaskId, manager, currentIndex, totalTasks, state]);

  const isRunning = state === 'running';
  const isPaused = state === 'paused';
  const isCompleted = state === 'completed';
  const isHalted = state === 'halted';
  const isEmpty = totalTasks === 0;

  const currentTaskNum = totalTasks > 0 ? Math.min(currentIndex + 1, totalTasks) : 0;
  const progressPercent =
    totalTasks > 0
      ? isCompleted
        ? 100
        : Math.round(((isCompleted ? totalTasks : currentIndex) / totalTasks) * 100)
      : 0;

  return (
    <div
      className={`queue-controls-bar ${className || ''}`}
      role="toolbar"
      aria-label="Queue execution controls"
      data-testid="queue-controls-bar"
    >
      <div className="queue-controls-left">
        <div className="queue-status-indicator" aria-live="polite">
          {state === 'idle' && (
            <span className="badge badge--slate" data-testid="queue-status-badge">
              Idle
            </span>
          )}
          {isRunning && (
            <span
              className="badge badge--good queue-status-badge-running"
              data-testid="queue-status-badge"
            >
              <span className="queue-pulse-dot" aria-hidden="true" />
              Running
            </span>
          )}
          {isPaused && (
            <span className="badge badge--warn" data-testid="queue-status-badge">
              Paused
            </span>
          )}
          {isCompleted && (
            <span className="badge badge--good" data-testid="queue-status-badge">
              Completed
            </span>
          )}
          {isHalted && (
            <span className="badge badge--bad" data-testid="queue-status-badge">
              Halted
            </span>
          )}
        </div>

        <div className="queue-telemetry" data-testid="queue-telemetry">
          {isEmpty && (
            <span className="queue-telemetry-empty" data-testid="queue-telemetry-empty">
              Queue is empty — stage tasks from catalog to begin
            </span>
          )}

          {!isEmpty && (isRunning || isPaused) && (
            <div className="queue-telemetry-active" data-testid="queue-progress-info">
              <span className="queue-telemetry-label">
                {`Task ${currentTaskNum} of ${totalTasks}: `}
                <strong>
                  {activeTask?.title || displayTaskId(activeTask?.id ?? '') || 'Processing...'}
                </strong>
              </span>
              <div
                className="queue-progress-track"
                data-testid="queue-progress-track"
                role="progressbar"
                aria-valuenow={progressPercent}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="queue-progress-fill"
                  data-testid="queue-progress-fill"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>
          )}

          {!isEmpty && state === 'idle' && (
            <span className="queue-telemetry-idle" data-testid="queue-telemetry-idle">
              <strong>{totalTasks}</strong>
              {` task${totalTasks === 1 ? '' : 's'} staged for serial execution`}
            </span>
          )}

          {!isEmpty && isCompleted && (
            <span className="queue-telemetry-completed" data-testid="queue-telemetry-completed">
              {`All `}
              <strong>{totalTasks}</strong>
              {` task${totalTasks === 1 ? '' : 's'} completed`}
            </span>
          )}
        </div>
      </div>

      <div className="queue-controls-right">
        {isConfirming ? (
          <div
            className="queue-clear-confirm"
            data-testid="clear-confirm-dialog"
            role="alert"
            aria-label="Confirm clear queue"
          >
            <span className="queue-clear-confirm-text">
              {`Confirm clear all ${totalTasks} tasks?`}
            </span>
            <button
              type="button"
              className="baymax-btn baymax-btn--danger baymax-btn--sm"
              data-testid="confirm-clear-btn"
              onClick={() => manager.confirmClear()}
            >
              Confirm Clear
            </button>
            <button
              type="button"
              className="baymax-btn baymax-btn--secondary baymax-btn--sm"
              data-testid="cancel-clear-btn"
              onClick={() => manager.cancelClearConfirm()}
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="queue-controls-actions">
            {onStageTasks && (
              <button
                type="button"
                className="baymax-btn baymax-btn--secondary baymax-btn--sm"
                data-testid="queue-add-btn"
                onClick={onStageTasks}
                disabled={isRunning}
              >
                + Stage Task
              </button>
            )}

            <button
              type="button"
              className="baymax-btn baymax-btn--secondary baymax-btn--sm"
              data-testid="queue-clear-btn"
              onClick={() => manager.requestClearConfirm()}
              disabled={isEmpty || isRunning}
              title={
                isRunning
                  ? 'Cannot clear queue during active execution'
                  : isEmpty
                    ? 'Queue is empty'
                    : 'Clear all staged tasks'
              }
            >
              Clear Queue
            </button>

            {isRunning ? (
              <button
                type="button"
                className="baymax-btn baymax-btn--warn"
                data-testid="queue-pause-btn"
                onClick={() => manager.pause()}
              >
                ⏸ Pause After Current Phase
              </button>
            ) : isPaused ? (
              <button
                type="button"
                className="baymax-btn baymax-btn--primary"
                data-testid="queue-resume-btn"
                onClick={() => manager.resume()}
              >
                ▶ Resume Queue
              </button>
            ) : isHalted ? (
              <button
                type="button"
                className="baymax-btn baymax-btn--secondary"
                data-testid="queue-reset-halt-btn"
                onClick={() => manager.resetHalted()}
              >
                ↺ Reset Queue
              </button>
            ) : isCompleted ? (
              <button
                type="button"
                className="baymax-btn baymax-btn--secondary"
                data-testid="queue-restart-btn"
                onClick={() => manager.start()}
                disabled={Boolean(blockedTitle)}
                title={blockedTitle ?? undefined}
              >
                ↺ Re-run Queue
              </button>
            ) : (
              <button
                type="button"
                className="baymax-btn baymax-btn--primary"
                data-testid="queue-start-btn"
                onClick={() => manager.start()}
                disabled={isEmpty || Boolean(blockedTitle)}
                title={
                  blockedTitle ??
                  (isEmpty ? 'Stage tasks from catalog to run' : 'Start serial queue run')
                }
              >
                ▶ Start Queue Run
              </button>
            )}
          </div>
        )}
        {blockedTitle && (
          <p className="queue-start-blocked" data-testid="queue-start-blocked">
            {blockedTitle}
          </p>
        )}
      </div>
    </div>
  );
}
