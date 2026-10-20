import { describe, expect, it } from 'vitest';
import { evaluateReportReviewGate } from '../src/orchestrator/evaluator.js';

const criterion = (verdict: string, text: string) =>
  `<li class="criterion" data-verdict="${verdict}"><span class="criterion-text">${text}</span> — <span class="criterion-evidence">e</span></li>`;
const callout = (heading: string, items?: string[], kind = 'good') =>
  `<div class="callout callout--${kind}"><b>${heading}</b><p>Summary.</p>` +
  (items
    ? `<ul class="review-criteria">${items.join('')}</ul><ul class="review-unrequested"></ul>`
    : '') +
  '</div>';
const report = (...callouts: string[]) =>
  `<html><body><div class="meta-row"><span><b>Status</b> <span class="badge badge--slate">QA</span></span></div>${callouts.join('')}</body></html>`;
const PASS = 'Review 2026-10-20 — confidence 95 — promoted to QA';

describe('the review gate needs every acceptance criterion met (#M9.4·2)', () => {
  it('refuses a passing score with a criterion not met, naming it', () => {
    const gate = evaluateReportReviewGate(
      report(callout(PASS, [criterion('met', 'One'), criterion('not-met', 'Two')])),
    );
    expect(gate).toMatchObject({ authorized: false, haltReason: 'REVIEW_GATE_FAILED', score: 95 });
    expect(gate.message).toContain('1 acceptance criterion not met: "Two" (not-met).');
  });

  it('names every criterion not met, in the plural when there are several', () => {
    const gate = evaluateReportReviewGate(
      report(callout(PASS, [criterion('not-met', 'One'), criterion('partly-met', 'Two')])),
    );
    expect(gate.message).toContain(
      '2 acceptance criteria not met: "One" (not-met); "Two" (partly-met).',
    );
  });

  it('ignores a criteria list inside an HTML comment, as the review history does', () => {
    const html = report(
      `<div class="callout callout--good"><b>${PASS}</b>` +
        `<!-- <ul class="review-criteria">${criterion('met', 'Old draft')}</ul> -->` +
        `<ul class="review-criteria">${criterion('not-met', 'Two')}</ul></div>`,
    );
    expect(evaluateReportReviewGate(html)).toMatchObject({
      authorized: false,
      haltReason: 'REVIEW_GATE_FAILED',
    });
  });

  it('refuses a criterion partly met, and one whose verdict cannot be read', () => {
    expect(
      evaluateReportReviewGate(report(callout(PASS, [criterion('partly-met', 'Half')]))),
    ).toMatchObject({ authorized: false, haltReason: 'REVIEW_GATE_FAILED' });
    expect(
      evaluateReportReviewGate(report(callout(PASS, [criterion('mostly', 'Unclear')]))).authorized,
    ).toBe(false);
  });

  it('promotes as before with every criterion met, or with no criteria list at all', () => {
    expect(
      evaluateReportReviewGate(
        report(callout(PASS, [criterion('met', 'One'), criterion('met', 'Two')])),
      ),
    ).toMatchObject({ authorized: true, score: 95 });
    // A round written before criteria: judged on the confidence alone.
    expect(evaluateReportReviewGate(report(callout(PASS)))).toMatchObject({ authorized: true });
    // An empty list judged nothing either way.
    expect(evaluateReportReviewGate(report(callout(PASS, [])))).toMatchObject({ authorized: true });
  });

  it('reads only the newest verdict’s own callout', () => {
    const older = callout(
      'Review 2026-10-19 — confidence 80',
      [criterion('not-met', 'Old miss')],
      'bad',
    );
    expect(
      evaluateReportReviewGate(report(callout(PASS, [criterion('met', 'One')]), older)),
    ).toMatchObject({ authorized: true });
  });

  it('keeps the threshold first, and lets a recorded owner approval through as today', () => {
    expect(
      evaluateReportReviewGate(
        report(
          callout('Review 2026-10-20 — confidence 80 — promoted to QA', [criterion('met', 'One')]),
        ),
      ),
    ).toMatchObject({ authorized: false, haltReason: 'REVIEW_GATE_FAILED', score: 80 });
    const approved = report(
      callout('Review 2026-10-21 — human approval — Approved → QA'),
      callout(PASS, [criterion('not-met', 'Two')]),
    );
    expect(evaluateReportReviewGate(approved, { humanApproved: true }).authorized).toBe(true);
    expect(evaluateReportReviewGate(approved).authorized).toBe(false);
  });
});
