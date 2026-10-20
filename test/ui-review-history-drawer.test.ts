import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  ReviewHistoryDrawer,
  getConfidenceBadgeClass,
  getVerdictBadgeClass,
  getFindingTagClass,
  ReviewHistory,
} from '../ui/src/components/ReviewHistoryDrawer.js';
import { TaskIframeViewer } from '../ui/src/components/TaskIframeViewer.js';
import { App, reviewRoundLimitFor } from '../ui/src/App.js';

describe('ReviewHistoryDrawer Component & Audit Trail (#M4.4·2)', () => {
  describe('Helper Functions', () => {
    describe('getConfidenceBadgeClass', () => {
      it('returns badge--dark for undefined, null, or NaN confidence', () => {
        expect(getConfidenceBadgeClass(undefined)).toBe('badge--dark');
        expect(getConfidenceBadgeClass(NaN)).toBe('badge--dark');
      });

      it('returns badge--good for high confidence >= 90 (AC 2)', () => {
        expect(getConfidenceBadgeClass(90)).toBe('badge--good');
        expect(getConfidenceBadgeClass(96)).toBe('badge--good');
        expect(getConfidenceBadgeClass(100)).toBe('badge--good');
      });

      it('returns badge--warn for moderate confidence between 75 and 89', () => {
        expect(getConfidenceBadgeClass(75)).toBe('badge--warn');
        expect(getConfidenceBadgeClass(85)).toBe('badge--warn');
        expect(getConfidenceBadgeClass(89)).toBe('badge--warn');
      });

      it('returns badge--bad for low confidence < 75', () => {
        expect(getConfidenceBadgeClass(74)).toBe('badge--bad');
        expect(getConfidenceBadgeClass(60)).toBe('badge--bad');
        expect(getConfidenceBadgeClass(0)).toBe('badge--bad');
      });
    });

    describe('getVerdictBadgeClass', () => {
      it('returns badge--good for approved, shipped, or passed verdicts', () => {
        expect(getVerdictBadgeClass('Approved -> QA')).toBe('badge--good');
        expect(getVerdictBadgeClass('Shipped')).toBe('badge--good');
        expect(getVerdictBadgeClass('Pass')).toBe('badge--good');
      });

      it('returns badge--bad for changes requested, blockers, or failures', () => {
        expect(getVerdictBadgeClass('Changes requested', true)).toBe('badge--bad');
        expect(getVerdictBadgeClass('Blocker')).toBe('badge--bad');
        expect(getVerdictBadgeClass('Failed')).toBe('badge--bad');
      });

      it('returns badge--warn for intermediate or other verdicts', () => {
        expect(getVerdictBadgeClass('In progress')).toBe('badge--warn');
        expect(getVerdictBadgeClass('Other')).toBe('badge--warn');
      });
    });

    describe('getFindingTagClass', () => {
      it('returns distinctive modifier classes for canonical finding tags (AC 5)', () => {
        expect(getFindingTagClass('SAME-CLASS')).toBe(
          'review-finding-tag review-finding-tag--same-class',
        );
        expect(getFindingTagClass('ADJACENT')).toBe(
          'review-finding-tag review-finding-tag--adjacent',
        );
        expect(getFindingTagClass('COSMETIC')).toBe(
          'review-finding-tag review-finding-tag--cosmetic',
        );
      });

      it('returns base class for unknown finding tags', () => {
        expect(getFindingTagClass('CUSTOM')).toBe('review-finding-tag');
        expect(getFindingTagClass(undefined)).toBe('review-finding-tag');
      });
    });
  });

  describe('Drawer Rendering and Accessibility Landmarks (Requirement 2)', () => {
    it('returns null when isOpen is false', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: false,
          onClose: vi.fn(),
        }),
      );
      expect(html).toBe('');
    });

    it('renders dialog element with accessibility attributes and backdrop when open', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          taskId: 'M4.4·2',
          taskTitle: 'Slide-Over Review History Drawer',
        }),
      );
      expect(html).toContain('data-testid="review-history-backdrop"');
      expect(html).toContain('<aside');
      expect(html).toContain('role="dialog"');
      expect(html).toContain('aria-modal="true"');
      expect(html).toContain('aria-labelledby="review-history-title"');
      expect(html).toContain('data-testid="review-history-drawer"');
    });

    it('renders drawer header with task ID, title, and close button', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          taskId: 'M4.4·2',
          taskTitle: 'Slide-Over Review History Drawer',
        }),
      );
      expect(html).toContain('data-testid="review-history-header"');
      expect(html).toContain('M4.4·2');
      expect(html).toContain('Slide-Over Review History Drawer');
      expect(html).toContain('data-testid="review-history-close-btn"');
      expect(html).toContain('aria-label="Close review history drawer"');
    });
  });

  describe('how each review was verified (#M9.3·3)', () => {
    const roundsHistory = (rounds: ReviewHistory['rounds']): ReviewHistory => ({
      rounds,
      totalRounds: rounds.length,
      failedRounds: rounds.filter((entry) => entry.isBlocker).length,
      isApproved: true,
      comments: [],
      inlineComments: [],
      generalComments: [],
    });
    const passed = (round: number, verification?: string) => ({
      round,
      confidence: 95,
      verdict: 'Promoted to QA',
      rawHeading: `Review — confidence 95 — promoted to QA (${round})`,
      isBlocker: false,
      ...(verification ? { verification } : {}),
    });
    const render = (history: ReviewHistory) =>
      renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          taskId: 'M9.3·3',
          history,
        }),
      );
    const badge = (html: string, round: number) =>
      new RegExp(`<span[^>]*data-testid="round-verification-${round}"[^>]*>([^<]*)</span>`).exec(
        html,
      );

    it('shows each level beside the verdict, and marks a pass that ran no live check', () => {
      const html = render(
        roundsHistory([
          passed(1, 'live'),
          passed(2, 'ci-only'),
          passed(3, 'could-not-run'),
          {
            round: 4,
            confidence: 70,
            verdict: 'Changes requested',
            rawHeading: 'Review — confidence 70',
            isBlocker: true,
            verification: 'ci-only',
          },
        ]),
      );
      expect(badge(html, 1)![1]).toBe('Live check');
      expect(badge(html, 1)![0]).not.toContain('data-warning');
      expect(badge(html, 1)![0]).toContain('badge--slate');
      expect(badge(html, 2)![1]).toBe('⚠ CI only');
      expect(badge(html, 2)![0]).toContain('data-warning="true"');
      expect(badge(html, 2)![0]).toContain('badge--warn');
      expect(badge(html, 3)![1]).toBe('⚠ Live check could not run');
      expect(badge(html, 3)![0]).toContain('data-warning="true"');
      // A failed review is not a pass to second-guess: its level is shown plainly.
      expect(badge(html, 4)![1]).toBe('CI only');
      expect(badge(html, 4)![0]).not.toContain('data-warning');
    });

    it('shows met of total criteria beside the confidence, warning when one is not met (#M9.4·2)', () => {
      const criterion = (verdict: 'met' | 'partly-met' | 'not-met') => ({
        text: 'c',
        verdict,
        evidence: 'e',
      });
      const html = render(
        roundsHistory([
          { ...passed(1), criteria: [criterion('met'), criterion('met')] },
          {
            ...passed(2),
            criteria: [criterion('met'), criterion('not-met'), criterion('partly-met')],
          },
          passed(3),
        ]),
      );
      const criteria = (round: number) =>
        new RegExp(`<span[^>]*data-testid="round-criteria-${round}"[^>]*>([^<]*)</span>`).exec(
          html,
        );
      expect(criteria(1)![1]).toBe('Criteria 2 / 2');
      expect(criteria(1)![0]).not.toContain('data-warning');
      expect(criteria(2)![1]).toBe('⚠ Criteria 1 / 3');
      expect(criteria(2)![0]).toContain('data-warning="true"');
      // A round without criteria shows none.
      expect(criteria(3)).toBeNull();
    });

    it('renders a round with no stored level as it did before', () => {
      const html = render(roundsHistory([passed(1)]));
      expect(html).not.toContain('round-verification-');
      expect(html).not.toContain('⚠');
      expect(html).toContain('data-testid="round-verdict-1"');
    });
  });

  describe('Chronological Review Rounds & Telemetry Presentation (AC 1, AC 2)', () => {
    const mockHistory: ReviewHistory = {
      rounds: [
        {
          round: 1,
          date: '2026-09-23',
          confidence: 68,
          verdict: 'Changes requested',
          rawHeading: 'Review 2026-09-23 — confidence 68 — Changes requested',
          summary: 'Missing input validation on edge cases in endpoint parser.',
          isBlocker: true,
        },
        {
          round: 2,
          date: '2026-09-24',
          confidence: 96,
          verdict: 'Approved -> QA',
          rawHeading: 'Review 2026-09-24 — confidence 96 — Approved -> QA',
          summary: 'All review feedback cleanly resolved. Verified with 18 tests.',
          isBlocker: false,
        },
      ],
      totalRounds: 2,
      failedRounds: 1,
      latestConfidence: 96,
      latestVerdict: 'Approved -> QA',
      isApproved: true,
      comments: [],
      inlineComments: [],
      generalComments: [],
    };

    it('renders audit metrics banner with round count, rework cap, latest confidence, and verdict', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          taskId: 'M4.4·2',
          history: mockHistory,
        }),
      );
      expect(html).toContain('data-testid="review-history-metrics"');
      expect(html).toContain('data-testid="metric-rounds-count"');
      expect(html).toContain('2');
      expect(html).toContain('data-testid="metric-failed-rounds"');
      expect(html).toContain('1 / 3');
      expect(html).toContain('data-testid="metric-latest-confidence"');
      expect(html).toContain('96%');
      expect(html).toContain('data-testid="metric-latest-verdict"');
      expect(html).toContain('Approved -&gt; QA');
    });

    it('takes the limit from the snapshot, then the assigned pipeline, then 3 (M7.1·3)', () => {
      const presets = [
        { id: 'p1', maxReviewRounds: 5 },
        { id: 'p2', maxReviewRounds: 2 },
      ];
      const queued = [
        { id: 'A1', title: 'A1', assignedPipeline: 'p1', pipelineSnapshot: { maxReviewRounds: 4 } },
        { id: 'A2', title: 'A2', assignedPipeline: 'p2' },
        { id: 'A3', title: 'A3', assignedPipeline: 'gone' },
      ] as Parameters<typeof reviewRoundLimitFor>[1];
      expect(reviewRoundLimitFor('A1', queued, presets)).toBe(4);
      expect(reviewRoundLimitFor('A2', queued, presets)).toBe(2);
      expect(reviewRoundLimitFor('A3', queued, presets)).toBe(3);
      expect(reviewRoundLimitFor('not-queued', queued, presets)).toBe(3);
      expect(reviewRoundLimitFor(undefined, queued, presets)).toBe(3);
    });

    it('shows the task review round limit when one is given (M7.1·3)', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          taskId: 'M4.4·2',
          history: mockHistory,
          maxReviewRounds: 5,
        }),
      );
      expect(html).toContain('1 / 5');
      expect(html).not.toContain('1 / 3');
    });

    it('renders review rounds chronologically with dates, color-coded confidence, and verdicts (AC 1, AC 2)', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          taskId: 'M4.4·2',
          history: mockHistory,
        }),
      );
      expect(html).toContain('data-testid="review-rounds-section"');

      // Round 1 (failed, confidence 68 badge--bad)
      expect(html).toContain('data-testid="review-round-1"');
      expect(html).toContain('Round 1');
      expect(html).toContain('2026-09-23');
      expect(html).toContain('Confidence 68');
      expect(html).toContain('badge--bad');
      expect(html).toContain('Changes requested');
      expect(html).toContain('Missing input validation on edge cases in endpoint parser.');

      // Round 2 (passed, confidence 96 badge--good)
      expect(html).toContain('data-testid="review-round-2"');
      expect(html).toContain('Round 2');
      expect(html).toContain('2026-09-24');
      expect(html).toContain('Confidence 96');
      expect(html).toContain('badge--good');
      expect(html).toContain('Approved -&gt; QA');
      expect(html).toContain('All review feedback cleanly resolved. Verified with 18 tests.');
    });
  });

  describe('Inline Code Review Feedback & Thread Replies (AC 3, AC 4)', () => {
    const mockHistoryWithComments: ReviewHistory = {
      rounds: [
        {
          round: 1,
          date: '2026-09-24',
          confidence: 92,
          verdict: 'Approved -> QA',
          rawHeading: 'Review',
          isBlocker: false,
        },
      ],
      totalRounds: 1,
      failedRounds: 0,
      latestConfidence: 92,
      latestVerdict: 'Approved -> QA',
      isApproved: true,
      comments: [],
      inlineComments: [
        {
          type: 'blocker',
          author: 'Reviewer',
          location: 'src/server/routes/tasks.ts:85',
          file: 'src/server/routes/tasks.ts',
          line: 85,
          content: 'Add check for undefined docsRoot before path resolution.',
          reply: {
            author: 'Developer',
            content: 'Added fallback default to process.cwd()/docs.',
          },
          resolved: true,
        },
        {
          type: 'nit',
          author: 'Reviewer',
          location: 'ui/src/components/TaskIframeViewer.tsx:42',
          file: 'ui/src/components/TaskIframeViewer.tsx',
          line: 42,
          content: 'Consider extracting getStatusPillClass to shared helper.',
          resolved: false,
        },
      ],
      generalComments: [],
    };

    it('renders inline comments with file and line number locations (AC 3)', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          history: mockHistoryWithComments,
        }),
      );
      expect(html).toContain('data-testid="review-inline-comments-section"');
      expect(html).toContain('src/server/routes/tasks.ts:85');
      expect(html).toContain('ui/src/components/TaskIframeViewer.tsx:42');
      expect(html).toContain('Add check for undefined docsRoot before path resolution.');
    });

    it('renders author replies and resolution badges within comment threads (AC 4)', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          history: mockHistoryWithComments,
        }),
      );
      expect(html).toContain('Resolved');
      expect(html).toContain('data-testid="comment-reply-0"');
      expect(html).toContain('Developer:');
      expect(html).toContain('Added fallback default to process.cwd()/docs.');
    });
  });

  describe('General Comments & Findings Classification Tags (AC 5)', () => {
    const mockHistoryWithFindings: ReviewHistory = {
      rounds: [],
      totalRounds: 0,
      failedRounds: 0,
      isApproved: false,
      comments: [],
      inlineComments: [],
      generalComments: [
        {
          type: 'finding',
          author: 'Reviewer',
          content: 'Found 2 other instances of unescaped href parameters in catalog router.',
          resolved: false,
          findingTag: 'SAME-CLASS',
        },
        {
          type: 'finding',
          author: 'Reviewer',
          content: 'Consider adding websocket heartbeats to prevent idle connection termination.',
          resolved: false,
          findingTag: 'ADJACENT',
        },
        {
          type: 'finding',
          author: 'Reviewer',
          content: 'Minor trailing whitespace in documentation header.',
          resolved: false,
          findingTag: 'COSMETIC',
        },
      ],
    };

    it('renders category badges for findings [SAME-CLASS], [ADJACENT], and [COSMETIC] (AC 5)', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          history: mockHistoryWithFindings,
        }),
      );
      expect(html).toContain('data-testid="review-findings-section"');
      expect(html).toContain('data-testid="finding-tag-SAME-CLASS"');
      expect(html).toContain('review-finding-tag--same-class');
      expect(html).toContain('[SAME-CLASS]');
      expect(html).toContain('data-testid="finding-tag-ADJACENT"');
      expect(html).toContain('review-finding-tag--adjacent');
      expect(html).toContain('[ADJACENT]');
      expect(html).toContain('data-testid="finding-tag-COSMETIC"');
      expect(html).toContain('review-finding-tag--cosmetic');
      expect(html).toContain('[COSMETIC]');
    });
  });

  describe('Loading and Empty State Fallbacks (AC 6)', () => {
    it('renders loading spinner indicator when loading prop is true', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          loading: true,
        }),
      );
      expect(html).toContain('data-testid="review-history-loading"');
      expect(html).toContain('Loading review history from disk...');
      expect(html).toContain('review-history-spinner');
    });

    it('renders empty state card when task has zero review rounds and comments', () => {
      const html = renderToString(
        React.createElement(ReviewHistoryDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          taskId: 'M4.4·2',
          history: {
            rounds: [],
            totalRounds: 0,
            failedRounds: 0,
            isApproved: false,
            comments: [],
            inlineComments: [],
            generalComments: [],
          },
        }),
      );
      expect(html).toContain('data-testid="review-history-empty"');
      expect(html).toContain('No Review Rounds Recorded');
      expect(html).toContain('This task has not yet completed autonomous review rounds.');
    });
  });

  describe('TaskIframeViewer & App Cockpit Integration (Requirement 7)', () => {
    it('renders Review History toolbar button in TaskIframeViewer when onOpenReviewHistory is provided', () => {
      const onOpen = vi.fn();
      const html = renderToString(
        React.createElement(TaskIframeViewer, {
          taskId: 'M4.4·2',
          taskHref: 'm4/task.html',
          onOpenReviewHistory: onOpen,
        }),
      );
      expect(html).toContain('data-testid="task-iframe-history-btn"');
      expect(html).toContain('📋 Review History');
      expect(html).toContain('aria-label="Open review history"');
    });

    it('renders ReviewHistoryDrawer in App when initialReviewHistoryOpen is true', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
          initialReviewHistoryOpen: true,
        }),
      );
      expect(html).toContain('data-testid="review-history-drawer"');
      expect(html).toContain('Review Audit Trail');
    });
  });

  describe('Mutation Safeguard Test', () => {
    it('strictly guarantees that confidence threshold >= 90 is marked good', () => {
      // Confidence 90 must strictly map to badge--good
      expect(getConfidenceBadgeClass(90)).toBe('badge--good');
      expect(getConfidenceBadgeClass(89)).not.toBe('badge--good');
      expect(getConfidenceBadgeClass(89)).toBe('badge--warn');
    });
  });
});
