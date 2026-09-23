import type { ConfidenceEvaluationResult, ConfidenceEvaluatorOptions } from './types.js';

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
