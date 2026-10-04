import type {
  ConfidenceEvaluationResult,
  ConfidenceEvaluatorOptions,
  ReportReviewGateOptions,
  ReportReviewGateResult,
} from './types.js';
import { extractReviewVerdictHeadings } from './reviewHeadings.js';

export const DEFAULT_CONFIDENCE_THRESHOLD = 90;

/**
 * Pure evaluation function that takes a review confidence score and deterministically
 * decides whether to promote to QA, route to rework, or halt for manual inspection.
 */
export function evaluateConfidenceScore(
  rawScore: unknown,
  options?: ConfidenceEvaluatorOptions,
): ConfidenceEvaluationResult {
  const threshold = options?.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD;

  // Missing confidence score: undefined, null, or empty string
  if (rawScore === undefined || rawScore === null || rawScore === '') {
    return {
      score: null,
      threshold,
      action: 'halt',
      routing: 'halt',
      targetStatus: 'In Review',
      shouldHalt: true,
      haltReason: 'MISSING_CONFIDENCE_SCORE',
      message: 'Review confidence score is missing.',
    };
  }

  // Type and range check: must be a finite number between 0 and 100
  if (
    typeof rawScore !== 'number' ||
    !Number.isFinite(rawScore) ||
    Number.isNaN(rawScore) ||
    rawScore < 0 ||
    rawScore > 100
  ) {
    return {
      score: null,
      threshold,
      action: 'halt',
      routing: 'halt',
      targetStatus: 'In Review',
      shouldHalt: true,
      haltReason: 'INVALID_CONFIDENCE_SCORE',
      message: `Invalid confidence score: ${String(rawScore)}. Must be a finite number between 0 and 100.`,
    };
  }

  // Routing decision
  if (rawScore >= threshold) {
    return {
      score: rawScore,
      threshold,
      action: 'promote',
      routing: 'QA',
      targetStatus: 'QA',
      shouldHalt: false,
      message: `Confidence score ${rawScore} meets or exceeds threshold of ${threshold}: promoting to QA.`,
    };
  }

  return {
    score: rawScore,
    threshold,
    action: 'rework',
    routing: 'rework',
    targetStatus: 'In progress',
    shouldHalt: false,
    message: `Confidence score ${rawScore} is below threshold of ${threshold}: routing to rework.`,
  };
}

/**
 * Convenience evaluator for review history objects (from parseTaskReviewHistory)
 * or review phase results (from runReviewPhase).
 */
export function evaluateReviewConfidence(
  source: { latestConfidence?: number | null } | { confidence?: number | null } | null | undefined,
  options?: ConfidenceEvaluatorOptions,
): ConfidenceEvaluationResult {
  if (!source) {
    return evaluateConfidenceScore(undefined, options);
  }

  const confidence =
    'latestConfidence' in source
      ? source.latestConfidence
      : 'confidence' in source
        ? source.confidence
        : undefined;

  return evaluateConfidenceScore(confidence, options);
}

const STATUS_BADGE_REGEX =
  /<span>\s*<b>Status<\/b>\s*<span class="badge[^"]*">\s*([^<]+?)\s*<\/span>\s*<\/span>/i;

/**
 * The finalize gate. review-report injects each verdict callout near the top of the report,
 * so the first verdict heading in the report is the newest review. Only the report is read:
 * its path is already contained in the registered repository, and no writeup link is followed.
 */
export function evaluateReportReviewGate(
  reportHtml: string,
  options?: ReportReviewGateOptions,
): ReportReviewGateResult {
  const threshold = options?.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
  const deny = (
    haltReason: NonNullable<ReportReviewGateResult['haltReason']>,
    message: string,
    score: number | null = null,
    latestReview?: string,
  ): ReportReviewGateResult => ({
    authorized: false,
    score,
    threshold,
    latestReview,
    haltReason,
    message,
  });

  const status = reportHtml.match(STATUS_BADGE_REGEX)?.[1];
  if (status !== 'QA') {
    return deny('REVIEW_GATE_FAILED', `Report status is "${status ?? 'unknown'}", not QA.`);
  }

  // Newest first: review-report injects each verdict above the previous ones. Whatever its
  // spelling, only the newest heading is judged; an unparseable newest heading blocks.
  const newest = extractReviewVerdictHeadings(reportHtml)[0];
  if (!newest) {
    return deny('MISSING_CONFIDENCE_SCORE', 'Report is at QA but carries no review verdict.');
  }
  const latestReview = newest.text;

  // An operator approval carries no score; it counts only when the run recorded the action,
  // so a harness writing the same heading into the report cannot authorize its own commit.
  if (newest.humanApproval) {
    if (!options?.humanApproved) {
      return deny(
        'REVIEW_GATE_FAILED',
        `Latest review "${latestReview}" claims a human approval this run has no record of.`,
        null,
        latestReview,
      );
    }
    return {
      authorized: true,
      score: null,
      threshold,
      latestReview,
      message: `Latest review "${latestReview}" authorizes finalization by operator approval.`,
    };
  }

  const evaluation = evaluateConfidenceScore(newest.confidence, { threshold });
  if (evaluation.haltReason) {
    return deny(
      evaluation.haltReason,
      `Latest review "${latestReview}": ${evaluation.message}`,
      null,
      latestReview,
    );
  }
  if (evaluation.action !== 'promote') {
    return deny(
      'REVIEW_GATE_FAILED',
      `Latest review "${latestReview}" is below the ${threshold} threshold.`,
      evaluation.score,
      latestReview,
    );
  }
  if (!newest.promotesToQa) {
    return deny(
      'REVIEW_GATE_FAILED',
      `Latest review "${latestReview}" does not promote the report to QA.`,
      evaluation.score,
      latestReview,
    );
  }
  return {
    authorized: true,
    score: evaluation.score,
    threshold,
    latestReview,
    message: `Latest review "${latestReview}" authorizes finalization.`,
  };
}
