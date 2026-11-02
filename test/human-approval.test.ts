import { describe, expect, it } from 'vitest';
import { evaluateReportReviewGate } from '../src/orchestrator/evaluator.js';
import {
  applyHumanApproval,
  applyHumanApprovalToWriteup,
  humanApprovalHeading,
  isHumanApprovableHalt,
} from '../src/orchestrator/humanApproval.js';
import { extractReviewVerdictHeadings } from '../src/orchestrator/reviewHeadings.js';
import { countFailedReviewRounds } from '../src/orchestrator/stateMachine.js';

const FAILED_REVIEW =
  '  <div class="callout callout--bad">\n    <b>Review 2026-10-04 — confidence 88 — Changes requested</b>\n  </div>';

const report = (status: string, callouts = '') =>
  `<main>\n  <header class="doc-header">\n    <div class="meta-row">\n      <span><b>Status</b> <span class="badge badge--warn">${status}</span></span>\n    </div>\n  </header>\n\n  <div class="callout"><b>PR writeup</b></div>\n\n${callouts}\n\n  <h2>Summary</h2>\n</main>`;

const approval = {
  note: 'Docker is unavailable to the reviewer; CI passes <locally>',
  date: '2026-10-05',
};

describe('human approval of a review halt', () => {
  it('only review halts can be approved', () => {
    for (const reason of [
      'REWORK_CAP_EXCEEDED',
      'REVIEW_GATE_FAILED',
      'MISSING_CONFIDENCE_SCORE',
      'INVALID_CONFIDENCE_SCORE',
      // A change after review: the tree as it stands may be approved (M9.2·2).
      'REVIEWED_CHANGE_DIFFERS',
      // A check the environment stopped: the approval is the operator's waiver of it.
      'ENVIRONMENT_LIMIT',
    ]) {
      expect(isHumanApprovableHalt(reason)).toBe(true);
    }
    for (const reason of [
      'STATUS_UNCHANGED',
      'BLOCKED_SELF_CHECK',
      'NEEDS_CLARIFICATION',
      undefined,
    ]) {
      expect(isHumanApprovableHalt(reason)).toBe(false);
    }
  });

  it('parses the approval heading as an unscored verdict that promotes to QA', () => {
    const [heading] = extractReviewVerdictHeadings(`<b>${humanApprovalHeading('2026-10-05')}</b>`);
    expect(heading).toMatchObject({
      confidence: undefined,
      promotesToQa: true,
      failed: false,
      humanApproval: true,
    });
    const [scored] = extractReviewVerdictHeadings(
      '<b>Review 2026-10-05 — confidence 95 — Approved → QA</b>',
    );
    expect(scored.humanApproval).toBe(false);
  });

  it('sets the badge to QA and puts the approval above every earlier verdict', () => {
    const approved = applyHumanApproval(report('In progress', FAILED_REVIEW), {
      ...approval,
      haltMessage: 'Rework attempt cap exceeded (3/3 failed review rounds).',
    });
    expect(approved).toMatch(/<b>Status<\/b> <span class="badge badge--slate">QA<\/span>/);
    const headings = extractReviewVerdictHeadings(approved);
    expect(headings.map((heading) => heading.text)).toEqual([
      'Review 2026-10-05 — human approval — Approved → QA',
      'Review 2026-10-04 — confidence 88 — Changes requested',
    ]);
    expect(approved).toContain('CI passes &lt;locally&gt;');
    expect(approved).toContain('Overrides: Rework attempt cap exceeded');
    // The earlier failed round stays on record.
    expect(countFailedReviewRounds(approved)).toBe(1);
  });

  it('puts the approval above a newest verdict headed Re-review, where the gate reads it (M8.3·2)', () => {
    const rounds = [
      '  <div class="callout callout--bad">\n    <b>Re-review 2026-10-05 — confidence 60</b>\n  </div>',
      '  <div class="callout callout--bad">\n    <b>Re-review 2026-10-04 &mdash; confidence <em>64</em></b>\n  </div>',
      FAILED_REVIEW,
    ].join('\n\n');
    const approved = applyHumanApproval(report('In progress', rounds), approval);
    expect(extractReviewVerdictHeadings(approved).map((heading) => heading.text)).toEqual([
      'Review 2026-10-05 — human approval — Approved → QA',
      'Re-review 2026-10-05 — confidence 60',
      'Re-review 2026-10-04 — confidence 64',
      'Review 2026-10-04 — confidence 88 — Changes requested',
    ]);
    // Placed before the callout that holds the newest verdict, not inside it.
    expect(approved.indexOf('human approval')).toBeLessThan(
      approved.indexOf('<div class="callout callout--bad">'),
    );
    expect(evaluateReportReviewGate(approved, { humanApproved: true }).authorized).toBe(true);
    // A verdict inside a comment is not one the gate reads, so it is not the anchor either.
    const commented = applyHumanApproval(
      report('In progress', `<!-- <b>Review 2026-10-01 — confidence 10</b> -->\n${rounds}`),
      approval,
    );
    expect(extractReviewVerdictHeadings(commented)[0].humanApproval).toBe(true);
  });

  it('records the approval after the header when the report has no verdict yet', () => {
    const approved = applyHumanApproval(report('QA'), approval);
    expect(approved.indexOf('human approval')).toBeGreaterThan(approved.indexOf('</header>'));
    expect(approved.indexOf('human approval')).toBeLessThan(approved.indexOf('PR writeup'));
  });

  it('refuses a document with no Status badge', () => {
    expect(() => applyHumanApproval('<main><h2>Summary</h2></main>', approval)).toThrow();
  });

  it('adds the approval to the top of the writeup Review section, or leaves it alone', () => {
    const writeup = `<h2>Review</h2>\n\n${FAILED_REVIEW}\n<h3>General comments</h3>`;
    const updated = applyHumanApprovalToWriteup(writeup, approval);
    expect(extractReviewVerdictHeadings(updated)[0].humanApproval).toBe(true);
    expect(applyHumanApprovalToWriteup('<h2>Rollout</h2>', approval)).toBe('<h2>Rollout</h2>');
  });

  describe('finalize gate', () => {
    const approved = applyHumanApproval(report('In progress', FAILED_REVIEW), approval);

    it('authorizes an approval the run recorded', () => {
      const gate = evaluateReportReviewGate(approved, { humanApproved: true });
      expect(gate.authorized).toBe(true);
      expect(gate.score).toBeNull();
      expect(gate.latestReview).toBe('Review 2026-10-05 — human approval — Approved → QA');
    });

    it('blocks the same heading when the run has no record of the approval', () => {
      for (const options of [undefined, {}, { humanApproved: false }]) {
        const gate = evaluateReportReviewGate(approved, options);
        expect(gate.authorized).toBe(false);
        expect(gate.haltReason).toBe('REVIEW_GATE_FAILED');
        expect(gate.message).toContain('no record');
      }
    });

    it('a recorded approval does not excuse a newer failed review', () => {
      const reviewedAgain = approved.replace(
        '  <div class="callout callout--good">',
        `${FAILED_REVIEW}\n\n  <div class="callout callout--good">`,
      );
      const gate = evaluateReportReviewGate(reviewedAgain, { humanApproved: true });
      expect(gate.authorized).toBe(false);
    });

    it('a recorded approval does not authorize a scored review below the threshold', () => {
      const gate = evaluateReportReviewGate(
        report(
          'QA',
          '<div class="callout"><b>Review 2026-10-04 — confidence 88 — Approved → QA</b></div>',
        ),
        { humanApproved: true },
      );
      expect(gate.authorized).toBe(false);
    });
  });
});
