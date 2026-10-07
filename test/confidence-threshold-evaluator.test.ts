import { describe, it, expect } from 'vitest';
import {
  evaluateReportReviewGate,
  evaluateConfidenceScore,
  evaluateReviewConfidence,
  DEFAULT_CONFIDENCE_THRESHOLD,
} from '../src/orchestrator/evaluator.js';
import { extractReviewVerdictHeadings } from '../src/orchestrator/reviewHeadings.js';
import { countFailedReviewRounds } from '../src/orchestrator/stateMachine.js';
import type { ReviewPhaseResult } from '../src/orchestrator/types.js';
import type { ReviewHistory } from '../src/catalog/types.js';

describe('Confidence Threshold Evaluator (M3.3·1)', () => {
  describe('Constants and Defaults', () => {
    it('defines default confidence threshold as 90', () => {
      expect(DEFAULT_CONFIDENCE_THRESHOLD).toBe(90);
    });
  });

  describe('Promotion Routing (Score >= 90)', () => {
    it('routes boundary score of 90 to QA with promotion action', () => {
      const res = evaluateConfidenceScore(90);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.targetStatus).toBe('QA');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(90);
      expect(res.threshold).toBe(90);
      expect(res.haltReason).toBeUndefined();
      expect(res.message).toContain('meets or exceeds threshold');
    });

    it('routes score of 95 to QA with promotion action', () => {
      const res = evaluateConfidenceScore(95);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.targetStatus).toBe('QA');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(95);
    });

    it('routes upper bound score of 100 to QA with promotion action', () => {
      const res = evaluateConfidenceScore(100);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.targetStatus).toBe('QA');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(100);
    });
  });

  describe('Rework Routing (Score < 90 and Score >= 0)', () => {
    it('routes fractional boundary score of 89.9 to rework', () => {
      const res = evaluateConfidenceScore(89.9);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(89.9);
      expect(res.threshold).toBe(90);
      expect(res.haltReason).toBeUndefined();
      expect(res.message).toContain('below threshold');
    });

    it('routes integer boundary score of 89 to rework', () => {
      const res = evaluateConfidenceScore(89);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(89);
    });

    it('routes mid-range score of 75 to rework', () => {
      const res = evaluateConfidenceScore(75);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(75);
    });

    it('routes lower bound score of 0 to rework', () => {
      const res = evaluateConfidenceScore(0);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.targetStatus).toBe('In progress');
      expect(res.shouldHalt).toBe(false);
      expect(res.score).toBe(0);
    });
  });

  describe('Invalid Score Detection (haltReason = INVALID_CONFIDENCE_SCORE)', () => {
    it('halts on NaN', () => {
      const res = evaluateConfidenceScore(NaN);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
      expect(res.score).toBeNull();
      expect(res.message).toContain('Invalid confidence score');
    });

    it('halts on negative score', () => {
      const res = evaluateConfidenceScore(-1);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on score exceeding 100', () => {
      const res = evaluateConfidenceScore(101);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on Infinity and -Infinity', () => {
      const posInf = evaluateConfidenceScore(Infinity);
      expect(posInf.action).toBe('halt');
      expect(posInf.haltReason).toBe('INVALID_CONFIDENCE_SCORE');

      const negInf = evaluateConfidenceScore(-Infinity);
      expect(negInf.action).toBe('halt');
      expect(negInf.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on string types', () => {
      const res = evaluateConfidenceScore('90');
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on boolean types', () => {
      const res = evaluateConfidenceScore(true);
      expect(res.action).toBe('halt');
      expect(res.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });

    it('halts on object or array types', () => {
      const resObj = evaluateConfidenceScore({ confidence: 95 });
      expect(resObj.action).toBe('halt');
      expect(resObj.haltReason).toBe('INVALID_CONFIDENCE_SCORE');

      const resArr = evaluateConfidenceScore([95]);
      expect(resArr.action).toBe('halt');
      expect(resArr.haltReason).toBe('INVALID_CONFIDENCE_SCORE');
    });
  });

  describe('Missing Score Detection (haltReason = MISSING_CONFIDENCE_SCORE)', () => {
    it('halts on undefined', () => {
      const res = evaluateConfidenceScore(undefined);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(res.score).toBeNull();
      expect(res.message).toBe('Review confidence score is missing.');
    });

    it('halts on null', () => {
      const res = evaluateConfidenceScore(null);
      expect(res.action).toBe('halt');
      expect(res.routing).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(res.score).toBeNull();
    });

    it('halts on empty string', () => {
      const res = evaluateConfidenceScore('');
      expect(res.action).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
    });
  });

  describe('Custom Threshold Support', () => {
    it('adheres to custom lower threshold (e.g. 85)', () => {
      const options = { threshold: 85 };

      const pass = evaluateConfidenceScore(85, options);
      expect(pass.action).toBe('promote');
      expect(pass.routing).toBe('QA');
      expect(pass.threshold).toBe(85);

      const fail = evaluateConfidenceScore(84.9, options);
      expect(fail.action).toBe('rework');
      expect(fail.routing).toBe('rework');
      expect(fail.threshold).toBe(85);
    });

    it('adheres to custom higher threshold (e.g. 95)', () => {
      const options = { threshold: 95 };

      const fail = evaluateConfidenceScore(94, options);
      expect(fail.action).toBe('rework');
      expect(fail.routing).toBe('rework');
      expect(fail.threshold).toBe(95);

      const pass = evaluateConfidenceScore(95, options);
      expect(pass.action).toBe('promote');
      expect(pass.routing).toBe('QA');
      expect(pass.threshold).toBe(95);
    });
  });

  describe('Review Source Evaluation (evaluateReviewConfidence)', () => {
    it('evaluates review history object with passing score', () => {
      const history: Partial<ReviewHistory> = {
        latestConfidence: 92,
        latestVerdict: 'Promoted to QA',
      };
      const res = evaluateReviewConfidence(history);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.score).toBe(92);
    });

    it('evaluates review history object with failing score', () => {
      const history: Partial<ReviewHistory> = {
        latestConfidence: 80,
        latestVerdict: 'Changes requested',
      };
      const res = evaluateReviewConfidence(history);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.score).toBe(80);
    });

    it('evaluates review phase result with passing score', () => {
      const result: Partial<ReviewPhaseResult> = {
        success: true,
        confidence: 100,
        taskStatus: 'QA',
      };
      const res = evaluateReviewConfidence(result);
      expect(res.action).toBe('promote');
      expect(res.routing).toBe('QA');
      expect(res.score).toBe(100);
    });

    it('evaluates review phase result with rework score', () => {
      const result: Partial<ReviewPhaseResult> = {
        success: true,
        confidence: 65,
        taskStatus: 'In progress',
      };
      const res = evaluateReviewConfidence(result);
      expect(res.action).toBe('rework');
      expect(res.routing).toBe('rework');
      expect(res.score).toBe(65);
    });

    it('halts with MISSING_CONFIDENCE_SCORE when review source has null or undefined confidence', () => {
      const history: Partial<ReviewHistory> = {
        latestConfidence: undefined,
      };
      const res = evaluateReviewConfidence(history);
      expect(res.action).toBe('halt');
      expect(res.shouldHalt).toBe(true);
      expect(res.haltReason).toBe('MISSING_CONFIDENCE_SCORE');

      const runtimeNull = evaluateReviewConfidence({
        latestConfidence: null as unknown as undefined,
      });
      expect(runtimeNull.action).toBe('halt');
      expect(runtimeNull.shouldHalt).toBe(true);
      expect(runtimeNull.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
    });

    it('halts with MISSING_CONFIDENCE_SCORE when source is null or undefined', () => {
      expect(evaluateReviewConfidence(null).haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(evaluateReviewConfidence(undefined).haltReason).toBe('MISSING_CONFIDENCE_SCORE');
      expect(evaluateReviewConfidence({}).haltReason).toBe('MISSING_CONFIDENCE_SCORE');
    });
  });

  describe('evaluateReportReviewGate (finalize gate)', () => {
    const report = (status: string, ...callouts: string[]) =>
      `<div class="meta-row"><span><b>Status</b> <span class="badge badge--slate">${status}</span></span></div>` +
      callouts.join('\n');
    const pass = (score: number) =>
      `<div class="callout callout--good"><b>Review 2026-09-28 — confidence ${score} — promoted to QA</b></div>`;
    const fail = (score: number) =>
      `<div class="callout callout--bad"><b>Review 2026-09-27 — confidence ${score}</b></div>`;
    const addressed =
      '<div class="callout callout--good"><b>Review feedback addressed 2026-09-27</b></div>';

    it('authorizes a QA report whose newest review passes, even above older failures', () => {
      const gate = evaluateReportReviewGate(report('QA', pass(93), addressed, fail(80), fail(72)));
      expect(gate.authorized).toBe(true);
      expect(gate.score).toBe(93);
    });

    it('accepts the Approved → QA wording, including the &rarr; entity', () => {
      for (const arrow of ['→', '&rarr;']) {
        const heading = `<div class="callout callout--good"><b>Review 2026-09-28 — confidence 91 — Approved ${arrow} QA</b></div>`;
        expect(evaluateReportReviewGate(report('QA', heading)).authorized).toBe(true);
      }
    });

    it('reads the first verdict as the newest: a pass below a newer failure is blocked', () => {
      const gate = evaluateReportReviewGate(report('QA', fail(80), addressed, pass(93)));
      expect(gate.authorized).toBe(false);
      expect(gate.haltReason).toBe('REVIEW_GATE_FAILED');
      expect(gate.score).toBe(80);
    });

    it.each([
      ['no review verdict', report('QA'), 'MISSING_CONFIDENCE_SCORE'],
      [
        'a verdict without a score',
        report('QA', '<div class="callout"><b>Review 2026-09-28 — promoted to QA</b></div>'),
        'MISSING_CONFIDENCE_SCORE',
      ],
      ['an out-of-range score', report('QA', pass(999)), 'INVALID_CONFIDENCE_SCORE'],
      ['a score below 90', report('QA', pass(89)), 'REVIEW_GATE_FAILED'],
      [
        'a high score without a passing verdict',
        report('QA', '<div class="callout"><b>Review 2026-09-28 — confidence 95</b></div>'),
        'REVIEW_GATE_FAILED',
      ],
      ['a status other than QA', report('In Review', pass(95)), 'REVIEW_GATE_FAILED'],
    ])('blocks a report with %s', (_label, html, reason) => {
      const gate = evaluateReportReviewGate(html);
      expect(gate.authorized).toBe(false);
      expect(gate.haltReason).toBe(reason);
    });

    it('honors a custom threshold', () => {
      expect(evaluateReportReviewGate(report('QA', pass(85)), { threshold: 80 }).authorized).toBe(
        true,
      );
    });
  });

  describe('review verdict headings in any spelling', () => {
    const report = (status: string, ...callouts: string[]) =>
      `<div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div>` +
      callouts.join('\n');

    it('parses entity dashes, inline markup, strong and heading elements alike', () => {
      const html = [
        '<b>Review 2026-09-28 &mdash; confidence 80</b>',
        '<strong>Review 2026-09-27 — confidence <em>93</em> — promoted to QA</strong>',
        '<h3>Review 2026-09-26 &#8212; confidence 70 &#x2014; Changes requested</h3>',
        '<b>Review 2026-09-25 \u2013 confidence 91 -- Approved &rarr; QA</b>',
        '<!-- <b>Review 2026-09-24 — confidence 10</b> -->',
        '<b>Review feedback addressed 2026-09-27</b>',
        '<b>Review 2026-09-23 &#99999999; confidence 60</b>',
      ].join('');
      const headings = extractReviewVerdictHeadings(html);
      expect(headings.map((h) => [h.confidence, h.promotesToQa, h.failed])).toEqual([
        [80, false, true],
        [93, true, false],
        [70, false, true],
        [91, true, false],
        [60, false, true],
      ]);
    });

    it('judges the newest heading even when it is spelled with &mdash;', () => {
      const html = report(
        'QA',
        '<div class="callout callout--bad"><b>Review 2026-09-28 &mdash; confidence 80</b></div>',
        '<div class="callout callout--good"><b>Review 2026-09-27 — confidence 93 — promoted to QA</b></div>',
      );
      const gate = evaluateReportReviewGate(html);
      expect(gate.authorized).toBe(false);
      expect(gate.score).toBe(80);
    });

    it('authorizes an &mdash;-spelled passing newest review', () => {
      const html = report(
        'QA',
        '<div class="callout callout--good"><b>Review 2026-09-28 &mdash; confidence 100 &mdash; promoted to QA</b></div>',
      );
      expect(evaluateReportReviewGate(html).authorized).toBe(true);
    });

    it('blocks when the newest heading has no parseable score instead of reading an older one', () => {
      const html = report(
        'QA',
        '<div class="callout"><b>Review 2026-09-28 — confidence n/a — promoted to QA</b></div>',
        '<div class="callout callout--good"><b>Review 2026-09-27 — confidence 95 — promoted to QA</b></div>',
      );
      const gate = evaluateReportReviewGate(html);
      expect(gate.authorized).toBe(false);
      expect(gate.haltReason).toBe('MISSING_CONFIDENCE_SCORE');
    });

    it('reads a heading that begins Re-review as the same heading beginning Review (M8.3·2)', () => {
      const html = [
        '<b>Re-review 2026-10-03 — confidence 62</b>',
        '<strong>re-review 2026-10-02 &mdash; confidence 95 &mdash; promoted to QA</strong>',
        '<b>RE-REVIEW 2026-10-01 — confidence 91 — Approved &rarr; QA</b>',
        // Not verdicts: no date after the word, or another word before it.
        '<b>Re-review feedback addressed 2026-10-01</b>',
        '<b>Pre-review 2026-10-01 — confidence 10</b>',
        '<b>Rereview 2026-10-01 — confidence 10</b>',
      ].join('');
      const headings = extractReviewVerdictHeadings(html);
      expect(headings.map((h) => [h.text, h.confidence, h.promotesToQa, h.failed])).toEqual([
        ['Re-review 2026-10-03 — confidence 62', 62, false, true],
        ['re-review 2026-10-02 — confidence 95 — promoted to QA', 95, true, false],
        ['RE-REVIEW 2026-10-01 — confidence 91 — Approved → QA', 91, true, false],
      ]);
    });

    it('says where each heading starts in the document, comments included', () => {
      const html =
        '<!-- <b>Review 2026-09-24 — confidence 10</b> --><p>x</p>' +
        '<b>Re-review 2026-10-03 — confidence 62</b><b>Review 2026-10-01 — confidence 70</b>';
      const headings = extractReviewVerdictHeadings(html);
      expect(headings.map((h) => html.slice(h.index, h.index + 13))).toEqual([
        '<b>Re-review ',
        '<b>Review 202',
      ]);
    });

    it('judges a newest Re-review heading at the finalize gate (M8.3·2)', () => {
      const older =
        '<div class="callout callout--bad"><b>Review 2026-10-01 — confidence 70</b></div>';
      const passing = evaluateReportReviewGate(
        report(
          'QA',
          '<div class="callout callout--good"><b>Re-review 2026-10-03 — confidence 90 — promoted to QA</b></div>',
          older,
        ),
      );
      expect(passing).toMatchObject({
        authorized: true,
        score: 90,
        latestReview: 'Re-review 2026-10-03 — confidence 90 — promoted to QA',
      });
      // A failed Re-review above an older pass is the newest verdict, and blocks.
      const failing = evaluateReportReviewGate(
        report(
          'QA',
          '<div class="callout callout--bad"><b>Re-review 2026-10-03 — confidence 89</b></div>',
          '<div class="callout callout--good"><b>Review 2026-10-01 — confidence 95 — promoted to QA</b></div>',
        ),
      );
      expect(failing).toMatchObject({ authorized: false, score: 89 });
      expect(failing.haltReason).toBe('REVIEW_GATE_FAILED');
    });

    it('counts every failed round toward the rework cap regardless of spelling', () => {
      const html = [
        '<div class="callout callout--bad"><b>Review 2026-09-28 &mdash; confidence 80</b></div>',
        '<div class="callout callout--bad"><strong>Review 2026-09-27 — confidence 75</strong></div>',
        '<div class="callout callout--bad"><b>Review 2026-09-26 — confidence 70</b></div>',
        '<div class="callout callout--good"><b>Review 2026-09-25 &mdash; confidence 99 &mdash; promoted to QA</b></div>',
      ].join('');
      expect(countFailedReviewRounds(html)).toBe(3);
    });
  });
});
