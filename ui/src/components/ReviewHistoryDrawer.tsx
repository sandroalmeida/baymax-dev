import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { displayTaskId } from '../taskId.js';
import { isPassedVerdict, verificationBadge } from '../reviewVerification.js';
import type { CatalogDrawerTask } from './CatalogStagingDrawer.js';
import type { QueuedTaskItem } from './QueueTable.js';
import type { TaskIframeViewerTarget } from './TaskIframeViewer.js';

export type ReviewVerdict =
  'Approved -> QA' | 'Changes requested' | 'Shipped' | 'In progress' | 'Other';

export interface ReviewRound {
  round: number;
  date?: string;
  confidence?: number;
  verdict: ReviewVerdict | string;
  rawHeading: string;
  summary?: string;
  isBlocker: boolean;
  /** How the review that wrote this round verified the change; absent when none recorded it. */
  verification?: string;
  /** The review's verdict on each acceptance criterion (M9.4·1); absent for an older round. */
  criteria?: { text: string; verdict: 'met' | 'partly-met' | 'not-met'; evidence: string }[];
  /** Work the report did not ask for, as the review listed it; absent for an older round. */
  unrequested?: string[];
}

export type ReviewCommentType =
  'blocker' | 'nit' | 'praise' | 'resolved' | 'finding' | 'general' | 'comment';

export interface ReviewReply {
  author: string;
  content: string;
}

export interface ReviewComment {
  type: ReviewCommentType;
  author: string;
  location?: string;
  file?: string;
  line?: number;
  content: string;
  reply?: ReviewReply;
  resolved: boolean;
  findingTag?: 'SAME-CLASS' | 'ADJACENT' | 'COSMETIC' | string;
}

export interface ReviewHistory {
  rounds: ReviewRound[];
  totalRounds: number;
  failedRounds: number;
  latestConfidence?: number;
  latestVerdict?: ReviewVerdict | string;
  isApproved: boolean;
  comments: ReviewComment[];
  inlineComments: ReviewComment[];
  generalComments: ReviewComment[];
}

export interface ReviewHistoryDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  taskId?: string;
  taskTitle?: string;
  taskHref?: string;
  task?: CatalogDrawerTask | QueuedTaskItem | TaskIframeViewerTarget | null;
  history?: ReviewHistory | null;
  loading?: boolean;
  projectId?: string;
  /** The task's review round limit; 3 when not given. */
  maxReviewRounds?: number;
  className?: string;
}

/**
 * Maps numeric confidence score to color-coded badge class:
 * >= 90: green (badge--good), 75-89: amber (badge--warn), < 75: red (badge--bad).
 */
export function getConfidenceBadgeClass(confidence?: number): string {
  if (confidence === undefined || confidence === null || Number.isNaN(confidence)) {
    return 'badge--dark';
  }
  if (confidence >= 90) {
    return 'badge--good';
  }
  if (confidence >= 75) {
    return 'badge--warn';
  }
  return 'badge--bad';
}

/**
 * Maps verdict string to badge modifier class.
 */
export function getVerdictBadgeClass(verdict?: string, isBlocker?: boolean): string {
  if (isBlocker || /changes requested|failed|reject|blocker/i.test(verdict || '')) {
    return 'badge--bad';
  }
  if (/approved|qa|shipped|pass/i.test(verdict || '')) {
    return 'badge--good';
  }
  return 'badge--warn';
}

/**
 * Maps finding tag classification to styling class.
 */
export function getFindingTagClass(tag?: string): string {
  switch (tag?.toUpperCase()) {
    case 'SAME-CLASS':
      return 'review-finding-tag review-finding-tag--same-class';
    case 'ADJACENT':
      return 'review-finding-tag review-finding-tag--adjacent';
    case 'COSMETIC':
      return 'review-finding-tag review-finding-tag--cosmetic';
    default:
      return 'review-finding-tag';
  }
}

/**
 * Formats comment type into friendly label.
 */
function formatCommentType(type: ReviewCommentType): string {
  switch (type) {
    case 'blocker':
      return 'Blocker';
    case 'nit':
      return 'Nit';
    case 'praise':
      return 'Praise';
    case 'resolved':
      return 'Resolved';
    case 'finding':
      return 'Finding';
    case 'general':
      return 'Note';
    default:
      return 'Comment';
  }
}

/**
 * Slide-over drawer presenting the chronological audit trail of past review rounds,
 * confidence scores, and inline code review comments for the active or inspected task.
 */
export function ReviewHistoryDrawer({
  isOpen,
  onClose,
  taskId,
  taskTitle,
  task,
  history: explicitHistory,
  loading: explicitLoading = false,
  projectId,
  maxReviewRounds = 3,
  className = '',
}: ReviewHistoryDrawerProps): React.JSX.Element | null {
  const effectiveTaskId = task?.id || taskId || '';
  const effectiveTaskTitle = task?.title || taskTitle || '';

  const [fetchedHistory, setFetchedHistory] = useState<ReviewHistory | null>(null);
  const [isFetching, setIsFetching] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [filterTab, setFilterTab] = useState<'all' | 'rounds' | 'inline' | 'general'>('all');
  const [expandedComments, setExpandedComments] = useState<Set<number>>(new Set());

  // Fetch telemetry from server when explicit history is not provided. The request always names
  // the task's project: without one there is nothing to ask, rather than whichever is active.
  useEffect(() => {
    if (!isOpen || explicitHistory !== undefined || !effectiveTaskId || !projectId) {
      return;
    }

    let isMounted = true;
    setIsFetching(true);
    setFetchError(null);

    const controller = new AbortController();
    const queryParams = new URLSearchParams({ projectId });
    const url = `/api/tasks/${encodeURIComponent(effectiveTaskId)}/history?${queryParams.toString()}`;

    fetch(url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Failed to load review history: ${res.statusText}`);
        }
        return res.json();
      })
      .then((payload) => {
        if (isMounted) {
          setFetchedHistory(payload?.data?.history || null);
          setIsFetching(false);
        }
      })
      .catch((err) => {
        if (isMounted && err.name !== 'AbortError') {
          setFetchError(err.message || 'Error fetching review history');
          setIsFetching(false);
        }
      });

    return () => {
      isMounted = false;
      controller.abort();
    };
  }, [isOpen, explicitHistory, effectiveTaskId, projectId]);

  // Escape key closes drawer
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const activeHistory = explicitHistory !== undefined ? explicitHistory : fetchedHistory;
  const isLoading = explicitLoading || isFetching;

  const rounds = useMemo(() => activeHistory?.rounds || [], [activeHistory]);
  const comments = useMemo(() => activeHistory?.comments || [], [activeHistory]);
  const inlineComments = useMemo(() => activeHistory?.inlineComments || [], [activeHistory]);
  const generalComments = useMemo(() => activeHistory?.generalComments || [], [activeHistory]);

  const hasContent = useMemo(
    () =>
      rounds.length > 0 ||
      comments.length > 0 ||
      inlineComments.length > 0 ||
      generalComments.length > 0,
    [rounds, comments, inlineComments, generalComments],
  );

  const toggleComment = useCallback((idx: number) => {
    setExpandedComments((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) {
        next.delete(idx);
      } else {
        next.add(idx);
      }
      return next;
    });
  }, []);

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="review-history-drawer-backdrop"
      data-testid="review-history-backdrop"
      onClick={onClose}
    >
      <aside
        className={`review-history-drawer ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="review-history-title"
        data-testid="review-history-drawer"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drawer Header */}
        <header className="review-history-header" data-testid="review-history-header">
          <div className="review-history-header-info">
            <div className="review-history-eyebrow">
              <span className="review-history-pill">
                {displayTaskId(effectiveTaskId) || 'Task'}
              </span>
              <span>Review Audit Trail</span>
            </div>
            <h2
              id="review-history-title"
              className="review-history-title"
              title={effectiveTaskTitle}
            >
              {effectiveTaskTitle || 'Review History'}
            </h2>
          </div>
          <button
            type="button"
            className="review-history-close-btn"
            data-testid="review-history-close-btn"
            onClick={onClose}
            aria-label="Close review history drawer"
            title="Close drawer"
          >
            ✕
          </button>
        </header>

        {/* Audit Metrics Banner */}
        {activeHistory && (
          <div className="review-history-metrics-bar" data-testid="review-history-metrics">
            <div className="review-metric-item">
              <span className="review-metric-label">Rounds</span>
              <span className="review-metric-val" data-testid="metric-rounds-count">
                {activeHistory.totalRounds}
              </span>
            </div>

            <div className="review-metric-item">
              <span className="review-metric-label">Rework Cap</span>
              <span
                className={`review-metric-val ${activeHistory.failedRounds > 0 ? 'review-metric-val--warn' : ''}`}
                data-testid="metric-failed-rounds"
              >
                {`${activeHistory.failedRounds} / ${maxReviewRounds}`}
              </span>
            </div>

            {activeHistory.latestConfidence !== undefined && (
              <div className="review-metric-item">
                <span className="review-metric-label">Latest Confidence</span>
                <span
                  className={`badge ${getConfidenceBadgeClass(activeHistory.latestConfidence)}`}
                  data-testid="metric-latest-confidence"
                >
                  {`${activeHistory.latestConfidence}%`}
                </span>
              </div>
            )}

            {activeHistory.latestVerdict && (
              <div className="review-metric-item">
                <span className="review-metric-label">Status</span>
                <span
                  className={`badge ${getVerdictBadgeClass(activeHistory.latestVerdict)}`}
                  data-testid="metric-latest-verdict"
                >
                  {activeHistory.latestVerdict}
                </span>
              </div>
            )}
          </div>
        )}

        {/* View Filter Tabs */}
        {activeHistory && (
          <div className="review-history-tabs" data-testid="review-history-tabs">
            <button
              type="button"
              className={`review-tab-btn ${filterTab === 'all' ? 'review-tab-btn--active' : ''}`}
              onClick={() => setFilterTab('all')}
              data-testid="tab-all"
            >
              All ({rounds.length + comments.length})
            </button>
            <button
              type="button"
              className={`review-tab-btn ${filterTab === 'rounds' ? 'review-tab-btn--active' : ''}`}
              onClick={() => setFilterTab('rounds')}
              data-testid="tab-rounds"
            >
              Rounds ({rounds.length})
            </button>
            <button
              type="button"
              className={`review-tab-btn ${filterTab === 'inline' ? 'review-tab-btn--active' : ''}`}
              onClick={() => setFilterTab('inline')}
              data-testid="tab-inline"
            >
              Inline ({inlineComments.length})
            </button>
            <button
              type="button"
              className={`review-tab-btn ${filterTab === 'general' ? 'review-tab-btn--active' : ''}`}
              onClick={() => setFilterTab('general')}
              data-testid="tab-general"
            >
              Findings ({generalComments.length})
            </button>
          </div>
        )}

        {/* Drawer Scrollable Body */}
        <div className="review-history-body" data-testid="review-history-body">
          {isLoading ? (
            <div className="review-history-loading" data-testid="review-history-loading">
              <div className="review-history-spinner" aria-hidden="true" />
              <p>Loading review history from disk...</p>
            </div>
          ) : fetchError ? (
            <div className="review-history-error" data-testid="review-history-error">
              <p>Failed to retrieve review audit: {fetchError}</p>
            </div>
          ) : !activeHistory || !hasContent ? (
            <div className="review-history-empty" data-testid="review-history-empty">
              <span className="review-empty-icon" aria-hidden="true">
                📋
              </span>
              <h3>No Review Rounds Recorded</h3>
              <p>
                This task has not yet completed autonomous review rounds. Review rounds, confidence
                verdicts, and inline code comments will appear here as the review phase progresses.
              </p>
            </div>
          ) : (
            <>
              {/* Chronological Review Rounds Section */}
              {(filterTab === 'all' || filterTab === 'rounds') && rounds.length > 0 && (
                <section
                  className="review-section review-rounds-section"
                  data-testid="review-rounds-section"
                >
                  <h3 className="review-section-title">Review Rounds Timeline</h3>
                  <div className="review-rounds-timeline">
                    {rounds.map((round, idx) => {
                      const confClass = getConfidenceBadgeClass(round.confidence);
                      const verdictClass = getVerdictBadgeClass(round.verdict, round.isBlocker);
                      const verification = verificationBadge(
                        round.verification,
                        isPassedVerdict(round.verdict, round.isBlocker),
                      );

                      return (
                        <div
                          key={`round-${round.round || idx}`}
                          className="review-round-card"
                          data-testid={`review-round-${round.round || idx + 1}`}
                        >
                          <div className="review-round-card-header">
                            <div className="review-round-card-title-group">
                              <span className="review-round-pill">{`Round ${round.round}`}</span>
                              {round.date && (
                                <span className="review-round-date">{round.date}</span>
                              )}
                            </div>

                            <div className="review-round-badges">
                              {round.confidence !== undefined && (
                                <span
                                  className={`badge ${confClass}`}
                                  data-testid={`round-conf-${round.round}`}
                                >
                                  {`Confidence ${round.confidence}`}
                                </span>
                              )}
                              {round.criteria &&
                                round.criteria.length > 0 &&
                                (() => {
                                  const met = round.criteria.filter(
                                    (criterion) => criterion.verdict === 'met',
                                  ).length;
                                  const all = met === round.criteria.length;
                                  return (
                                    <span
                                      className={`badge ${all ? 'badge--good' : 'badge--warn'}`}
                                      data-testid={`round-criteria-${round.round}`}
                                      data-warning={all ? undefined : 'true'}
                                      title={
                                        all
                                          ? 'Every acceptance criterion met'
                                          : 'Not every acceptance criterion met'
                                      }
                                    >
                                      {`${all ? '' : '⚠ '}Criteria ${met} / ${round.criteria.length}`}
                                    </span>
                                  );
                                })()}
                              <span
                                className={`badge ${verdictClass}`}
                                data-testid={`round-verdict-${round.round}`}
                              >
                                {round.verdict}
                              </span>
                              {verification && (
                                <span
                                  className={`badge ${verification.className}`}
                                  data-testid={`round-verification-${round.round}`}
                                  data-warning={verification.warning ? 'true' : undefined}
                                  title={verification.title}
                                >
                                  {verification.warning
                                    ? `⚠ ${verification.label}`
                                    : verification.label}
                                </span>
                              )}
                            </div>
                          </div>

                          {round.summary && <p className="review-round-summary">{round.summary}</p>}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Inline Code Review Comments Section */}
              {(filterTab === 'all' || filterTab === 'inline') && inlineComments.length > 0 && (
                <section
                  className="review-section review-comments-section"
                  data-testid="review-inline-comments-section"
                >
                  <h3 className="review-section-title">
                    Inline Code Review Feedback ({inlineComments.length})
                  </h3>
                  <div className="review-comments-list">
                    {inlineComments.map((comment, idx) => {
                      const isExpanded = expandedComments.has(idx);

                      return (
                        <div
                          key={`inline-${idx}`}
                          className={`review-comment-card ${isExpanded ? 'review-comment-card--expanded' : ''}`}
                          data-testid={`inline-comment-${idx}`}
                        >
                          <div
                            className="review-comment-header"
                            onClick={() => toggleComment(idx)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => e.key === 'Enter' && toggleComment(idx)}
                            data-testid={`inline-comment-toggle-${idx}`}
                          >
                            <div className="review-comment-anchor">
                              <span className="review-comment-file-icon">📄</span>
                              <span className="review-comment-location">
                                {comment.location || comment.file || 'Code Line'}
                              </span>
                            </div>

                            <div className="review-comment-header-badges">
                              <span
                                className={`badge badge--sm ${
                                  comment.resolved ? 'badge--good' : 'badge--dark'
                                }`}
                              >
                                {comment.resolved ? 'Resolved' : formatCommentType(comment.type)}
                              </span>
                              <span className="review-comment-chevron">
                                {isExpanded ? '▼' : '▶'}
                              </span>
                            </div>
                          </div>

                          <div className="review-comment-body">
                            <p className="review-comment-content">{comment.content}</p>

                            {comment.reply && (
                              <div
                                className="review-comment-reply"
                                data-testid={`comment-reply-${idx}`}
                              >
                                <span className="review-reply-author">
                                  {`${comment.reply.author || 'Author'}:`}
                                </span>
                                <p className="review-reply-text">{comment.reply.content}</p>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* General Comments & Classification Findings Section */}
              {(filterTab === 'all' || filterTab === 'general') && generalComments.length > 0 && (
                <section
                  className="review-section review-findings-section"
                  data-testid="review-findings-section"
                >
                  <h3 className="review-section-title">
                    Findings &amp; General Notes ({generalComments.length})
                  </h3>
                  <div className="review-comments-list">
                    {generalComments.map((finding, idx) => {
                      const tagClass = getFindingTagClass(finding.findingTag);

                      return (
                        <div
                          key={`general-${idx}`}
                          className="review-finding-card"
                          data-testid={`finding-card-${idx}`}
                        >
                          <div className="review-finding-card-header">
                            {finding.findingTag && (
                              <span
                                className={tagClass}
                                data-testid={`finding-tag-${finding.findingTag}`}
                              >
                                {`[${finding.findingTag}]`}
                              </span>
                            )}
                            <span className="review-finding-author">{finding.author}</span>
                          </div>

                          <p className="review-finding-content">{finding.content}</p>

                          {finding.reply && (
                            <div className="review-comment-reply">
                              <span className="review-reply-author">
                                {finding.reply.author || 'Author'}:
                              </span>
                              <p className="review-reply-text">{finding.reply.content}</p>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

export default ReviewHistoryDrawer;
