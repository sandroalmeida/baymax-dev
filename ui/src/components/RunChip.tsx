import React, { useState } from 'react';
import { displayTaskId } from '../taskId.js';

export interface RunChipProps {
  /** The run's state as the daemon reports it; the chip shows only while it is under way. */
  state: 'running' | 'paused' | 'halted';
  /** The project that runs, by name (its ID when the registry does not know it). */
  projectName: string;
  /** True when the running project is not the one the owner has selected. */
  isElsewhere: boolean;
  taskId?: string | null;
  phase?: string | null;
  /** The halt holding the run, when it is halted. */
  haltMessage?: string | null;
  /** Why the run's next phase has not started: it waits for a home-lab slot. */
  waitingFor?: string | null;
  /** The running project's ID, so several chips can be told apart. */
  projectId?: string;
  busy?: boolean;
  /** Opens the running project's cockpit. */
  onOpen: () => void;
  onPause: () => void;
  onResume: () => void;
  onAbort: () => void;
}

const STATE_LABEL: Record<RunChipProps['state'], string> = {
  running: 'Running',
  paused: 'Paused',
  halted: 'Halted',
};

/**
 * A run under way, shown above every tab (one chip per running project): which project runs, its
 * task and phase, what it waits for, or the halt holding it. Its controls act on its own run
 * whichever project is selected.
 */
export function RunChip({
  state,
  projectName,
  isElsewhere,
  taskId,
  phase,
  haltMessage,
  waitingFor,
  projectId,
  busy = false,
  onOpen,
  onPause,
  onResume,
  onAbort,
}: RunChipProps): React.JSX.Element {
  // Abort ends the run: it takes a second click to confirm.
  const [confirmingAbort, setConfirmingAbort] = useState(false);
  const detail =
    state === 'halted'
      ? (haltMessage ?? 'Waiting for a resolution')
      : waitingFor
        ? waitingFor
        : [taskId ? displayTaskId(taskId) : null, phase].filter(Boolean).join(' · ') || 'Starting';
  return (
    <div
      className={`run-chip run-chip--${state}`}
      role="status"
      aria-label={`${STATE_LABEL[state]} queue run: ${projectName}`}
      data-testid="run-chip"
      data-project-id={projectId}
    >
      <button
        type="button"
        className="run-chip-open"
        data-testid="run-chip-open"
        onClick={onOpen}
        title={
          isElsewhere
            ? `Open ${projectName} in the cockpit`
            : 'Open the running queue in the cockpit'
        }
      >
        <span className="run-chip-state" data-testid="run-chip-state">
          {STATE_LABEL[state]}
        </span>
        <span className="run-chip-project" data-testid="run-chip-project">
          {projectName}
        </span>
        <span className="run-chip-detail" data-testid="run-chip-detail">
          {detail}
        </span>
      </button>
      <div className="run-chip-actions">
        {state === 'running' && (
          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            data-testid="run-chip-pause"
            disabled={busy}
            onClick={onPause}
          >
            Pause
          </button>
        )}
        {state === 'paused' && (
          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            data-testid="run-chip-resume"
            disabled={busy}
            onClick={onResume}
          >
            Resume
          </button>
        )}
        {state !== 'halted' && !confirmingAbort && (
          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            data-testid="run-chip-abort"
            disabled={busy}
            onClick={() => setConfirmingAbort(true)}
          >
            Abort
          </button>
        )}
        {state !== 'halted' && confirmingAbort && (
          <>
            <button
              type="button"
              className="baymax-btn baymax-btn--sm baymax-btn--danger"
              data-testid="run-chip-abort-confirm"
              disabled={busy}
              onClick={() => {
                setConfirmingAbort(false);
                onAbort();
              }}
            >
              Confirm abort
            </button>
            <button
              type="button"
              className="baymax-btn baymax-btn--sm"
              data-testid="run-chip-abort-cancel"
              onClick={() => setConfirmingAbort(false)}
            >
              Cancel
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export default RunChip;
