import { describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { evaluateReportReviewGate } from '../src/orchestrator/evaluator.js';
import {
  extractDivBlock,
  extractReviewComments,
  extractReviewRounds,
  parseReviewHistoryFromHtml,
  parseReviewHistoryFromPrWriteup,
  parseReviewHistoryFromTaskDocument,
  parseTaskReviewHistory,
} from '../src/catalog/reviewParser.js';

describe('PR Writeup & Task Review History Parser', () => {
  describe('extractDivBlock', () => {
    it('accurately extracts nested div structures by balancing tag depth', () => {
      const html =
        '<div>outer<div>nested 1<div>deep</div></div><div>nested 2</div></div><p>sibling</p>';
      const result = extractDivBlock(html, 0);

      expect(result).not.toBeNull();
      expect(result?.content).toBe(
        '<div>outer<div>nested 1<div>deep</div></div><div>nested 2</div></div>',
      );
      expect(result?.endIndex).toBe(html.indexOf('<p>sibling</p>'));
    });

    it('returns null if start index does not contain a div tag', () => {
      const html = '<p>no div here</p>';
      expect(extractDivBlock(html, 0)).toBeNull();
    });
  });

  describe('extractReviewRounds', () => {
    it('extracts review rounds, dates, confidence scores, and verdicts from callouts', () => {
      const html = `
        <div class="callout callout--bad">
          <b>Review 2026-09-22 — confidence 70 — Changes requested</b>
          <p>Found 2 blocking issues in security and tests.</p>
        </div>
        <div class="callout callout--good">
          <b>Review feedback addressed 2026-09-22</b>
          <p>Fixes applied in the working tree; replies inline above. Ready for re-review.</p>
        </div>
        <div class="callout callout--good">
          <b>Review 2026-09-23 — confidence 95 — Approved → QA</b>
          <p>All review findings verified and resolved cleanly.</p>
        </div>
      `;

      const rounds = extractReviewRounds(html);
      expect(rounds).toHaveLength(3);

      expect(rounds[0]).toMatchObject({
        round: 1,
        date: '2026-09-22',
        confidence: 70,
        verdict: 'Changes requested',
        isBlocker: true,
        summary: 'Found 2 blocking issues in security and tests.',
      });

      expect(rounds[1]).toMatchObject({
        round: 2,
        date: '2026-09-22',
        confidence: undefined,
        verdict: 'Addressed',
        isBlocker: false,
      });

      expect(rounds[2]).toMatchObject({
        round: 3,
        date: '2026-09-23',
        confidence: 95,
        verdict: 'Promoted to QA',
        isBlocker: false,
        summary: 'All review findings verified and resolved cleanly.',
      });
    });

    it('parses shipped callouts', () => {
      const html = `
        <div class="callout callout--good">
          <b>Shipped — 2026-09-22</b>
          <p>Reviewed with confidence 100 on 2026-09-22. Verified in QA and shipped.</p>
        </div>
      `;

      const rounds = extractReviewRounds(html);
      expect(rounds).toHaveLength(1);
      expect(rounds[0].verdict).toBe('Shipped');
      expect(rounds[0].date).toBe('2026-09-22');
      expect(rounds[0].isBlocker).toBe(false);
    });

    it('parses needs human input warning callouts', () => {
      const html = `
        <div class="callout callout--warn">
          <b>Needs human input — Review 2026-09-24</b>
          <p>Ambiguity regarding database migration rollback strategy.</p>
        </div>
      `;

      const rounds = extractReviewRounds(html);
      expect(rounds).toHaveLength(1);
      expect(rounds[0].verdict).toBe('Needs human input');
    });
  });

  describe('extractReviewComments', () => {
    it('extracts inline code comments with file and line references', () => {
      const html = `
        <div class="review-note review-note--blocker">
          <div class="rn-head"><span class="rn-author">Codex Reviewer</span> <span class="rn-loc">src/server/routes/staticDocs.ts:82</span></div>
          <p><b>Absolute Path Prefix-Match Vulnerability</b>: Path traversal check is vulnerable to prefix bypass.</p>
          <div class="rn-reply">
            <div class="rn-head"><span class="rn-author">Author</span></div>
            <p>Fixed by replacing prefix check with path.relative check.</p>
          </div>
        </div>
      `;

      const comments = extractReviewComments(html);
      expect(comments).toHaveLength(1);
      const c = comments[0];

      expect(c.type).toBe('blocker');
      expect(c.author).toBe('Codex Reviewer');
      expect(c.location).toBe('src/server/routes/staticDocs.ts:82');
      expect(c.file).toBe('src/server/routes/staticDocs.ts');
      expect(c.line).toBe(82);
      expect(c.content).toContain('Absolute Path Prefix-Match Vulnerability');
      expect(c.resolved).toBe(true);
      expect(c.reply).toEqual({
        author: 'Author',
        content: 'Fixed by replacing prefix check with path.relative check.',
      });
    });

    it('extracts nits, general comments, and tagged findings', () => {
      const html = `
        <div class="review-note review-note--nit">
          <div class="rn-head"><span class="rn-author">Review</span> <span class="rn-loc">test/static-docs-route.test.ts:130</span></div>
          <p>Flawed test that hits Fastify 404 instead of route.</p>
        </div>
        <div class="review-note review-note--praise">
          <div class="rn-head"><span class="rn-author">Review</span> <span class="rn-loc">general</span></div>
          <p>Excellent test coverage and clean separation of concerns.</p>
        </div>
        <div class="review-note">
          <div class="rn-head"><span class="rn-author">Review</span> <span class="rn-loc">general</span></div>
          <p>FINDING: [SAME-CLASS] Another occurrence of unescaped slash regex in other file.</p>
        </div>
      `;

      const comments = extractReviewComments(html);
      expect(comments).toHaveLength(3);

      expect(comments[0].type).toBe('nit');
      expect(comments[0].file).toBe('test/static-docs-route.test.ts');
      expect(comments[0].line).toBe(130);
      expect(comments[0].resolved).toBe(false);

      expect(comments[1].type).toBe('praise');
      expect(comments[1].location).toBe('general');
      expect(comments[1].file).toBeUndefined();

      expect(comments[2].type).toBe('finding');
      expect(comments[2].findingTag).toBe('SAME-CLASS');
    });
  });

  describe('parseReviewHistoryFromHtml', () => {
    const approved = `<div class="callout callout--good"><b>Review 2026-10-11 — confidence 94 — Approved → QA</b><p>Current approval</p></div>`;
    const failed = `<div class="callout callout--bad"><b>Review 2026-10-11 — confidence 85 — Changes requested</b><p>Prior failure</p></div>`;

    it('selects the first same-day verdict and retains all visible history and replies', () => {
      const note = `<div class="review-note review-note--resolved"><div class="rn-head"><span class="rn-loc">src/foo.ts:10</span></div><p>Retained finding</p><div class="rn-reply"><p>Fixed</p></div></div>`;
      const html = approved + failed + note;
      for (const parse of [parseReviewHistoryFromPrWriteup, parseReviewHistoryFromTaskDocument]) {
        const history = parse(html);
        expect(history).toMatchObject({
          totalRounds: 2,
          failedRounds: 1,
          latestConfidence: 94,
          latestVerdict: 'Promoted to QA',
          isApproved: true,
        });
        expect(history.rounds.map((round) => round.summary)).toEqual([
          'Current approval',
          'Prior failure',
        ]);
        expect(history.inlineComments[0]).toMatchObject({
          content: 'Retained finding',
          resolved: true,
          reply: { content: 'Fixed' },
        });
      }
      expect(
        evaluateReportReviewGate(
          '<span><b>Status</b> <span class="badge badge--good">QA</span></span>' + html,
        ),
      ).toMatchObject({ authorized: true, score: 94 });
    });

    it('does not let a retained approval override the newest failure', () => {
      expect(parseReviewHistoryFromHtml(failed + approved)).toMatchObject({
        totalRounds: 2,
        failedRounds: 1,
        latestConfidence: 85,
        latestVerdict: 'Changes requested',
        isApproved: false,
      });
      expect(
        evaluateReportReviewGate(
          '<span><b>Status</b> <span class="badge badge--good">QA</span></span>' +
            failed +
            approved,
        ).authorized,
      ).toBe(false);
    });

    it('ignores commented verdicts and notes in every exported extraction entry point', () => {
      const example = `<div class="callout callout--bad"><b>Review 2026-12-31 — confidence 1 — Changes requested</b><p>Template</p></div>`;
      const note = `<div class="review-note review-note--blocker"><p>Template finding</p><div class="rn-reply"><p>Example reply</p></div></div>`;
      const actual = approved.replace('94', '93');
      const html = `<!-- ${example}${note} -->${actual}<!-- ${example} -->`;
      expect(extractReviewRounds(html)).toHaveLength(1);
      expect(extractReviewComments(html)).toEqual([]);
      expect(parseReviewHistoryFromHtml(html)).toMatchObject({
        totalRounds: 1,
        failedRounds: 0,
        latestConfidence: 93,
        latestVerdict: 'Promoted to QA',
        isApproved: true,
        comments: [],
      });
      expect(parseReviewHistoryFromHtml(`<!-- ${example}${note} -->`).totalRounds).toBe(0);
      expect(parseReviewHistoryFromHtml(actual + `<!-- ${example}`).totalRounds).toBe(1);
    });

    it.each([
      ['Addressed', 'Review feedback addressed 2026-10-11', 'callout--good', false],
      ['Shipped', 'Shipped 2026-10-11', 'callout--good', true],
      ['Needs human input', 'Needs human input — Review 2026-10-11', 'callout--warn', false],
    ])(
      'preserves current %s lifecycle entries without losing prior confidence',
      (verdict, heading, style, isApproved) => {
        const history = parseReviewHistoryFromHtml(
          `<div class="callout ${style}"><b>${heading}</b></div>` + approved + failed,
        );
        expect(history).toMatchObject({ latestVerdict: verdict, latestConfidence: 94, isApproved });
        expect(history.totalRounds).toBe(3);
      },
    );

    it('uses source order for undated entries and preserves dated oldest-first summaries', () => {
      expect(
        parseReviewHistoryFromHtml(
          approved.replace('2026-10-11', '') + failed.replace('2026-10-11', ''),
        ),
      ).toMatchObject({ latestConfidence: 94, isApproved: true });
      expect(
        parseReviewHistoryFromHtml(failed.replace('2026-10-11', '2026-10-10') + approved),
      ).toMatchObject({ latestConfidence: 94, isApproved: true });
      expect(
        parseReviewHistoryFromHtml(
          '<div class="callout callout--good"><b>Shipped</b></div>' + approved + failed,
        ),
      ).toMatchObject({ latestVerdict: 'Shipped', latestConfidence: 94, isApproved: true });
    });

    it('ignores commented companion links when discovering history from disk', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-review-comments-'));
      try {
        const report = path.join(dir, 'task.html');
        await fs.writeFile(path.join(dir, 'old-pr-writeup.html'), failed);
        await fs.writeFile(
          report,
          `<!-- <b>PR writeup</b><a href="old-pr-writeup.html">retired</a> -->${approved}`,
        );
        expect(await parseTaskReviewHistory(report)).toMatchObject({
          latestConfidence: 94,
          isApproved: true,
        });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('computes summary statistics, failedRounds, and separates inline from general comments', () => {
      const html = `
        <main class="page">
          <h2>File-by-file tour</h2>
          <div class="review-note review-note--blocker">
            <div class="rn-head"><span class="rn-author">Review</span> <span class="rn-loc">src/foo.ts:10</span></div>
            <p>Issue 1</p>
          </div>
          <div class="review-note review-note--praise">
            <div class="rn-head"><span class="rn-author">Review</span> <span class="rn-loc">general</span></div>
            <p>Praise general</p>
          </div>

          <h2>Review</h2>
          <div class="callout callout--bad">
            <b>Review 2026-09-20 — confidence 75 — Changes requested</b>
            <p>Fix requested</p>
          </div>
          <div class="callout callout--bad">
            <b>Review 2026-09-21 — confidence 80 — Changes requested</b>
            <p>Still needs fix</p>
          </div>
          <div class="callout callout--good">
            <b>Review 2026-09-22 — confidence 95 — Approved → QA</b>
            <p>Approved</p>
          </div>
        </main>
      `;

      const history = parseReviewHistoryFromHtml(html);

      expect(history.totalRounds).toBe(3);
      expect(history.failedRounds).toBe(2);
      expect(history.latestConfidence).toBe(95);
      expect(history.latestVerdict).toBe('Promoted to QA');
      expect(history.isApproved).toBe(true);

      expect(history.comments).toHaveLength(2);
      expect(history.inlineComments).toHaveLength(1);
      expect(history.inlineComments[0].file).toBe('src/foo.ts');
      expect(history.generalComments).toHaveLength(1);
      expect(history.generalComments[0].content).toContain('Praise general');
    });

    it('gracefully handles empty strings and unreviewed documents', () => {
      const emptyHistory = parseReviewHistoryFromHtml('');
      expect(emptyHistory.totalRounds).toBe(0);
      expect(emptyHistory.failedRounds).toBe(0);
      expect(emptyHistory.latestConfidence).toBeUndefined();
      expect(emptyHistory.isApproved).toBe(false);
      expect(emptyHistory.comments).toEqual([]);
      expect(emptyHistory.inlineComments).toEqual([]);
      expect(emptyHistory.generalComments).toEqual([]);

      const unreviewedHtml = `
        <!doctype html>
        <html>
          <body>
            <h1>Task Document</h1>
            <p>Pending implementation.</p>
          </body>
        </html>
      `;
      const unreviewedHistory = parseReviewHistoryFromPrWriteup(unreviewedHtml);
      expect(unreviewedHistory.totalRounds).toBe(0);
      expect(unreviewedHistory.comments).toEqual([]);

      const taskDocHistory = parseReviewHistoryFromTaskDocument(unreviewedHtml);
      expect(taskDocHistory.totalRounds).toBe(0);
      expect(taskDocHistory.comments).toEqual([]);
    });
  });

  describe('Real Repository PR Writeups and Tasks', () => {
    it('parses real PR writeup for task-fastify-static-task-document-handler', async () => {
      const writeupPath = path.resolve(
        process.cwd(),
        'docs/pr-writeups/task-fastify-static-task-document-handler-pr-writeup.html',
      );

      const history = await parseTaskReviewHistory(writeupPath);

      expect(history.totalRounds).toBeGreaterThanOrEqual(1);
      expect(history.comments.length).toBeGreaterThanOrEqual(2);

      // Check that the blocker and nit comments were parsed and resolved
      const blocker = history.inlineComments.find((c) => c.location?.includes('staticDocs.ts'));
      expect(blocker).toBeDefined();
      expect(blocker?.file).toBe('src/server/routes/staticDocs.ts');
      expect(blocker?.line).toBe(82);
      expect(blocker?.resolved).toBe(true);
      expect(blocker?.reply?.author).toBe('Author');

      const nit = history.inlineComments.find((c) =>
        c.location?.includes('static-docs-route.test.ts'),
      );
      expect(nit).toBeDefined();
      expect(nit?.file).toBe('test/static-docs-route.test.ts');
      expect(nit?.line).toBe(130);
      expect(nit?.resolved).toBe(true);

      // Latest confidence was 95
      expect(history.latestConfidence).toBe(95);
      expect(history.isApproved).toBe(true);
    });

    it('resolves companion PR writeup from task document path', async () => {
      const taskDocPath = path.resolve(
        process.cwd(),
        'docs/tasks/m2/m2.3-task-inspection-native-html-server/task-fastify-static-task-document-handler.html',
      );

      const history = await parseTaskReviewHistory(taskDocPath);

      // Successfully discovered companion writeup and returned rich review history
      expect(history.totalRounds).toBeGreaterThanOrEqual(1);
      expect(history.comments.length).toBeGreaterThanOrEqual(2);
      expect(history.latestConfidence).toBe(95);
    });

    it('gracefully returns empty history for open unreviewed task document', async () => {
      const openTaskHtml = `
        <!doctype html>
        <html>
          <head><title>Task — Unreviewed Task</title></head>
          <body>
            <header class="doc-header">
              <h1>Unreviewed Task</h1>
              <div class="meta-row">
                <span><b>ID</b> — #OPEN-01</span>
                <span><b>Status</b> <span class="badge badge--good">Ready</span></span>
              </div>
            </header>
          </body>
        </html>
      `;

      const history = await parseTaskReviewHistory(openTaskHtml);
      expect(history.totalRounds).toBe(0);
      expect(history.failedRounds).toBe(0);
      expect(history.comments).toHaveLength(0);
    });
  });
});
