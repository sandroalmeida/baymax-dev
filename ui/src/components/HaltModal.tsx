import React, { useState, useEffect, useRef } from 'react';

export type HaltResolutionAction = 'retry' | 'skip' | 'abort' | 'clarify' | 'approve';

/** Review halts the operator may approve past; mirrors the server's list. */
const APPROVABLE_HALT_REASONS = [
  'REWORK_CAP_EXCEEDED',
  'REVIEW_GATE_FAILED',
  'MISSING_CONFIDENCE_SCORE',
  'INVALID_CONFIDENCE_SCORE',
];

export function isApprovableHalt(reason?: string): boolean {
  return APPROVABLE_HALT_REASONS.includes(reason ?? '');
}

export interface HaltModalData {
  taskId?: string;
  processId?: string;
  reason: string;
  message: string;
  error?: string;
  exitCode?: number;
  failedRounds?: number;
  maxReworkRounds?: number;
  clarificationQuestions?: string[];
  /** What the agent said when its run ended, on a halt that follows a run that gave a report. */
  agentSummary?: string;
  /** What the agent asked the owner. Shown as text: a Clarify does not answer these. */
  agentQuestions?: string[];
  /** Heading of the report's newest review verdict, sent with halts that can be approved. */
  latestReview?: string;
  foreignFiles?: string[];
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

export interface HaltModalProps {
  isOpen: boolean;
  haltData?: HaltModalData | null;
  isResolving?: boolean;
  /** Resolves `false` when the server refused the action; the note is then kept for a retry. */
  onResolve?: (
    action: HaltResolutionAction,
    note?: string,
    answers?: string[],
  ) => Promise<boolean | void> | boolean | void;
  /** Why the server refused the last resolution; the halt stays open while this is shown. */
  resolveError?: string | null;
  onClose?: () => void;
  className?: string;
}

/**
 * Format raw halt reason string into human-friendly badge label.
 */
export function formatHaltReasonLabel(reason?: string): string {
  if (!reason) return 'System Halt';
  switch (reason) {
    case 'REWORK_LIMIT_EXCEEDED':
    case 'REWORK_CAP_EXCEEDED':
      return 'Rework Cap Exceeded';
    case 'REVIEW_GATE_FAILED':
      return 'Review Gate Failed';
    case 'PROCESS_CRASH':
      return 'CLI Subprocess Crash';
    case 'NON_ZERO_EXIT':
      return 'Non-Zero Exit Code';
    case 'UNCAUGHT_EXCEPTION':
      return 'Uncaught Exception';
    case 'FOREIGN_MODIFICATIONS_DETECTED':
      return 'Working Tree Conflict';
    case 'SAFETY_CHECK_FAILED':
      return 'Safety Check Failed';
    case 'MANUAL_HALT':
      return 'Manual Emergency Stop';
    case 'CLARIFICATION_NEEDED':
      return 'Clarification Required';
    case 'SESSION_LOST':
      return 'Agent Session Lost';
    default:
      return reason.replace(/_/g, ' ');
  }
}

/**
 * HaltModal renders the modal dialog when task execution halts, displaying
 * failure diagnostics, rework rounds, and one-click resolution controls (Retry, Skip, Abort).
 */
export function HaltModal({
  isOpen,
  haltData,
  isResolving = false,
  onResolve,
  resolveError = null,
  onClose,
  className = '',
}: HaltModalProps): React.JSX.Element | null {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [resolutionNote, setResolutionNote] = useState<string>('');
  const [internalResolving, setInternalResolving] = useState<boolean>(false);
  // A clarification halt without a <!-- CLARIFY --> list (a review's "Needs human input") still
  // takes one free-text answer.
  const listedQuestions = haltData?.clarificationQuestions ?? [];
  const questions =
    listedQuestions.length > 0
      ? listedQuestions
      : haltData?.reason === 'NEEDS_CLARIFICATION'
        ? ['Answer for the report']
        : [];
  const [answers, setAnswers] = useState<string[]>([]);
  // What the agent said is shown once: Baymax's message for the agent's own halts already ends
  // with the summary, and an agent that asked without listing a question has it as its question.
  const agentSummary =
    haltData?.agentSummary && !haltData.message?.endsWith(haltData.agentSummary)
      ? haltData.agentSummary
      : undefined;
  // The agent's questions are shown, never turned into answer fields.
  const agentQuestions = (haltData?.agentQuestions ?? []).filter(
    (question) => question !== haltData?.agentSummary,
  );

  const canApprove = isApprovableHalt(haltData?.reason) && Boolean(haltData?.taskId);
  // Approving commits and pushes the work, so it takes a second, explicit click.
  const [confirmingApproval, setConfirmingApproval] = useState<boolean>(false);
  const hasNote = resolutionNote.trim().length > 0;

  // A new halt never inherits the previous halt's answers or a half-made approval.
  useEffect(() => {
    setAnswers([]);
    setConfirmingApproval(false);
  }, [haltData]);
  const answersComplete =
    questions.length > 0 && questions.every((_q, idx) => (answers[idx] ?? '').trim().length > 0);

  const effectiveResolving = isResolving || internalResolving;

  // Sync open state with native <dialog>
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isOpen) {
      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) {
          dialog.showModal();
        }
      } else {
        dialog.setAttribute('open', 'true');
      }
    } else {
      if (typeof dialog.close === 'function') {
        if (dialog.open) {
          dialog.close();
        }
      } else {
        dialog.removeAttribute('open');
      }
    }
  }, [isOpen]);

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

      if (!isInside && onClose) {
        onClose();
      }
    };

    dialog.addEventListener('click', handleBackdropClick);
    return () => {
      dialog.removeEventListener('click', handleBackdropClick);
    };
  }, [onClose]);

  const handleAction = async (action: HaltResolutionAction) => {
    if (effectiveResolving) return;

    setInternalResolving(true);
    let applied: boolean | void = true;
    try {
      if (onResolve) {
        applied = await onResolve(
          action,
          resolutionNote.trim() || undefined,
          action === 'clarify'
            ? questions.map((_q, idx) => (answers[idx] ?? '').trim())
            : undefined,
        );
      }
    } finally {
      setInternalResolving(false);
      setConfirmingApproval(false);
      if (applied !== false) setResolutionNote('');
    }
  };

  const reasonLabel = formatHaltReasonLabel(haltData?.reason);

  return (
    <dialog
      ref={dialogRef}
      closedby="any"
      className={`halt-modal-dialog ${className}`.trim()}
      aria-labelledby="halt-modal-title"
      aria-describedby="halt-modal-desc"
      data-testid="halt-modal-dialog"
    >
      <div className="halt-modal-container">
        {/* Modal Header */}
        <div className="halt-modal-header">
          <div className="halt-modal-title-row">
            <span className="halt-modal-danger-icon" aria-hidden="true">
              🛑
            </span>
            <div className="halt-modal-title-wrap">
              <h2 id="halt-modal-title" data-testid="halt-modal-title">
                Execution Halted
              </h2>
              <span className="status-pill status-pill--danger halt-modal-reason-pill">
                {reasonLabel}
              </span>
            </div>
          </div>
          {onClose && (
            <button
              type="button"
              className="halt-modal-close-btn"
              onClick={onClose}
              aria-label="Close dialog"
              data-testid="halt-modal-close-btn"
              disabled={effectiveResolving}
            >
              &times;
            </button>
          )}
        </div>

        {/* Modal Description & Summary */}
        <div className="halt-modal-body">
          <p id="halt-modal-desc" className="halt-modal-summary" data-testid="halt-modal-message">
            {haltData?.message ||
              'Execution was halted by the supervisor due to a failure condition.'}
          </p>

          {/* The agent's own account of its run, beside Baymax's message. Read-only. */}
          {(agentSummary || agentQuestions.length > 0) && (
            <div className="halt-modal-section" data-testid="halt-modal-agent-report">
              <h4 className="halt-modal-section-title">From the agent</h4>
              {agentSummary && (
                <p className="halt-modal-agent-summary" data-testid="halt-modal-agent-summary">
                  {agentSummary}
                </p>
              )}
              {agentQuestions.length > 0 && (
                <ul className="halt-modal-question-list" data-testid="halt-modal-agent-questions">
                  {agentQuestions.map((question, index) => (
                    <li key={index} className="halt-modal-question-item">
                      {question}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Context Meta Pills */}
          <div className="halt-modal-meta-grid" data-testid="halt-modal-meta-grid">
            {haltData?.taskId && (
              <div className="halt-modal-meta-item" data-testid="halt-modal-task-meta">
                <span className="halt-modal-meta-label">Task</span>
                <strong className="halt-modal-meta-val">{haltData.taskId}</strong>
              </div>
            )}
            {haltData?.reason && (
              <div className="halt-modal-meta-item" data-testid="halt-modal-reason-meta">
                <span className="halt-modal-meta-label">Reason Code</span>
                <code className="halt-modal-meta-code">{haltData.reason}</code>
              </div>
            )}
            {typeof haltData?.failedRounds === 'number' && (
              <div className="halt-modal-meta-item" data-testid="halt-modal-rounds-meta">
                <span className="halt-modal-meta-label">Rework Rounds</span>
                <strong className="halt-modal-meta-val">
                  {`${haltData.failedRounds} / ${haltData.maxReworkRounds ?? 3}`}
                </strong>
              </div>
            )}
            {typeof haltData?.exitCode === 'number' && (
              <div className="halt-modal-meta-item" data-testid="halt-modal-exit-meta">
                <span className="halt-modal-meta-label">Exit Code</span>
                <strong className="halt-modal-meta-val">{haltData.exitCode}</strong>
              </div>
            )}
            {haltData?.processId && (
              <div className="halt-modal-meta-item" data-testid="halt-modal-process-meta">
                <span className="halt-modal-meta-label">Process ID</span>
                <span className="halt-modal-meta-val">{haltData.processId}</span>
              </div>
            )}
          </div>

          {/* Error Diagnostics Card */}
          {haltData?.error && (
            <div className="halt-modal-section" data-testid="halt-modal-error-card">
              <h4 className="halt-modal-section-title">Diagnostic Trace</h4>
              <pre className="halt-modal-error-trace">
                <code>{haltData.error}</code>
              </pre>
            </div>
          )}

          {/* Clarification Questions */}
          {questions.length > 0 && (
            <div
              className="halt-modal-section halt-modal-clarifications"
              data-testid="halt-modal-clarifications"
            >
              <h4 className="halt-modal-section-title">Clarification Needed</h4>
              <ul className="halt-modal-question-list">
                {questions.map((q, idx) => (
                  <li key={idx} className="halt-modal-question-item">
                    <label htmlFor={`halt-clarification-answer-${idx}`}>{q}</label>
                    <textarea
                      id={`halt-clarification-answer-${idx}`}
                      className="baymax-input halt-modal-answer-input"
                      data-testid={`halt-modal-answer-${idx}`}
                      value={answers[idx] ?? ''}
                      onChange={(e) => {
                        const next = [...answers];
                        next[idx] = e.target.value;
                        setAnswers(next);
                      }}
                      disabled={effectiveResolving}
                    />
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Human approval of a review halt */}
          {canApprove && (
            <div
              className="halt-modal-section halt-modal-approval"
              data-testid="halt-modal-approval"
            >
              <h4 className="halt-modal-section-title">Approve as is</h4>
              {haltData?.latestReview && (
                <p className="halt-modal-approval-review" data-testid="halt-modal-latest-review">
                  <span className="halt-modal-meta-label">Latest review</span>
                  <strong>{haltData.latestReview}</strong>
                </p>
              )}
              <p className="halt-modal-approval-text">
                The work is finished and only the review outcome is holding it back. If you have
                checked it yourself, you can approve it as it is: Baymax records your approval in
                the report, moves the task to QA, then commits and pushes it and continues with the
                queue. A note giving your reason is required.
              </p>
            </div>
          )}

          {/* Foreign Modified Files */}
          {haltData?.foreignFiles && haltData.foreignFiles.length > 0 && (
            <div
              className="halt-modal-section halt-modal-foreign-files"
              data-testid="halt-modal-foreign-files"
            >
              <h4 className="halt-modal-section-title">Foreign Modified Files Detected</h4>
              <ul className="halt-modal-file-list">
                {haltData.foreignFiles.map((file, idx) => (
                  <li key={idx} className="halt-modal-file-item">
                    <code>{file}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Optional Resolution Note Input */}
          <div className="halt-modal-section halt-modal-note-section">
            <label htmlFor="halt-resolution-note" className="halt-modal-note-label">
              {canApprove
                ? 'Resolution Note (required to approve as is):'
                : 'Resolution Note or Instruction (Optional):'}
            </label>
            <input
              id="halt-resolution-note"
              type="text"
              className="baymax-input halt-modal-note-input"
              data-testid="halt-modal-note-input"
              placeholder="e.g. Fixed syntax error in spec, rerun with higher retry cap..."
              value={resolutionNote}
              onChange={(e) => setResolutionNote(e.target.value)}
              disabled={effectiveResolving}
            />
          </div>
        </div>

        {resolveError && (
          <p
            className="halt-modal-resolve-error"
            role="alert"
            data-testid="halt-modal-resolve-error"
          >
            {resolveError}
          </p>
        )}

        {confirmingApproval && (
          <div
            className="halt-modal-approval-confirm"
            role="alert"
            data-testid="halt-modal-approval-confirm"
          >
            <span>
              Approve {haltData?.taskId} as is? It will be committed and pushed without a passing
              review.
            </span>
            <div className="halt-modal-approval-confirm-actions">
              <button
                type="button"
                className="baymax-btn baymax-btn--secondary"
                data-testid="halt-approve-cancel-btn"
                onClick={() => setConfirmingApproval(false)}
                disabled={effectiveResolving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="baymax-btn baymax-btn--success"
                data-testid="halt-approve-confirm-btn"
                onClick={() => handleAction('approve')}
                disabled={effectiveResolving || !hasNote}
              >
                {effectiveResolving ? 'Approving...' : 'Confirm Approval'}
              </button>
            </div>
          </div>
        )}

        {/* Modal Actions Footer */}
        <div className="halt-modal-footer">
          <div className="halt-modal-actions-right">
            <button
              type="button"
              className="baymax-btn baymax-btn--danger"
              data-testid="halt-resolve-abort-btn"
              onClick={() => handleAction('abort')}
              disabled={effectiveResolving}
              title="Terminate execution and reset queue"
            >
              {effectiveResolving ? 'Resolving...' : 'Abort Run'}
            </button>

            <button
              type="button"
              className="baymax-btn baymax-btn--secondary"
              data-testid="halt-resolve-skip-btn"
              onClick={() => handleAction('skip')}
              disabled={effectiveResolving}
              title="Skip this task and proceed to next in queue"
            >
              Skip Task
            </button>

            {questions.length > 0 && (
              <button
                type="button"
                className="baymax-btn baymax-btn--primary"
                data-testid="halt-resolve-clarify-btn"
                onClick={() => handleAction('clarify')}
                disabled={effectiveResolving || !answersComplete}
                title="Write the answers into the report and resume"
              >
                Submit Answers
              </button>
            )}

            {canApprove && (
              <button
                type="button"
                className="baymax-btn baymax-btn--success"
                data-testid="halt-resolve-approve-btn"
                onClick={() => setConfirmingApproval(true)}
                disabled={effectiveResolving || !hasNote || confirmingApproval}
                title={
                  hasNote
                    ? 'Approve the work as it is, then commit and push it'
                    : 'Write a note giving your reason first'
                }
              >
                Approve as is
              </button>
            )}

            <button
              type="button"
              className="baymax-btn baymax-btn--primary"
              data-testid="halt-resolve-retry-btn"
              onClick={() => handleAction('retry')}
              disabled={effectiveResolving}
              title="Retry the halted task execution"
            >
              Retry Task
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

export default HaltModal;
