import React, { useState, useEffect, useRef } from 'react';
import { displayTaskId } from '../taskId.js';
import {
  NEW_SESSION_RETRY_LABEL,
  SESSION_LOST_TEXT,
  composeQuestionReply,
  isReplyHalt,
  replyUnavailableText,
  type ReplyAvailability,
} from '../replyAvailability.js';

export type HaltResolutionAction =
  'retry' | 'skip' | 'abort' | 'clarify' | 'approve' | 'reply' | 'add_budget' | 'extra_round';

/** Review halts the operator may approve past; mirrors the server's list. */
const APPROVABLE_HALT_REASONS = [
  'REWORK_CAP_EXCEEDED',
  'REVIEW_GATE_FAILED',
  'MISSING_CONFIDENCE_SCORE',
  'INVALID_CONFIDENCE_SCORE',
  'REVIEWED_CHANGE_DIFFERS',
  'ENVIRONMENT_LIMIT',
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
  /** On a halt on the budget limit: the limit, and what the task spent over all its runs. */
  budget?: { limitUsd: number; taskSpentUsd: number };
  /** What the agent said when its run ended, on a halt that follows a run that gave a report. */
  agentSummary?: string;
  /** What the agent asked the owner. A reply answers these; a Clarify does not. */
  agentQuestions?: string[];
  /** Heading of the report's newest review verdict, sent with halts that can be approved. */
  latestReview?: string;
  /** The harness execution the halt followed; unset when no agent ran for it. */
  executionId?: string;
  /** True when the run raised the halt from what the report shows, before any dispatch. */
  readFromReport?: boolean;
  foreignFiles?: string[];
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

export interface HaltModalProps {
  isOpen: boolean;
  haltData?: HaltModalData | null;
  isResolving?: boolean;
  /**
   * Resolves `false` when the server refused the action; the note and the reply are then kept
   * for another try.
   */
  onResolve?: (
    action: HaltResolutionAction,
    note?: string,
    answers?: string[],
    reply?: string,
  ) => Promise<boolean | void> | boolean | void;
  /**
   * Whether this halt can be answered in the agent's own session. Null or unset for a halt a
   * reply does not answer, and until the check is made: the modal then shows no field and no
   * notice.
   */
  reply?: ReplyAvailability | null;
  /** Opens the halted task's run details page. */
  onOpenRunDetails?: () => void;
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
    case 'REVIEWED_CHANGE_DIFFERS':
      return 'Changed After Review';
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
    case 'USAGE_LIMIT_REACHED':
      return 'Usage Limit Reached';
    case 'BUDGET_LIMIT_REACHED':
      return 'Budget Limit Reached';
    case 'ENVIRONMENT_LIMIT':
      return 'Environment Limit';
    // Raised by a daemon from before the task's own changes joined its bundle; a retry clears it.
    case 'UNDECLARED_TASK_CHANGES':
      return 'Undeclared Task Changes';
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
  reply = null,
  onOpenRunDetails,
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
  // The agent's questions are not clarifications: only a reply reaches the agent that asked them.
  const agentQuestions = (haltData?.agentQuestions ?? []).filter(
    (question) => question !== haltData?.agentSummary,
  );

  const canApprove = isApprovableHalt(haltData?.reason) && Boolean(haltData?.taskId);
  // At the round limit a retry halts again at once; one more round raises this task's limit.
  const canGrantRound = haltData?.reason === 'REWORK_CAP_EXCEEDED' && Boolean(haltData?.taskId);
  // Approving commits and pushes the work, so it takes a second, explicit click.
  const [confirmingApproval, setConfirmingApproval] = useState<boolean>(false);
  const hasNote = resolutionNote.trim().length > 0;

  // The reply is the next message of the agent's own session. Without that session a retry is
  // the way on, and it starts a new one.
  const [replyText, setReplyText] = useState<string>('');
  const [questionAnswers, setQuestionAnswers] = useState<string[]>([]);
  const sessionLost = haltData?.reason === 'SESSION_LOST';
  // A budget halt asks one question, so it shows nothing else to act on.
  const budget = haltData?.budget ?? null;
  const canReply = reply?.available === true && !budget;
  // No answer lifts an environment limit, so the reply here is the owner's waiver of the check.
  const environmentLimit = haltData?.reason === 'ENVIRONMENT_LIMIT';
  const replyUnavailable = reply && !reply.available && !budget ? reply : null;
  const retryStartsNewSession = sessionLost || replyUnavailable !== null;
  const answersQuestions = canReply && agentQuestions.length > 0;
  const composedReply = answersQuestions
    ? composeQuestionReply(agentQuestions, questionAnswers, replyText)
    : replyText.trim();
  const hasReply = composedReply.length > 0;
  const showRunDetailsLink =
    Boolean(onOpenRunDetails) &&
    Boolean(haltData?.taskId) &&
    (sessionLost || isReplyHalt(haltData?.reason));

  // A new halt never inherits the previous halt's answers, its note, its reply or a half-made
  // approval.
  useEffect(() => {
    setAnswers([]);
    setResolutionNote('');
    setReplyText('');
    setQuestionAnswers([]);
    setConfirmingApproval(false);
  }, [haltData]);
  const answeredCount = questions.filter(
    (_q, idx) => (answers[idx] ?? '').trim().length > 0,
  ).length;
  const answersComplete = questions.length > 0 && answeredCount === questions.length;
  // The run reads the report before any phase, so only answers move it on from here.
  const needsAnswers = haltData?.reason === 'NEEDS_CLARIFICATION';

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
        const note = resolutionNote.trim() || undefined;
        applied =
          action === 'reply'
            ? await onResolve(action, note, undefined, composedReply)
            : await onResolve(
                action,
                note,
                action === 'clarify'
                  ? questions.map((_q, idx) => (answers[idx] ?? '').trim())
                  : undefined,
              );
      }
    } finally {
      setInternalResolving(false);
      setConfirmingApproval(false);
      if (applied !== false) {
        setResolutionNote('');
        setReplyText('');
        setQuestionAnswers([]);
      }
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

          {/* The agent's own account of its run, beside Baymax's message. Each question takes its
              own answer where a reply can reach the agent's session. */}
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
                      {answersQuestions ? (
                        <>
                          <label
                            htmlFor={`halt-question-answer-${index}`}
                            className="halt-modal-question-label"
                          >
                            {question}
                          </label>
                          <textarea
                            id={`halt-question-answer-${index}`}
                            className="baymax-input halt-modal-answer-input"
                            data-testid={`halt-modal-question-answer-${index}`}
                            placeholder="Your answer"
                            value={questionAnswers[index] ?? ''}
                            onChange={(e) => {
                              const next = [...questionAnswers];
                              next[index] = e.target.value;
                              setQuestionAnswers(next);
                            }}
                            disabled={effectiveResolving}
                          />
                        </>
                      ) : (
                        question
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* The limit stopped the run: the operator raises it or takes the work elsewhere. */}
          {budget && (
            <div className="halt-modal-section" data-testid="halt-modal-budget">
              <h4 className="halt-modal-section-title">Budget limit reached</h4>
              <p className="halt-modal-reply-notice" data-testid="halt-modal-budget-spent">
                This run used its ${budget.limitUsd} limit. The task has spent $
                {budget.taskSpentUsd.toFixed(2)} across all its runs.
              </p>
              <p className="halt-modal-reply-notice">
                Stopping keeps all the work in the project folder, uncommitted. You can finish it
                outside Baymax, or start the queue again and Baymax continues it.
              </p>
            </div>
          )}

          {/* A lost session: nothing ran after it, and no reply can reach it. */}
          {sessionLost && (
            <p className="halt-modal-reply-notice" data-testid="halt-modal-session-lost">
              {SESSION_LOST_TEXT}
            </p>
          )}

          {/* A limit of where the review runs: it says so, and offers what does move it on. */}
          {environmentLimit && (
            <div className="halt-modal-section" data-testid="halt-modal-environment-limit">
              <h4 className="halt-modal-section-title">Nothing to answer here</h4>
              <p className="halt-modal-reply-notice">
                A required check could not run where this review runs. That is a limit of the
                environment, not a fault in the code, and no answer here can lift it: an unattended
                run has no way to show an approval. The ways on:
              </p>
              <ul className="halt-modal-question-list" data-testid="halt-modal-environment-ways">
                <li className="halt-modal-question-item">
                  <strong>Waive the check and review the rest:</strong>{' '}
                  {canReply
                    ? 'name the check in a reply. The agent scores everything else and records that you waived it.'
                    : 'name the check in the note and retry. A new review scores everything else and records that you waived it.'}
                </li>
                {canApprove && (
                  <li className="halt-modal-question-item">
                    <strong>Approve as is:</strong> your note is recorded in the report, and the
                    work is committed without a passing review.
                  </li>
                )}
                <li className="halt-modal-question-item">
                  <strong>Let the check run:</strong> change where the review stage runs, then
                  retry.
                </li>
              </ul>
            </div>
          )}

          {/* The owner's answer, sent as the next message of the agent's own session. */}
          {canReply && (
            <div className="halt-modal-section halt-modal-reply" data-testid="halt-modal-reply">
              <label htmlFor="halt-reply-input" className="halt-modal-section-title">
                {environmentLimit
                  ? 'Waive a check'
                  : answersQuestions
                    ? 'Anything else for the agent'
                    : 'Reply to the agent'}
              </label>
              <textarea
                id="halt-reply-input"
                className="baymax-input halt-modal-answer-input"
                data-testid="halt-modal-reply-input"
                placeholder={
                  environmentLimit
                    ? 'e.g. I waive the browser check. Review the rest and record the waiver.'
                    : answersQuestions
                      ? 'Optional. It is sent after your answers.'
                      : "Your answer. It is sent as the next message of the agent's own session."
                }
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                disabled={effectiveResolving}
              />
              {answersQuestions && (
                <p className="halt-modal-reply-notice" data-testid="halt-modal-answers-notice">
                  Your answers go to the agent's own session, each under its question. A question
                  you leave blank is sent as not answered.
                </p>
              )}
            </div>
          )}
          {replyUnavailable && (
            <p className="halt-modal-reply-notice" data-testid="halt-modal-reply-unavailable">
              {replyUnavailableText(replyUnavailable)}
            </p>
          )}
          {showRunDetailsLink && (
            <p className="halt-modal-run-details">
              <button
                type="button"
                className="baymax-btn baymax-btn--sm"
                data-testid="halt-modal-run-details-link"
                onClick={onOpenRunDetails}
                disabled={effectiveResolving}
              >
                Open run details
              </button>{' '}
              to read what the agent did{canReply ? ', or to reply from there' : ''}.
            </p>
          )}

          {/* Context Meta Pills */}
          <div className="halt-modal-meta-grid" data-testid="halt-modal-meta-grid">
            {haltData?.taskId && (
              <div className="halt-modal-meta-item" data-testid="halt-modal-task-meta">
                <span className="halt-modal-meta-label">Task</span>
                <strong className="halt-modal-meta-val">{displayTaskId(haltData.taskId)}</strong>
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
                    <label
                      htmlFor={`halt-clarification-answer-${idx}`}
                      className="halt-modal-question-label"
                    >
                      {q}
                    </label>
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

          {/* Another rework and review for a task stopped at its round limit */}
          {canGrantRound && (
            <div className="halt-modal-section" data-testid="halt-modal-extra-round">
              <h4 className="halt-modal-section-title">One more round</h4>
              <p className="halt-modal-approval-text">
                The agent reworks the task against the latest review, then a fresh review scores it.
                Your note, if you write one, goes to the agent. Only this task's limit goes up: the
                pipeline stays as it is. If that review fails too, the run halts here again and you
                can give it another round.
              </p>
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
                {environmentLimit
                  ? 'The review stopped before scoring, so this work has no passing review. '
                  : 'The work is finished and only the review outcome is holding it back. '}
                If you have checked it yourself, you can approve it as it is: Baymax records your
                approval in the report, moves the task to QA, then commits and pushes it and
                continues with the queue. A note giving your reason is required.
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

          {/* The note: a retry sends it to the agent; every other action only records it. */}
          {!budget && (
            <div className="halt-modal-section halt-modal-note-section">
              <label htmlFor="halt-resolution-note" className="halt-modal-note-label">
                {canGrantRound
                  ? 'Note (required to approve as is). One more round or a retry sends it to the agent:'
                  : canApprove
                    ? 'Note (required to approve as is). A retry sends it to the agent:'
                    : 'Note (Optional). A retry sends it to the agent; a skip or an abort only records it:'}
              </label>
              <input
                id="halt-resolution-note"
                type="text"
                className="baymax-input halt-modal-note-input"
                data-testid="halt-modal-note-input"
                placeholder="e.g. The spec is fixed now; read its Details section again"
                value={resolutionNote}
                onChange={(e) => setResolutionNote(e.target.value)}
                disabled={effectiveResolving}
              />
            </div>
          )}
        </div>

        {questions.length > 0 && !answersComplete && (
          <p className="halt-modal-answers-progress" data-testid="halt-modal-answers-progress">
            Answered {answeredCount} of {questions.length}. Submit Answers needs an answer to every
            question.
          </p>
        )}

        {needsAnswers && (
          <p className="halt-modal-answers-progress" data-testid="halt-modal-retry-hint">
            Submit Answers writes your answers into the report and resumes. Retry does not send
            them: it is for a report you edited by hand.
          </p>
        )}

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
              Approve {displayTaskId(haltData?.taskId ?? '')} as is? It will be committed and pushed
              without a passing review.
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
            {budget && (
              <>
                <button
                  type="button"
                  className="baymax-btn baymax-btn--secondary"
                  data-testid="halt-budget-stop-btn"
                  onClick={() => handleAction('abort')}
                  disabled={effectiveResolving}
                  title="End the run and leave the work uncommitted in the project folder"
                >
                  Stop and keep the work
                </button>
                <button
                  type="button"
                  className="baymax-btn baymax-btn--primary"
                  data-testid="halt-budget-add-btn"
                  onClick={() => handleAction('add_budget')}
                  disabled={effectiveResolving}
                  title="Continue this task with a higher limit"
                >
                  {effectiveResolving
                    ? 'Adding...'
                    : `Add $${budget.limitUsd} to this task's limit`}
                </button>
              </>
            )}

            {!budget && (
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
            )}

            {!budget && (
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
            )}

            {questions.length > 0 && (
              <button
                type="button"
                className="baymax-btn baymax-btn--primary"
                data-testid="halt-resolve-clarify-btn"
                onClick={() => handleAction('clarify')}
                disabled={effectiveResolving || !answersComplete}
                title={
                  answersComplete
                    ? 'Write the answers into the report and resume'
                    : 'Answer every question first'
                }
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

            {canReply && (
              <button
                type="button"
                className="baymax-btn baymax-btn--primary"
                data-testid="halt-resolve-reply-btn"
                onClick={() => handleAction('reply')}
                disabled={effectiveResolving || !hasReply}
                title={
                  hasReply
                    ? "Send the reply to the agent's own session"
                    : answersQuestions
                      ? 'Answer at least one question first'
                      : 'Write the reply first'
                }
              >
                {effectiveResolving ? 'Sending...' : 'Send reply'}
              </button>
            )}

            {canGrantRound && (
              <button
                type="button"
                className="baymax-btn baymax-btn--primary"
                data-testid="halt-resolve-extra-round-btn"
                onClick={() => handleAction('extra_round')}
                disabled={effectiveResolving}
                title="Raise this task's limit by one round: rework, then a fresh review"
              >
                {effectiveResolving ? 'Resuming...' : 'One more round'}
              </button>
            )}

            {!budget && (
              <button
                type="button"
                className={`baymax-btn ${needsAnswers || canGrantRound ? 'baymax-btn--secondary' : 'baymax-btn--primary'}`}
                data-testid="halt-resolve-retry-btn"
                onClick={() => handleAction('retry')}
                disabled={effectiveResolving}
                title={
                  needsAnswers
                    ? 'For a report you edited by hand; answers go through Submit Answers'
                    : canGrantRound
                      ? 'For a report you moved past rework by hand; at the limit it halts again'
                      : retryStartsNewSession
                        ? 'Start the phase again in a new session, without this conversation'
                        : 'Retry the halted task execution'
                }
              >
                {retryStartsNewSession ? NEW_SESSION_RETRY_LABEL : 'Retry Task'}
              </button>
            )}
          </div>
        </div>
      </div>
    </dialog>
  );
}

export default HaltModal;
