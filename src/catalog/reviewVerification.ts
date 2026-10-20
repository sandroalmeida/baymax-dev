import type { ReviewHistory, ReviewRound } from './types.js';

/** What the history needs of a review execution to find the round it wrote. */
export interface RecordedReview {
  startedAt: string;
  reviewVerdict: string | null;
  reviewConfidence: number | null;
  reviewVerification: string | null;
}

/** The verdict a round shows for each verdict a review execution records. */
const ROUND_VERDICT: Record<string, ReviewRound['verdict']> = {
  promoted: 'Promoted to QA',
  failed: 'Changes requested',
};

/**
 * Sets on each round of a review history the verification level of the review execution that
 * wrote it. The writeup holds no level; the execution does (M9.3·2). Oldest first, an execution
 * goes to the earliest round after the previous match whose confidence is its confidence and
 * whose verdict agrees with it. A round no execution wrote (a human approval, a review made
 * outside Baymax) gets none, and so does one whose execution recorded no level (a review from
 * before levels were kept), though it still takes its place in the order.
 */
export function attachReviewVerification(
  history: ReviewHistory,
  executions: readonly RecordedReview[],
): ReviewHistory {
  // The rounds in the order they were written: the parser's newest-first order, reversed.
  const fallbackDate = history.rounds.find((round) => round.date)?.date ?? '';
  const oldestFirst = [...history.rounds]
    .sort((a, b) => (b.date ?? fallbackDate).localeCompare(a.date ?? fallbackDate))
    .reverse();
  const reviews = executions
    .filter((execution) => execution.reviewVerdict && ROUND_VERDICT[execution.reviewVerdict])
    .slice()
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  const levels = new Map<ReviewRound, string>();
  let next = 0;
  for (const review of reviews) {
    const verdict = ROUND_VERDICT[review.reviewVerdict!];
    const found = oldestFirst.findIndex(
      (round, index) =>
        index >= next &&
        round.verdict === verdict &&
        round.confidence !== undefined &&
        round.confidence === review.reviewConfidence,
    );
    if (found < 0) continue;
    next = found + 1;
    if (review.reviewVerification) levels.set(oldestFirst[found]!, review.reviewVerification);
  }
  return {
    ...history,
    rounds: history.rounds.map((round) =>
      levels.has(round) ? { ...round, verification: levels.get(round) } : round,
    ),
  };
}
