import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  countFailedReviewRounds,
  DrainStateMachine,
  evaluateTaskContent,
  evaluateTaskFile,
  extractClarificationQuestions,
  resolvePhaseStage,
} from '../src/orchestrator/index.js';
import type { PipelineRecord } from '../src/orchestrator/types.js';

describe('Deterministic Drain State Machine', () => {
  let tempDir: string;

  const mockPipeline: PipelineRecord = {
    id: 'pipeline-test-uuid',
    name: 'Frontier Test Pipeline',
    refine: { harness: 'claude', model: 'claude-3-7-sonnet', effort: 'high' },
    implement: { harness: 'agy', model: 'gemini-2.5-pro', effort: 'max' },
    review: { harness: 'codex', model: 'gpt-4.5', effort: 'max' },
    rework: { harness: 'claude', model: 'claude-3-7-sonnet', effort: 'high' },
    maxReviewRounds: 3,
    isDefault: true,
    isBuiltin: false,
    createdAt: '2026-09-23T00:00:00.000Z',
    updatedAt: '2026-09-23T00:00:00.000Z',
  };

  const createSampleDoc = (options: {
    status: string;
    bodyContent?: string;
    extraCallouts?: string;
  }): string => {
    return `<!doctype html>
<html lang="en">
<head><title>Task Sample</title></head>
<body>
<main class="page">
  <header class="doc-header">
    <div class="eyebrow">Issue · Task</div>
    <h1>Sample Task</h1>
    <div class="meta-row">
      <span><b>ID</b> — #M3.2·1</span>
      <span><b>Status</b> <span class="badge">${options.status}</span></span>
    </div>
  </header>
  ${options.extraCallouts || ''}
  <h2>Details</h2>
  <p>${options.bodyContent || 'Standard task details content.'}</p>
</main>
</body>
</html>`;
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-statemachine-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('Status Badge Evaluation & Phase Dispatching', () => {
    it('dispatches refine phase for Open status', () => {
      const content = createSampleDoc({ status: 'Open' });
      const decision = evaluateTaskContent(content, undefined, { pipeline: mockPipeline });

      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('refine');
        expect(decision.taskStatus).toBe('Open');
        expect(decision.stageConfig).toEqual(mockPipeline.refine);
      }
    });

    it('dispatches refine phase for Proposed status', () => {
      const content = createSampleDoc({ status: 'Proposed' });
      const decision = evaluateTaskContent(content, undefined, { pipeline: mockPipeline });

      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('refine');
        expect(decision.taskStatus).toBe('Proposed');
        expect(decision.stageConfig).toEqual(mockPipeline.refine);
      }
    });

    it('dispatches implement phase for Ready status', () => {
      const content = createSampleDoc({ status: 'Ready' });
      const decision = evaluateTaskContent(content, undefined, { pipeline: mockPipeline });

      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('implement');
        expect(decision.taskStatus).toBe('Ready');
        expect(decision.stageConfig).toEqual(mockPipeline.implement);
      }
    });

    it('dispatches review phase for In Review status', () => {
      const content = createSampleDoc({ status: 'In Review' });
      const decision = evaluateTaskContent(content, undefined, { pipeline: mockPipeline });

      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('review');
        expect(decision.taskStatus).toBe('In Review');
        expect(decision.stageConfig).toEqual(mockPipeline.review);
      }
    });

    it('dispatches finalize phase for QA status', () => {
      const content = createSampleDoc({ status: 'QA' });
      const decision = evaluateTaskContent(content, undefined, { pipeline: mockPipeline });

      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('finalize');
        expect(decision.taskStatus).toBe('QA');
        expect(decision.stageConfig).toBeUndefined(); // Finalize is git operations, not an LLM harness
      }
    });

    it('returns complete for Done status', () => {
      const content = createSampleDoc({ status: 'Done' });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('complete');
      if (decision.action === 'complete') {
        expect(decision.taskStatus).toBe('Done');
        expect(decision.message).toContain('all lifecycle phases complete');
      }
    });

    it('halts on unexpected or unknown status badge', () => {
      const content = createSampleDoc({ status: 'Archived' });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('UNEXPECTED_STATUS');
        expect(decision.message).toContain('Unknown or unexpected status badge "Archived"');
      }
    });
  });

  describe('In Progress Rework & Interruption Evaluation', () => {
    it('dispatches rework when In progress with 1 failed review callout', () => {
      const extraCallouts = `
        <div class="callout callout--bad">
          <b>Review 2026-09-22 — confidence 80</b>
          <ul><li>Fix memory leak in websocket stream.</li></ul>
        </div>
      `;
      const content = createSampleDoc({ status: 'In progress', extraCallouts });
      const decision = evaluateTaskContent(content, undefined, { pipeline: mockPipeline });

      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('rework');
        expect(decision.failedRounds).toBe(1);
        expect(decision.stageConfig).toEqual(mockPipeline.rework);
      }
    });

    it('dispatches rework when In progress with 2 failed review callouts', () => {
      const extraCallouts = `
        <div class="callout callout--bad">
          <b>Review 2026-09-22 — confidence 85</b>
          <ul><li>Fix route error envelope.</li></ul>
        </div>
        <div class="callout callout--bad">
          <b>Review 2026-09-22 — confidence 70</b>
          <ul><li>Fix parameter validation.</li></ul>
        </div>
      `;
      const content = createSampleDoc({ status: 'In progress', extraCallouts });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('rework');
        expect(decision.failedRounds).toBe(2);
      }
    });

    it('halts with REWORK_CAP_EXCEEDED when failed review rounds reach cap (>= 3)', () => {
      const extraCallouts = `
        <div class="callout callout--bad"><b>Review 2026-09-22 — confidence 80</b></div>
        <div class="callout callout--bad"><b>Review 2026-09-22 — confidence 75</b></div>
        <div class="callout callout--bad"><b>Review 2026-09-22 — confidence 85</b></div>
      `;
      const content = createSampleDoc({ status: 'In progress', extraCallouts });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('REWORK_CAP_EXCEEDED');
        expect(decision.failedRounds).toBe(3);
        expect(decision.message).toContain('Rework attempt cap exceeded (3/3');
      }
    });

    describe('review round limit from the pipeline (M7.1·3)', () => {
      const failedRounds = (n: number) =>
        Array.from(
          { length: n },
          (_, i) =>
            `<div class="callout callout--bad"><b>Review 2026-09-30 — confidence ${70 + i}</b></div>`,
        ).join('');

      it('halts at the pipeline limit and reports it', () => {
        const content = createSampleDoc({ status: 'In progress', extraCallouts: failedRounds(1) });
        const decision = evaluateTaskContent(content, undefined, {
          pipeline: { ...mockPipeline, maxReviewRounds: 1 },
        });
        expect(decision).toMatchObject({
          action: 'halt',
          reason: 'REWORK_CAP_EXCEEDED',
          failedRounds: 1,
          maxReworkRounds: 1,
        });
        if (decision.action === 'halt') {
          expect(decision.message).toContain('(1/1 failed review rounds)');
        }
      });

      it('dispatches rework past 3 failed rounds when the pipeline allows 5', () => {
        const content = createSampleDoc({ status: 'In progress', extraCallouts: failedRounds(4) });
        const decision = evaluateTaskContent(content, undefined, {
          pipeline: { ...mockPipeline, maxReviewRounds: 5 },
        });
        expect(decision).toMatchObject({ action: 'dispatch', phase: 'rework', failedRounds: 4 });
      });

      it('adds the rounds the owner granted to the limit, read at each decision', () => {
        const content = createSampleDoc({ status: 'In progress', extraCallouts: failedRounds(3) });
        let granted = 0;
        const options = { pipeline: mockPipeline, extraReviewRounds: () => granted };
        expect(evaluateTaskContent(content, undefined, options)).toMatchObject({
          action: 'halt',
          reason: 'REWORK_CAP_EXCEEDED',
          maxReworkRounds: 3,
        });
        granted = 1;
        expect(evaluateTaskContent(content, undefined, options)).toMatchObject({
          action: 'dispatch',
          phase: 'rework',
          failedRounds: 3,
        });
        const fourth = createSampleDoc({ status: 'In progress', extraCallouts: failedRounds(4) });
        expect(evaluateTaskContent(fourth, undefined, options)).toMatchObject({
          action: 'halt',
          reason: 'REWORK_CAP_EXCEEDED',
          failedRounds: 4,
          maxReworkRounds: 4,
        });
      });

      it('lets an explicit maxReworkRounds override the pipeline', () => {
        const content = createSampleDoc({ status: 'In progress', extraCallouts: failedRounds(2) });
        const decision = evaluateTaskContent(content, undefined, {
          pipeline: { ...mockPipeline, maxReviewRounds: 5 },
          maxReworkRounds: 2,
        });
        expect(decision).toMatchObject({ action: 'halt', maxReworkRounds: 2 });
      });
    });

    describe('review rounds counted from run records (M8.3·2)', () => {
      const failed = (heading: string) =>
        `<div class="callout callout--bad"><b>${heading}</b></div>`;
      // The first real run: one round headed Review, every later one headed Re-review.
      const asTheReviewerWroteThem = [
        failed('Re-review 2026-10-03 — confidence 62'),
        failed('RE-REVIEW 2026-10-02 &mdash; confidence 64'),
        failed('Review 2026-10-01 — confidence 70'),
      ].join('\n');
      // Headings the parser cannot read at all.
      const unreadable = (count: number) =>
        Array.from({ length: count }, (_, round) =>
          failed(`Round ${round + 1}: not good enough`),
        ).join('\n');
      const inProgress = (extraCallouts: string) =>
        createSampleDoc({ status: 'In progress', extraCallouts });

      it('counts a heading that begins Re-review, from the report alone', () => {
        expect(countFailedReviewRounds(asTheReviewerWroteThem)).toBe(3);
        const decision = evaluateTaskContent(inProgress(asTheReviewerWroteThem), undefined, {
          pipeline: mockPipeline,
        });
        expect(decision).toMatchObject({
          action: 'halt',
          reason: 'REWORK_CAP_EXCEEDED',
          failedRounds: 3,
          maxReworkRounds: 3,
        });
      });

      it('counts a round the report does not show, from the records', () => {
        const content = inProgress(unreadable(3));
        expect(countFailedReviewRounds(content)).toBe(0);
        // No record: an In progress report with no readable round is an interrupted implement.
        expect(evaluateTaskContent(content)).toMatchObject({
          action: 'halt',
          reason: 'INTERRUPTED_IMPLEMENTATION',
        });
        expect(
          evaluateTaskContent(content, undefined, { recordedFailedRounds: () => 0 }),
        ).toMatchObject({ action: 'halt', reason: 'INTERRUPTED_IMPLEMENTATION' });
        // One and two recorded rounds go to rework; the third reaches the limit.
        for (const recorded of [1, 2]) {
          expect(
            evaluateTaskContent(content, undefined, {
              pipeline: mockPipeline,
              recordedFailedRounds: () => recorded,
            }),
          ).toMatchObject({ action: 'dispatch', phase: 'rework', failedRounds: recorded });
        }
        expect(
          evaluateTaskContent(content, undefined, {
            pipeline: mockPipeline,
            recordedFailedRounds: () => 3,
          }),
        ).toMatchObject({
          action: 'halt',
          reason: 'REWORK_CAP_EXCEEDED',
          failedRounds: 3,
          maxReworkRounds: 3,
          message: 'Halted: Rework attempt cap exceeded (3/3 failed review rounds).',
        });
      });

      it('takes the larger count when the records and the report disagree', () => {
        const oneHeading = inProgress(failed('Review 2026-10-01 — confidence 70'));
        // Three records, one heading.
        expect(
          evaluateTaskContent(oneHeading, undefined, { recordedFailedRounds: () => 3 }),
        ).toMatchObject({ action: 'halt', reason: 'REWORK_CAP_EXCEEDED', failedRounds: 3 });
        // One record, three headings: a lost database, or reviews made outside Baymax.
        expect(
          evaluateTaskContent(inProgress(asTheReviewerWroteThem), undefined, {
            recordedFailedRounds: () => 1,
          }),
        ).toMatchObject({ action: 'halt', reason: 'REWORK_CAP_EXCEEDED', failedRounds: 3 });
        // Two records, one heading: the larger number is the count, not the sum.
        expect(
          evaluateTaskContent(oneHeading, undefined, { recordedFailedRounds: () => 2 }),
        ).toMatchObject({ action: 'dispatch', phase: 'rework', failedRounds: 2 });
      });

      it('holds the pipeline limit against the recorded count', () => {
        const options = (recorded: number) => ({
          pipeline: { ...mockPipeline, maxReviewRounds: 5 },
          recordedFailedRounds: () => recorded,
        });
        const content = inProgress(unreadable(1));
        expect(evaluateTaskContent(content, undefined, options(4))).toMatchObject({
          action: 'dispatch',
          phase: 'rework',
        });
        expect(evaluateTaskContent(content, undefined, options(5))).toMatchObject({
          action: 'halt',
          reason: 'REWORK_CAP_EXCEEDED',
          failedRounds: 5,
          maxReworkRounds: 5,
        });
      });

      it('reads the records only for a report at In progress', () => {
        let reads = 0;
        const options = { recordedFailedRounds: () => ((reads += 1), 9) };
        for (const status of ['Open', 'Ready', 'In Review', 'QA', 'Done']) {
          const decision = evaluateTaskContent(createSampleDoc({ status }), undefined, options);
          expect(decision.action).not.toBe('halt');
        }
        expect(reads).toBe(0);
      });
    });

    it('halts with INTERRUPTED_IMPLEMENTATION when In progress has no review feedback callouts', () => {
      const content = createSampleDoc({ status: 'In progress' });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('INTERRUPTED_IMPLEMENTATION');
        expect(decision.message).toContain('interrupted implementation');
      }
    });

    it('halts with BLOCKED_SELF_CHECK when In progress contains Blocked on self-check callout', () => {
      const extraCallouts = `
        <div class="callout callout--warn">
          <b>Blocked on self-check</b>
          <ul><li>npm run lint failed</li></ul>
        </div>
      `;
      const content = createSampleDoc({ status: 'In progress', extraCallouts });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('BLOCKED_SELF_CHECK');
        expect(decision.message).toContain('blocked on local CI self-check failures');
      }
    });

    it('ignores passing review callouts when counting failed rounds', () => {
      const extraCallouts = `
        <div class="callout callout--good">
          <b>Review 2026-09-22 — confidence 100 — promoted to QA</b>
        </div>
      `;
      expect(countFailedReviewRounds(extraCallouts)).toBe(0);
    });
  });

  describe('Clarification & Human Intervention Halts', () => {
    it('halts when task contains <!-- CLARIFY ... --> comment and extracts questions', () => {
      const comment = `
        <!-- CLARIFY
          1. Should GET /api/pipelines include deleted presets?
          2. What effort level should default to if omitted?
        -->
      `;
      const content = createSampleDoc({ status: 'Ready', extraCallouts: comment });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('NEEDS_CLARIFICATION');
        expect(decision.clarificationQuestions).toHaveLength(2);
        expect(decision.clarificationQuestions).toContain(
          'Should GET /api/pipelines include deleted presets?',
        );
        expect(decision.clarificationQuestions).toContain(
          'What effort level should default to if omitted?',
        );
      }
    });

    it('halts when status badge is Needs clarification', () => {
      const content = createSampleDoc({ status: 'Needs clarification' });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('NEEDS_CLARIFICATION');
      }
    });

    it('halts when task contains Needs human input callout', () => {
      const extraCallouts = `
        <div class="callout callout--warn">
          <b>Needs human input</b> — Ambiguity in model parameters.
        </div>
      `;
      const content = createSampleDoc({ status: 'In progress', extraCallouts });
      const decision = evaluateTaskContent(content);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('NEEDS_CLARIFICATION');
      }
    });
  });

  describe('File-based Evaluation & Determinism', () => {
    it('reads and evaluates task HTML document from disk file', async () => {
      const taskFile = path.join(tempDir, 'task-test.html');
      await fs.writeFile(taskFile, createSampleDoc({ status: 'Ready' }), 'utf-8');

      const decision = await evaluateTaskFile(taskFile, { pipeline: mockPipeline });
      expect(decision.action).toBe('dispatch');
      if (decision.action === 'dispatch') {
        expect(decision.phase).toBe('implement');
        expect(decision.stageConfig?.harness).toBe('agy');
      }
    });

    it('returns MISSING_TASK_FILE halt decision when file does not exist', async () => {
      const missingFile = path.join(tempDir, 'non-existent-task.html');
      const decision = await evaluateTaskFile(missingFile);

      expect(decision.action).toBe('halt');
      if (decision.action === 'halt') {
        expect(decision.reason).toBe('MISSING_TASK_FILE');
        expect(decision.message).toContain('Could not read task document file');
      }
    });

    it('produces identical deterministic outputs across repeated evaluations without volatile state', async () => {
      const taskFile = path.join(tempDir, 'task-state.html');
      await fs.writeFile(taskFile, createSampleDoc({ status: 'In Review' }), 'utf-8');

      const sm1 = new DrainStateMachine({ pipeline: mockPipeline });
      const d1 = await sm1.evaluateFile(taskFile);

      // Simulate crash and fresh instance
      const sm2 = new DrainStateMachine({ pipeline: mockPipeline });
      const d2 = await sm2.evaluateFile(taskFile);

      expect(d1).toEqual(d2);
      expect(d1.action).toBe('dispatch');
      if (d1.action === 'dispatch') {
        expect(d1.phase).toBe('review');
      }
    });

    it('extracts real Window Tide task document statuses from existing docs/tasks directory', async () => {
      const realTaskPath = path.resolve(
        process.cwd(),
        'docs/tasks/m3/m3.1-saved-pipeline-preset-engine/task-sqlite-schema-pipeline-presets.html',
      );
      const decision = await evaluateTaskFile(realTaskPath);

      expect(decision.action).toBe('complete');
      if (decision.action === 'complete') {
        expect(decision.taskStatus).toBe('Done');
      }
    });
  });

  describe('Helper Utilities', () => {
    it('extractClarificationQuestions handles empty or unformatted comments gracefully', () => {
      expect(extractClarificationQuestions('No comments here')).toEqual([]);
      expect(extractClarificationQuestions('<!-- CLARIFY -->')).toEqual([]);
      expect(extractClarificationQuestions('<!-- CLARIFY\n   \n-->')).toEqual([]);
    });

    it('extractClarificationQuestions keeps a wrapped list item as one question', () => {
      const comment = `<!-- CLARIFY
        1. Run-size limit. What is the maximum number of roles
           per run?
           Proposed default: 200 roles, and return 400 over
           the cap.
        2. Concurrency. Can two runs overlap?
      -->`;
      expect(extractClarificationQuestions(comment)).toEqual([
        'Run-size limit. What is the maximum number of roles per run? Proposed default: 200 roles, and return 400 over the cap.',
        'Concurrency. Can two runs overlap?',
      ]);
    });

    it('extractClarificationQuestions keeps bullets nested in a numbered item', () => {
      const comment = `<!-- CLARIFY
        1. Which store?
           - SQLite
           - Postgres
        2. Which port?
      -->`;
      expect(extractClarificationQuestions(comment)).toEqual([
        'Which store? - SQLite - Postgres',
        'Which port?',
      ]);
    });

    it('extractClarificationQuestions reads a bulleted list and a plain list', () => {
      expect(
        extractClarificationQuestions(
          '<!-- CLARIFY\n  - Which store?\n    SQLite?\n  - Port?\n-->',
        ),
      ).toEqual(['Which store? SQLite?', 'Port?']);
      expect(extractClarificationQuestions('<!-- CLARIFY\n  Which store?\n  Port?\n-->')).toEqual([
        'Which store?',
        'Port?',
      ]);
    });

    it('resolvePhaseStage maps all drain phases accurately', () => {
      expect(resolvePhaseStage('refine', mockPipeline)).toEqual(mockPipeline.refine);
      expect(resolvePhaseStage('implement', mockPipeline)).toEqual(mockPipeline.implement);
      expect(resolvePhaseStage('review', mockPipeline)).toEqual(mockPipeline.review);
      expect(resolvePhaseStage('rework', mockPipeline)).toEqual(mockPipeline.rework);
      expect(resolvePhaseStage('finalize', mockPipeline)).toBeUndefined();
      expect(resolvePhaseStage('refine', undefined)).toBeUndefined();
    });
  });
});
