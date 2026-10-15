import React, { useState, useEffect, useRef } from 'react';
import { displayTaskId } from '../taskId.js';

export type EmergencyToastType = 'info' | 'warning' | 'danger' | 'success';

export interface EmergencyToast {
  id: string;
  type: EmergencyToastType;
  title: string;
  message: string;
  timestamp: string;
}

export function createEmergencyToast(
  type: EmergencyToastType,
  title: string,
  message: string,
): EmergencyToast {
  return {
    id: `toast-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    type,
    title,
    message,
    timestamp: new Date().toISOString(),
  };
}

export const EMERGENCY_HALT_REASONS = [
  'User emergency stop',
  'Infinite loop / runaway execution detected',
  'Suspected working tree corruption',
  'Model hallucination / invalid command loop',
  'Rate limit / downstream API exhaustion',
] as const;

export interface EmergencyControlsProps {
  isExecuting?: boolean;
  isPaused?: boolean;
  isHalted?: boolean;
  haltReason?: string | null;
  activeTaskId?: string | null;
  activeTaskTitle?: string | null;
  /** Each resolves `false` when the daemon refused; the toast then stays silent. */
  onPause?: () => void | boolean | Promise<void | boolean>;
  onResume?: () => void | boolean | Promise<void | boolean>;
  onHalt?: (reason?: string) => void | boolean | Promise<void | boolean>;
  onResetHalt?: () => void;
  onOpenHaltModal?: () => void;
  initialToasts?: EmergencyToast[];
  autoDismissMs?: number;
  onToast?: (toast: EmergencyToast) => void;
  className?: string;
}

/**
 * EmergencyControls renders the cockpit emergency pause, resume, and halt toolbar
 * with interactive confirmation safeguards and non-blocking toast notifications.
 */
export function EmergencyControls({
  isExecuting = false,
  isPaused = false,
  isHalted = false,
  haltReason = null,
  activeTaskId = null,
  activeTaskTitle = null,
  onPause,
  onResume,
  onHalt,
  onResetHalt,
  onOpenHaltModal,
  initialToasts,
  autoDismissMs = 4000,
  onToast,
  className = '',
}: EmergencyControlsProps): React.JSX.Element {
  const [toasts, setToasts] = useState<EmergencyToast[]>(() => initialToasts || []);
  const [selectedReason, setSelectedReason] = useState<string>(EMERGENCY_HALT_REASONS[0]);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const removeToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  const addToast = (type: EmergencyToastType, title: string, message: string) => {
    const toast = createEmergencyToast(type, title, message);
    setToasts((prev) => [...prev, toast]);
    onToast?.(toast);

    if (autoDismissMs > 0) {
      setTimeout(() => {
        removeToast(toast.id);
      }, autoDismissMs);
    }
  };

  // Fallback light-dismiss for browsers lacking closedby support
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleBackdropClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;

      const rect = dialog.getBoundingClientRect();
      const isInside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;

      if (!isInside) {
        dialog.close();
      }
    };

    dialog.addEventListener('click', handleBackdropClick);
    return () => {
      dialog.removeEventListener('click', handleBackdropClick);
    };
  }, []);

  // Toasts announce only what the daemon accepted; a refusal is reported by the caller instead.
  const handlePauseClick = async () => {
    if ((await onPause?.()) === false) return;
    addToast(
      'warning',
      'Pause Requested',
      'The run pauses after the current phase finishes; nothing is killed.',
    );
  };

  const handleResumeClick = async () => {
    if ((await onResume?.()) === false) return;
    addToast('success', 'Execution Resumed', 'Continuing active task execution and streaming.');
  };

  const handleHaltClick = () => {
    if (dialogRef.current) {
      if (typeof dialogRef.current.showModal === 'function') {
        dialogRef.current.showModal();
      } else {
        // Fallback for jsdom/server environments
        dialogRef.current.setAttribute('open', 'true');
      }
    }
  };

  const handleCancelHalt = () => {
    if (dialogRef.current) {
      if (typeof dialogRef.current.close === 'function') {
        dialogRef.current.close();
      } else {
        dialogRef.current.removeAttribute('open');
      }
    }
  };

  const handleConfirmHalt = async () => {
    if (dialogRef.current) {
      if (typeof dialogRef.current.close === 'function') {
        dialogRef.current.close();
      } else {
        dialogRef.current.removeAttribute('open');
      }
    }

    const reason = selectedReason;
    if ((await onHalt?.(reason)) === false) return;
    addToast(
      'danger',
      'Execution Halted',
      `Emergency halt dispatched: ${reason}. Process termination signal sent.`,
    );
  };

  return (
    <div
      className={`emergency-controls-container ${className}`.trim()}
      data-testid="emergency-controls-container"
    >
      {isHalted ? (
        <div
          className="emergency-controls emergency-controls--halted"
          data-testid="emergency-controls-halted"
          role="alert"
          aria-live="assertive"
        >
          <div className="emergency-controls-halted-info">
            <span className="status-pill status-pill--danger" data-testid="emergency-status-halted">
              🛑 EXECUTION HALTED
            </span>
            <span className="emergency-halt-reason" data-testid="emergency-halt-reason">
              <strong>Reason:</strong> {haltReason || 'Emergency halt dispatched by user.'}
            </span>
          </div>
          <div className="emergency-controls-halted-actions">
            {onOpenHaltModal && (
              <button
                type="button"
                className="baymax-btn baymax-btn--sm baymax-btn--primary"
                data-testid="emergency-open-resolve-modal-btn"
                onClick={onOpenHaltModal}
              >
                Resolve Halt &rarr;
              </button>
            )}
            {onResetHalt && (
              <button
                type="button"
                className="baymax-btn baymax-btn--sm baymax-btn--secondary"
                data-testid="emergency-reset-btn"
                onClick={onResetHalt}
              >
                ↺ Reset Queue State
              </button>
            )}
          </div>
        </div>
      ) : (
        <div
          className={`emergency-controls ${
            isPaused
              ? 'emergency-controls--paused'
              : isExecuting
                ? 'emergency-controls--active'
                : ''
          }`}
          data-testid="emergency-controls-bar"
          role="toolbar"
          aria-label="Emergency execution controls"
        >
          <div className="emergency-controls-left">
            {isExecuting && !isPaused && (
              <span
                className="status-pill status-pill--running"
                data-testid="emergency-pill-running"
              >
                <span className="phase-pulse-dot" aria-hidden="true" />
                Active Execution
              </span>
            )}
            {isPaused && (
              <span className="status-pill status-pill--paused" data-testid="emergency-pill-paused">
                Paused
              </span>
            )}
            {!isExecuting && !isPaused && (
              <span className="status-pill status-pill--idle" data-testid="emergency-pill-idle">
                Standby
              </span>
            )}

            {activeTaskId && (
              <span className="emergency-task-pill" data-testid="emergency-active-task-pill">
                Task: <strong>{displayTaskId(activeTaskId)}</strong>
              </span>
            )}
          </div>

          <div className="emergency-controls-right">
            {isExecuting && !isPaused ? (
              <button
                type="button"
                className="baymax-btn baymax-btn--warn emergency-btn-pause"
                data-testid="emergency-pause-btn"
                onClick={handlePauseClick}
                title="Pause active execution queue"
              >
                ⏸ Pause Execution
              </button>
            ) : isPaused ? (
              <button
                type="button"
                className="baymax-btn baymax-btn--primary emergency-btn-resume"
                data-testid="emergency-resume-btn"
                onClick={handleResumeClick}
                title="Resume paused execution queue"
              >
                ▶ Resume Execution
              </button>
            ) : (
              <button
                type="button"
                className="baymax-btn baymax-btn--secondary"
                data-testid="emergency-pause-disabled-btn"
                disabled
                title="Queue is not executing"
              >
                ⏸ Pause
              </button>
            )}

            <button
              type="button"
              className="baymax-btn baymax-btn--danger emergency-btn-halt"
              data-testid="emergency-halt-btn"
              onClick={handleHaltClick}
              disabled={!isExecuting && !isPaused}
              title={
                !isExecuting && !isPaused
                  ? 'No active execution to halt'
                  : 'Emergency Halt: Send termination signals (SIGINT -> SIGKILL) immediately'
              }
            >
              🛑 Halt Execution
            </button>
          </div>
        </div>
      )}

      {/* Modern Accessible Confirmation Dialog */}
      <dialog
        ref={dialogRef}
        closedby="any"
        className="emergency-halt-dialog"
        aria-labelledby="emergency-dialog-title"
        aria-describedby="emergency-dialog-desc"
        data-testid="emergency-halt-dialog"
      >
        <div className="emergency-dialog-content">
          <div className="emergency-dialog-header">
            <span className="emergency-dialog-icon" aria-hidden="true">
              ⚠️
            </span>
            <h3 id="emergency-dialog-title" data-testid="emergency-dialog-title">
              Confirm Emergency Halt
            </h3>
          </div>

          <p id="emergency-dialog-desc" className="emergency-dialog-desc">
            Are you sure you want to halt execution immediately? This will send termination signals
            (<code>SIGINT &rarr; SIGKILL</code>) to active agent subprocesses and freeze the
            execution queue.
          </p>

          {activeTaskId && (
            <div className="emergency-dialog-task-info" data-testid="emergency-dialog-task-info">
              <span>Target Task:</span> <strong>{displayTaskId(activeTaskId)}</strong>
              {activeTaskTitle && <span> — {activeTaskTitle}</span>}
            </div>
          )}

          <div className="emergency-dialog-field">
            <label htmlFor="emergency-reason-select" className="emergency-dialog-label">
              Halt Reason:
            </label>
            <select
              id="emergency-reason-select"
              className="baymax-select emergency-dialog-select"
              value={selectedReason}
              onChange={(e) => setSelectedReason(e.target.value)}
              data-testid="emergency-reason-select"
            >
              {EMERGENCY_HALT_REASONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <div className="emergency-dialog-actions">
            <button
              type="button"
              className="baymax-btn baymax-btn--secondary"
              data-testid="emergency-halt-cancel-btn"
              onClick={handleCancelHalt}
            >
              Cancel
            </button>
            <button
              type="button"
              className="baymax-btn baymax-btn--danger"
              data-testid="emergency-halt-confirm-btn"
              onClick={handleConfirmHalt}
            >
              Confirm &amp; Halt Immediately
            </button>
          </div>
        </div>
      </dialog>

      {/* Accessible Floating Toast Notifications */}
      <div
        className="emergency-toast-container"
        role="region"
        aria-label="Execution notifications"
        aria-live="polite"
        data-testid="emergency-toast-container"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`emergency-toast emergency-toast--${toast.type}`}
            data-testid={`emergency-toast-${toast.type}`}
            role="alert"
          >
            <span className="emergency-toast-icon" aria-hidden="true">
              {toast.type === 'danger'
                ? '🛑'
                : toast.type === 'warning'
                  ? '⏸'
                  : toast.type === 'success'
                    ? '✓'
                    : 'ℹ'}
            </span>
            <div className="emergency-toast-body">
              <div className="emergency-toast-title">{toast.title}</div>
              <div className="emergency-toast-message">{toast.message}</div>
            </div>
            <button
              type="button"
              className="emergency-toast-close"
              onClick={() => removeToast(toast.id)}
              aria-label="Dismiss notification"
              data-testid="emergency-toast-close"
            >
              &times;
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default EmergencyControls;
