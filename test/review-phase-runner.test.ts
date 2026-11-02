import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runReviewPhase, buildReviewPrompt } from '../src/orchestrator/index.js';
import { withUnattendedRun } from '../src/orchestrator/phases/unattendedRun.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

describe('Review Phase Runner', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-review-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const createSampleTask = async (
    fileName: string,
    status = 'In Review',
    extraContent = '',
  ): Promise<string> => {
    const filePath = path.join(tempDir, fileName);
    const content = `<!doctype html>
<html>
<head><title>Task</title></head>
<body>
<main>
  <header>
    <div class="meta-row">
      <span><b>Status</b> <span class="badge">${status}</span></span>
    </div>
  </header>
  ${extraContent}
</main>
</body>
</html>`;
    await fs.writeFile(filePath, content, 'utf8');
    return filePath;
  };

  const createSampleWriteup = async (
    fileName: string,
    confidence = 95,
    verdict = 'Approved → QA',
    extraComments = '',
  ): Promise<string> => {
    const filePath = path.join(tempDir, fileName);
    const content = `<!doctype html>
<html>
<head><title>PR writeup</title></head>
<body>
<main>
  <h2>Review</h2>
  <div class="callout callout--good">
    <b>Review 2026-09-23 — confidence ${confidence} — ${verdict}</b>
    <p>Great work. All criteria verified.</p>
  </div>
  <div class="general-comments">
    ${extraComments}
  </div>
</main>
</body>
</html>`;
    await fs.writeFile(filePath, content, 'utf8');
    return filePath;
  };

  it('builds canonical review prompt with task file path', () => {
    const prompt = buildReviewPrompt('docs/tasks/task-foo.html');
    expect(prompt).toBe('/review-report docs/tasks/task-foo.html');
  });

  it('completes successfully and promotes to QA when confidence >= 90', async () => {
    const taskPath = await createSampleTask('task-rev-1.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rev-1.html',
          'QA',
          `<div class="callout callout--good">
            <b>Review 2026-09-23 — confidence 95 — promoted to QA</b>
            <p>Verification clean.</p>
          </div>`,
        );
        return {
          exitCode: 0,
          stdout: 'Review complete: promoted to QA',
          stderr: '',
          durationMs: 200,
        };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('QA');
    expect(result.shouldHalt).toBe(false);
    expect(result.confidence).toBe(95);
    expect(result.verdict).toBe('Promoted to QA');
    expect(result.exitCode).toBe(0);
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      withUnattendedRun(`/review-report ${taskPath}`),
      tempDir,
      expect.anything(),
    );
  });

  it('completes successfully and returns to In progress for rework when confidence < 90', async () => {
    const taskPath = await createSampleTask('task-rev-2.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rev-2.html',
          'In progress',
          `<div class="callout callout--bad">
            <b>Review 2026-09-23 — confidence 75 — Changes requested</b>
            <p>Missing boundary test.</p>
          </div>`,
        );
        return {
          exitCode: 0,
          stdout: 'Review complete: changes requested',
          stderr: '',
          durationMs: 190,
        };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('In progress');
    expect(result.shouldHalt).toBe(false);
    expect(result.confidence).toBe(75);
    expect(result.verdict).toBe('Changes requested');
  });

  it('discovers companion PR writeup linked via PR writeup callout and extracts review comments', async () => {
    await createSampleWriteup(
      'writeup-rev-3.html',
      92,
      'Approved → QA',
      `<div class="review-note review-note--nit">
        <div class="rn-head"><span class="rn-author">Review</span> <span class="rn-loc">src/foo.ts:10</span></div>
        <p>A minor formatting nit.</p>
      </div>`,
    );

    const taskPath = await createSampleTask(
      'task-rev-3.html',
      'In Review',
      `<div class="callout callout--good">
        <b>PR writeup:</b> <a href="writeup-rev-3.html"><code>writeup-rev-3.html</code></a>
      </div>`,
    );

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rev-3.html',
          'QA',
          `<div class="callout callout--good">
            <b>PR writeup:</b> <a href="writeup-rev-3.html"><code>writeup-rev-3.html</code></a>
          </div>
          <div class="callout callout--good">
            <b>Review 2026-09-23 — confidence 92 — promoted to QA</b>
            <p>LGTM.</p>
          </div>`,
        );
        return {
          exitCode: 0,
          stdout: 'Review completed',
          stderr: '',
          durationMs: 150,
        };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('QA');
    expect(result.confidence).toBe(92);
    expect(result.commentsCount).toBe(1);
  });

  it("gates on the report's own latest review, never on a writeup's confidence", async () => {
    const writeupPath = await createSampleWriteup('custom-writeup.html', 98, 'Approved → QA');
    const taskPath = await createSampleTask('task-rev-4.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rev-4.html',
          'QA',
          '<div class="callout callout--bad"><b>Review 2026-09-28 — confidence 80</b></div>',
        );
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 100 };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      writeupFilePath: writeupPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('REVIEW_GATE_FAILED');
    expect(result.confidence).toBe(80);
  });

  it('honors confidenceThreshold when gating QA', async () => {
    const taskPath = await createSampleTask('task-rev-threshold.html', 'In Review');
    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rev-threshold.html',
          'QA',
          '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 85 — promoted to QA</b></div>',
        );
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 100 };
      }),
    };
    const lenient = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      confidenceThreshold: 80,
    });
    expect(lenient.success).toBe(true);
    expect(lenient.confidence).toBe(85);

    await createSampleTask('task-rev-threshold.html', 'In Review');
    const strict = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });
    expect(strict.success).toBe(false);
    expect(strict.haltReason).toBe('REVIEW_GATE_FAILED');
  });

  it('ignores a Companions link to an external writeup when gating QA', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-external-writeup-'));
    try {
      const external = path.join(outside, 'external-pr-writeup.html');
      await fs.writeFile(
        external,
        '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 99 — Approved → QA</b></div>',
      );
      const taskPath = await createSampleTask('task-rev-ext.html', 'In Review');
      const mockAdapter: HarnessAdapter = {
        kind: 'claude',
        name: 'Mock Claude',
        execute: vi.fn().mockImplementation(async () => {
          await createSampleTask(
            'task-rev-ext.html',
            'QA',
            `<span><b>Companions</b> — <a href="${external}">writeup</a></span>` +
              '<div class="callout callout--bad"><b>Review 2026-09-28 — confidence 80</b></div>',
          );
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 100 };
        }),
      };

      const result = await runReviewPhase({
        taskFilePath: taskPath,
        adapter: mockAdapter,
        workingDirectory: tempDir,
      });

      expect(result.success).toBe(false);
      expect(result.haltReason).toBe('REVIEW_GATE_FAILED');
      expect(result.confidence).toBe(80);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('halts with NEEDS_CLARIFICATION when reviewer requests human clarification', async () => {
    const taskPath = await createSampleTask('task-rev-5.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rev-5.html',
          'In progress',
          `<div class="callout callout--warn">
            <b>Needs human input</b>
            <p>Is the external service required in offline mode?</p>
          </div>`,
        );
        return {
          exitCode: 0,
          stdout: 'Needs human input before review can finish',
          stderr: '',
          durationMs: 120,
        };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('NEEDS_CLARIFICATION');
    expect(result.error).toContain('human clarification input');
  });

  it('halts with REWORK_CAP_EXCEEDED when rework attempt cap is reached', async () => {
    const taskPath = await createSampleTask('task-rev-6.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rev-6.html',
          'In progress',
          `<div class="callout callout--bad">
            <b>Review 2026-09-20 — confidence 60 — Changes requested</b>
            <p>Round 1 fail</p>
          </div>
          <div class="callout callout--bad">
            <b>Review 2026-09-21 — confidence 65 — Changes requested</b>
            <p>Round 2 fail</p>
          </div>
          <div class="callout callout--bad">
            <b>Review 2026-09-22 — confidence 70 — Changes requested</b>
            <p>Round 3 fail</p>
          </div>`,
        );
        return {
          exitCode: 0,
          stdout: 'Failed round 3',
          stderr: '',
          durationMs: 140,
        };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('REWORK_CAP_EXCEEDED');
    expect(result.error).toContain('Rework attempt cap exceeded');
  });

  it('halts with HARNESS_EXECUTION_FAILED when harness exits non-zero', async () => {
    const taskPath = await createSampleTask('task-rev-7.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 1,
        stdout: '',
        stderr: 'Process crashed due to out of memory',
        durationMs: 250,
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('Review harness process failed with exit code 1');
  });

  it('halts with USAGE_LIMIT_REACHED when the failed run names a usage limit (M10.3·5)', async () => {
    const taskPath = await createSampleTask('task-rev-usage.html', 'In Review');
    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: {
        kind: 'claude',
        name: 'Mock Claude',
        execute: vi.fn().mockResolvedValue({
          exitCode: 1,
          stdout: '',
          stderr: 'Claude AI usage limit reached|1760000000',
          durationMs: 5,
        }),
      },
      workingDirectory: tempDir,
      stageConfig: { harness: 'claude', model: 'claude-opus-5-5' },
    });
    expect(result.haltReason).toBe('USAGE_LIMIT_REACHED');
    expect(result.error).toContain('usage limit reached');
  });

  it('halts with HARNESS_EXECUTION_FAILED when harness adapter throws an exception', async () => {
    const taskPath = await createSampleTask('task-rev-8.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockRejectedValue(new Error('Subagent socket closed')),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('Subagent socket closed');
  });

  it('halts with STATUS_UNCHANGED when status remains In Review after exit code 0', async () => {
    const taskPath = await createSampleTask('task-rev-9.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: 'No changes made to disk',
        stderr: '',
        durationMs: 80,
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('STATUS_UNCHANGED');
    expect(result.taskStatus).toBe('In Review');
    expect(result.error).toContain("Task status remained 'In Review'");
  });

  it('halts with UNEXPECTED_STATUS when task is mutated to an invalid status', async () => {
    const taskPath = await createSampleTask('task-rev-10.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-rev-10.html', 'Open');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 70,
        };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('UNEXPECTED_STATUS');
    expect(result.taskStatus).toBe('Open');
  });

  it('forwards streaming stdout and stderr chunks in real time', async () => {
    const taskPath = await createSampleTask('task-rev-11.html', 'In Review');
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async (_prompt, _cwd, options) => {
        options?.onStdoutChunk?.('rev chunk 1 ');
        options?.onStdoutChunk?.('rev chunk 2');
        options?.onStderrChunk?.('rev warn 1');
        await createSampleTask(
          'task-rev-11.html',
          'QA',
          `<div class="callout callout--good">
            <b>Review 2026-09-23 — confidence 90 — Promoted to QA</b>
            <p>LGTM.</p>
          </div>`,
        );
        return {
          exitCode: 0,
          stdout: 'rev chunk 1 rev chunk 2',
          stderr: 'rev warn 1',
          durationMs: 60,
        };
      }),
    };

    const result = await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      onStdoutChunk: (chunk) => stdoutChunks.push(chunk),
      onStderrChunk: (chunk) => stderrChunks.push(chunk),
    });

    expect(result.success).toBe(true);
    expect(stdoutChunks).toEqual(['rev chunk 1 ', 'rev chunk 2']);
    expect(stderrChunks).toEqual(['rev warn 1']);
  });

  it('passes stage configuration parameters to executeOptions', async () => {
    const taskPath = await createSampleTask('task-rev-12.html', 'In Review');

    const mockAdapter: HarnessAdapter = {
      kind: 'codex',
      name: 'Mock Codex',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-rev-12.html', 'QA');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 80,
        };
      }),
    };

    await runReviewPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      stageConfig: {
        harness: 'codex',
        model: 'o3-mini',
        effort: 'high',
        parameters: { endpoint: 'http://llm-server:8080', timeoutMs: 60000 },
      },
    });

    expect(mockAdapter.execute).toHaveBeenCalledWith(
      withUnattendedRun(`/review-report ${taskPath}`),
      tempDir,
      expect.objectContaining({
        model: 'o3-mini',
        reasoningEffort: 'high',
        endpoint: 'http://llm-server:8080',
        timeoutMs: 60000,
      }),
    );
  });

  it('halts with MISSING_TASK_FILE if task file is missing before execution', async () => {
    const missingPath = path.join(tempDir, 'does-not-exist.html');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn(),
    };

    const result = await runReviewPhase({
      taskFilePath: missingPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('MISSING_TASK_FILE');
    expect(mockAdapter.execute).not.toHaveBeenCalled();
  });
});
