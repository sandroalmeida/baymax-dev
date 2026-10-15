import React, { useState, useEffect } from 'react';
import { displayTaskId } from '../taskId.js';

export type CockpitLifecyclePhase =
  'refine' | 'implement' | 'review' | 'qa' | 'rework' | 'finalize';

export interface CockpitHeaderTask {
  id: string;
  title: string;
  milestoneTitle?: string;
  milestoneId?: string;
  assignedPipeline?: string;
  status?: string;
  type?: string;
  href?: string;
}

export type StageStepStatus = 'completed' | 'active' | 'pending';

export interface StageStepInfo {
  key: string;
  label: string;
  subLabel?: string;
  status: StageStepStatus;
  isRework?: boolean;
  round?: number;
}

export interface CockpitHeaderProps {
  activeTask?: CockpitHeaderTask | null;
  pipelinePresetName?: string;
  currentPhase?: CockpitLifecyclePhase;
  reworkRound?: number;
  isExecuting?: boolean;
  isPaused?: boolean;
  elapsedSeconds?: number;
  onSwitchToQueue?: () => void;
  /** Opens the active task's run details; the header offers no such button without it. */
  onOpenRunDetails?: () => void;
  className?: string;
}

/**
 * Format elapsed seconds into mm:ss or hh:mm:ss.
 */
export function formatDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');

  if (hours > 0) {
    const hh = String(hours).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/**
 * Compute the 4 standard progression steps (Refine -> Implement -> Review -> QA)
 * based on the active lifecycle phase and execution state.
 */
export function computeProgressionSteps(
  currentPhase: CockpitLifecyclePhase = 'refine',
  reworkRound: number = 0,
  isExecuting: boolean = false,
  isCompleted: boolean = false,
): StageStepInfo[] {
  if (isCompleted) {
    return [
      { key: 'refine', label: 'Refine', subLabel: 'Spec Ready', status: 'completed' },
      { key: 'implement', label: 'Implement', subLabel: 'Working Tree', status: 'completed' },
      { key: 'review', label: 'Review', subLabel: 'Peer Checked', status: 'completed' },
      { key: 'qa', label: 'QA', subLabel: 'Finalized', status: 'completed' },
    ];
  }

  const phaseOrderMap: Record<string, number> = {
    refine: 0,
    implement: 1,
    review: 2,
    rework: 2,
    qa: 3,
    finalize: 3,
  };

  const currentIdx = phaseOrderMap[currentPhase] ?? 0;

  return [
    {
      key: 'refine',
      label: 'Refine',
      subLabel:
        currentIdx > 0
          ? 'Spec Ready'
          : currentIdx === 0 && isExecuting
            ? 'Refining Spec'
            : 'Drafting',
      status: currentIdx > 0 ? 'completed' : currentIdx === 0 && isExecuting ? 'active' : 'pending',
    },
    {
      key: 'implement',
      label: 'Implement',
      subLabel:
        currentIdx > 1
          ? 'Changes Landed'
          : currentIdx === 1 && isExecuting
            ? 'Coding On Main'
            : 'Pending',
      status: currentIdx > 1 ? 'completed' : currentIdx === 1 && isExecuting ? 'active' : 'pending',
    },
    {
      key: 'review',
      label: currentPhase === 'rework' ? `Review (Rework R${reworkRound || 1})` : 'Review',
      subLabel:
        currentIdx > 2
          ? 'Approved (QA)'
          : currentIdx === 2 && isExecuting
            ? currentPhase === 'rework'
              ? 'Rework In Progress'
              : 'Max Effort Review'
            : 'Pending',
      status: currentIdx > 2 ? 'completed' : currentIdx === 2 && isExecuting ? 'active' : 'pending',
      isRework: currentPhase === 'rework',
      round: reworkRound,
    },
    {
      key: 'qa',
      label: 'QA',
      subLabel:
        currentIdx === 3 && isExecuting
          ? 'Finalizing Main'
          : currentIdx > 3
            ? 'Finalized'
            : 'Trunk Commit',
      status: currentIdx === 3 && isExecuting ? 'active' : currentIdx > 3 ? 'completed' : 'pending',
    },
  ];
}

export function CockpitHeader({
  activeTask = null,
  pipelinePresetName,
  currentPhase = 'refine',
  reworkRound = 0,
  isExecuting = false,
  isPaused = false,
  elapsedSeconds,
  onSwitchToQueue,
  onOpenRunDetails,
  className = '',
}: CockpitHeaderProps): React.JSX.Element {
  // Internal timer state for uncontrolled mode
  const [internalElapsed, setInternalElapsed] = useState<number>(0);

  // Reset internal timer when the active task changes
  useEffect(() => {
    setInternalElapsed(0);
  }, [activeTask?.id]);

  // Interval ticker when uncontrolled and actively executing
  useEffect(() => {
    if (elapsedSeconds !== undefined) {
      return;
    }
    if (!isExecuting || isPaused || !activeTask) {
      return;
    }

    const interval = setInterval(() => {
      setInternalElapsed((prev) => prev + 1);
    }, 1000);

    return () => clearInterval(interval);
  }, [elapsedSeconds, isExecuting, isPaused, activeTask]);

  const displaySeconds = elapsedSeconds !== undefined ? elapsedSeconds : internalElapsed;
  const isCompleted = !isExecuting && activeTask !== null && activeTask.status === 'Done';
  const steps = computeProgressionSteps(currentPhase, reworkRound, isExecuting, isCompleted);

  // Standby / Idle State
  if (!activeTask) {
    return (
      <header
        className={`cockpit-header cockpit-header--standby ${className}`.trim()}
        role="region"
        aria-label="Active task progression"
        data-testid="cockpit-header"
      >
        <div className="cockpit-standby-banner" data-testid="cockpit-header-standby">
          <div className="cockpit-standby-left">
            <span className="status-pill status-pill--idle">Standby</span>
            <div className="cockpit-standby-text">
              <h3 className="cockpit-standby-title">No task currently executing</h3>
              <p className="cockpit-standby-subtitle">
                The multi-harness engine is ready. Stage and dispatch tasks from the Execution Queue
                to begin serial progression.
              </p>
            </div>
          </div>
          {onSwitchToQueue && (
            <button
              type="button"
              className="baymax-btn baymax-btn--sm"
              onClick={onSwitchToQueue}
              data-testid="cockpit-open-queue-btn"
            >
              Open Execution Queue &rarr;
            </button>
          )}
        </div>
      </header>
    );
  }

  // Active / Paused / In-Flight Task State
  return (
    <header
      className={`cockpit-header cockpit-header--active ${
        isPaused ? 'cockpit-header--paused' : ''
      } ${className}`.trim()}
      role="region"
      aria-label="Active task progression"
      data-testid="cockpit-header"
    >
      {/* Top Section: Task Identity & Telemetry */}
      <div className="cockpit-header-top">
        <div className="cockpit-header-identity">
          <div className="cockpit-header-status-row">
            {isExecuting && !isPaused && (
              <span
                className="status-pill status-pill--running cockpit-executing-pill"
                data-testid="cockpit-status-running"
              >
                <span className="phase-pulse-dot" aria-hidden="true" />
                Running
              </span>
            )}
            {isExecuting && isPaused && (
              <span
                className="status-pill status-pill--paused cockpit-paused-pill"
                data-testid="cockpit-status-paused"
              >
                Paused
              </span>
            )}
            {!isExecuting && isCompleted && (
              <span
                className="status-pill status-pill--ready cockpit-completed-pill"
                data-testid="cockpit-status-completed"
              >
                Completed
              </span>
            )}
            {!isExecuting && !isCompleted && (
              <span className="status-pill status-pill--idle">Staged</span>
            )}

            <span className="cockpit-task-id" data-testid="cockpit-task-id">
              {displayTaskId(activeTask.id)}
            </span>

            {onOpenRunDetails && (
              <button
                type="button"
                className="baymax-btn baymax-btn--sm"
                onClick={onOpenRunDetails}
                data-testid="cockpit-open-runs-btn"
                aria-label={`Show runs of ${displayTaskId(activeTask.id)}`}
              >
                Runs
              </button>
            )}

            {activeTask.milestoneTitle && (
              <span className="cockpit-milestone-context" title={activeTask.milestoneTitle}>
                {activeTask.milestoneTitle}
              </span>
            )}
          </div>

          <h3 className="cockpit-task-title" data-testid="cockpit-task-title">
            {activeTask.title}
          </h3>
        </div>

        <div className="cockpit-header-telemetry">
          <div
            className="cockpit-pipeline-badge"
            data-testid="cockpit-pipeline-badge"
            title="Assigned execution pipeline preset"
          >
            <span className="cockpit-pipeline-label">Pipeline:</span>
            <strong className="cockpit-pipeline-name">
              {pipelinePresetName ?? activeTask.assignedPipeline ?? 'Unassigned'}
            </strong>
          </div>

          <div
            className="cockpit-timer"
            aria-live="polite"
            data-testid="cockpit-elapsed-timer"
            title={isPaused ? 'Runtime (Paused)' : 'Active Runtime'}
          >
            <span className="cockpit-timer-label">Runtime</span>
            <span
              className={`cockpit-timer-value ${isPaused ? 'cockpit-timer-value--paused' : ''}`}
              data-testid="cockpit-timer-display"
            >
              {formatDuration(displaySeconds)}
            </span>
          </div>
        </div>
      </div>

      {/* Bottom Section: Stage Progression Pills Track */}
      <div className="cockpit-progression-wrapper">
        <ol className="cockpit-stage-track" aria-label="Lifecycle stages">
          {steps.map((step, idx) => {
            const isLast = idx === steps.length - 1;
            return (
              <li
                key={step.key}
                className={`cockpit-stage-step cockpit-stage-step--${step.status} ${
                  step.isRework ? 'cockpit-stage-step--rework' : ''
                }`}
                aria-current={step.status === 'active' ? 'step' : undefined}
                data-testid={`stage-step-${step.key}`}
              >
                <div className="cockpit-stage-pill">
                  <span className="cockpit-stage-indicator" aria-hidden="true">
                    {step.status === 'completed' && <span className="stage-check">✓</span>}
                    {step.status === 'active' && <span className="phase-pulse-dot" />}
                    {step.status === 'pending' && <span className="stage-num">{idx + 1}</span>}
                  </span>

                  <div className="cockpit-stage-text">
                    <span className="cockpit-stage-label">{step.label}</span>
                    {step.subLabel && (
                      <span className="cockpit-stage-sublabel">{step.subLabel}</span>
                    )}
                  </div>
                </div>

                {!isLast && (
                  <div
                    className={`cockpit-stage-connector ${
                      step.status === 'completed' ? 'cockpit-stage-connector--done' : ''
                    }`}
                    aria-hidden="true"
                  />
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </header>
  );
}

export default CockpitHeader;
