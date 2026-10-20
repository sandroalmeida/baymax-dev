import { describe, expect, it } from 'vitest';
import { attachReviewVerification, type RecordedReview } from '../src/catalog/index.js';
import type { ReviewHistory, ReviewRound } from '../src/catalog/types.js';

const round = (overrides: Partial<ReviewRound> & { round: number }): ReviewRound => ({
  verdict: 'Changes requested',
  rawHeading: `Round ${overrides.round}`,
  isBlocker: overrides.verdict === undefined || overrides.verdict === 'Changes requested',
  ...overrides,
});
const historyOf = (rounds: ReviewRound[]): ReviewHistory => ({
  rounds,
  totalRounds: rounds.length,
  failedRounds: rounds.filter((entry) => entry.isBlocker).length,
  isApproved: false,
  comments: [],
  inlineComments: [],
  generalComments: [],
});
const review = (
  startedAt: string,
  reviewVerdict: string | null,
  reviewConfidence: number | null,
  reviewVerification: string | null,
): RecordedReview => ({ startedAt, reviewVerdict, reviewConfidence, reviewVerification });

describe('the level of each review round (#M9.3·3)', () => {
  it('gives each round the level of the review execution that wrote it', () => {
    // The writeup's order: newest first, as review-report places its callouts.
    const history = historyOf([
      round({
        round: 1,
        date: '2026-10-19',
        confidence: 95,
        verdict: 'Promoted to QA',
        isBlocker: false,
      }),
      round({ round: 2, date: '2026-10-18', confidence: 82 }),
      round({ round: 3, date: '2026-10-17', confidence: 70 }),
    ]);
    const levels = attachReviewVerification(history, [
      review('2026-10-19T10:00:00Z', 'promoted', 95, 'live'),
      review('2026-10-17T10:00:00Z', 'failed', 70, 'ci-only'),
      review('2026-10-18T10:00:00Z', 'failed', 82, 'could-not-run'),
    ]).rounds.map((entry) => [entry.round, entry.verification]);
    expect(levels).toEqual([
      [1, 'live'],
      [2, 'could-not-run'],
      [3, 'ci-only'],
    ]);
  });

  it('gives none to a round no execution wrote, or whose execution recorded no level', () => {
    const history = historyOf([
      // A human approval: no score, no execution.
      round({ round: 1, date: '2026-10-20', verdict: 'Promoted to QA', isBlocker: false }),
      round({ round: 2, date: '2026-10-19', confidence: 88 }),
      // Reviewed outside Baymax: no execution with this score.
      round({ round: 3, date: '2026-10-18', confidence: 60 }),
    ]);
    const result = attachReviewVerification(history, [
      // From before levels were kept: it still takes its round.
      review('2026-10-19T10:00:00Z', 'failed', 88, null),
      // Another phase's record, and a review that left no verdict.
      review('2026-10-19T09:00:00Z', null, null, 'live'),
    ]);
    expect(result.rounds.map((entry) => entry.verification)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    // Nothing else of the history changes.
    expect({ ...result, rounds: [] }).toEqual({ ...history, rounds: [] });
  });

  it('never gives a human approval, which has no score, the level of a Baymax review', () => {
    // Oldest first: the owner approved as is, then Baymax passed the task at 94.
    const approval = {
      verdict: 'Promoted to QA',
      isBlocker: false,
      rawHeading: 'Review 2026-10-18 — human approval — Approved → QA',
    };
    const withPass = historyOf([
      round({
        round: 1,
        date: '2026-10-19',
        confidence: 94,
        verdict: 'Promoted to QA',
        isBlocker: false,
      }),
      round({ round: 2, date: '2026-10-18', ...approval }),
    ]);
    expect(
      attachReviewVerification(withPass, [
        review('2026-10-19T10:00:00Z', 'promoted', 94, 'ci-only'),
      ]).rounds.map((entry) => entry.verification),
    ).toEqual(['ci-only', undefined]);
    // Alone, beside a passing review whose score was not read: still none.
    const alone = historyOf([round({ round: 1, date: '2026-10-18', ...approval })]);
    expect(
      attachReviewVerification(alone, [
        review('2026-10-18T10:00:00Z', 'promoted', null, 'ci-only'),
      ]).rounds.map((entry) => entry.verification),
    ).toEqual([undefined]);
  });

  it('skips a round whose score no execution has: a review made outside Baymax', () => {
    // Oldest first: 60 was reviewed outside Baymax, then Baymax reviewed at 88.
    const history = historyOf([
      round({ round: 1, date: '2026-10-19', confidence: 88 }),
      round({ round: 2, date: '2026-10-18', confidence: 60 }),
    ]);
    const result = attachReviewVerification(history, [
      review('2026-10-19T10:00:00Z', 'failed', 88, 'live'),
    ]);
    expect(result.rounds.map((entry) => entry.verification)).toEqual(['live', undefined]);
  });

  it('lets an execution with no level take its round, so the next one lands on the next', () => {
    const history = historyOf([
      round({ round: 1, date: '2026-10-19', confidence: 80 }),
      round({ round: 2, date: '2026-10-18', confidence: 80 }),
    ]);
    const result = attachReviewVerification(history, [
      // From before levels were kept: it takes the older round and shows nothing on it.
      review('2026-10-18T10:00:00Z', 'failed', 80, null),
      review('2026-10-19T10:00:00Z', 'failed', 80, 'ci-only'),
    ]);
    expect(result.rounds.map((entry) => entry.verification)).toEqual(['ci-only', undefined]);
  });

  it('matches in order: the same score twice goes to each round once, never back in time', () => {
    const history = historyOf([
      round({ round: 1, date: '2026-10-19', confidence: 70 }),
      round({ round: 2, date: '2026-10-18', confidence: 70 }),
    ]);
    const result = attachReviewVerification(history, [
      review('2026-10-18T10:00:00Z', 'failed', 70, 'ci-only'),
      review('2026-10-19T10:00:00Z', 'failed', 70, 'live'),
    ]);
    expect(result.rounds.map((entry) => entry.verification)).toEqual(['live', 'ci-only']);
    // A verdict that disagrees with the round is not its execution.
    const promotedOnly = attachReviewVerification(history, [
      review('2026-10-18T10:00:00Z', 'promoted', 70, 'live'),
    ]);
    expect(promotedOnly.rounds.map((entry) => entry.verification)).toEqual([undefined, undefined]);
  });
});
