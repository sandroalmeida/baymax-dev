import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runReworkPhase, buildReworkPrompt } from '../src/orchestrator/index.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';
import * as gitModule from '../src/catalog/git.js';

describe('Rework Phase Runner', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-rework-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const createSampleTask = async (
    fileName: string,
    status = 'In progress',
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

  it('builds canonical rework prompt with task file path', () => {
    const prompt = buildReworkPrompt('docs/tasks/task-baz.html');
    expect(prompt).toBe('/address-report-review docs/tasks/task-baz.html');
  });

  it('completes successfully when task transitions to In Review and git commits remain unchanged', async () => {
    const taskPath = await createSampleTask(
      'task-rew-1.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
        <p>Fix regression.</p>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-rework-1\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-rew-1.html', 'In Review');
        return {
          exitCode: 0,
          stdout: 'Addressed review comments',
          stderr: '',
          durationMs: 200,
        };
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('In Review');
    expect(result.shouldHalt).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.initialCommitSha).toBe('commit-sha-rework-1');
    expect(result.finalCommitSha).toBe('commit-sha-rework-1');
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      `/address-report-review ${taskPath}`,
      tempDir,
      expect.anything(),
    );
  });

  it('halts with UNAUTHORIZED_COMMITS_DETECTED when git commits are made on main during rework', async () => {
    const taskPath = await createSampleTask(
      'task-rew-2.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 65</b>
      </div>`,
    );

    let gitCallCount = 0;
    vi.spyOn(gitModule, 'execGit').mockImplementation(async () => {
      gitCallCount++;
      if (gitCallCount === 1) {
        return { stdout: 'commit-sha-initial\n', stderr: '' };
      }
      return { stdout: 'commit-sha-advanced\n', stderr: '' };
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-rew-2.html', 'In Review');
        return {
          exitCode: 0,
          stdout: 'Created commits on main during rework',
          stderr: '',
          durationMs: 150,
        };
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
    expect(result.initialCommitSha).toBe('commit-sha-initial');
    expect(result.finalCommitSha).toBe('commit-sha-advanced');
    expect(result.error).toContain('Unauthorized git commits detected on main during rework');
  });

  it('halts immediately with REWORK_CAP_EXCEEDED when rework attempt cap is reached', async () => {
    const taskPath = await createSampleTask(
      'task-rew-3.html',
      'In progress',
      `<div class="callout callout--bad"><b>Review 2026-09-20 — confidence 60</b></div>
       <div class="callout callout--bad"><b>Review 2026-09-21 — confidence 65</b></div>
       <div class="callout callout--bad"><b>Review 2026-09-22 — confidence 70</b></div>`,
    );

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn(),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('REWORK_CAP_EXCEEDED');
    expect(result.error).toContain('Rework attempt cap exceeded');
    expect(mockAdapter.execute).not.toHaveBeenCalled();
  });

  it('halts with BLOCKED_SELF_CHECK when rework reports blocked self-check', async () => {
    const taskPath = await createSampleTask(
      'task-rew-4.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rew-4.html',
          'In progress',
          `<div class="callout callout--bad"><b>Review 2026-09-22 — confidence 70</b></div>
           <div class="callout callout--danger"><b>Blocked on self-check</b></div>`,
        );
        return {
          exitCode: 0,
          stdout: 'Self check failed after rework',
          stderr: '',
          durationMs: 120,
        };
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('BLOCKED_SELF_CHECK');
    expect(result.error).toContain('blocked on local CI self-check failures');
  });

  it('halts with NEEDS_CLARIFICATION when task requests human clarification during rework', async () => {
    const taskPath = await createSampleTask(
      'task-rew-5.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-rew-5.html',
          'In progress',
          `<div class="callout callout--bad"><b>Review 2026-09-22 — confidence 70</b></div>
           <div class="callout callout--warn"><b>Needs human input</b></div>`,
        );
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 100,
        };
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('NEEDS_CLARIFICATION');
    expect(result.error).toContain('human clarification input');
  });

  it('halts with HARNESS_EXECUTION_FAILED when harness process exits non-zero', async () => {
    const taskPath = await createSampleTask(
      'task-rew-6.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 2,
        stdout: '',
        stderr: 'Fatal error executing rework',
        durationMs: 180,
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.exitCode).toBe(2);
    expect(result.error).toContain('Rework harness process failed with exit code 2');
  });

  it('halts with USAGE_LIMIT_REACHED when the failed run names a usage limit (M10.3·5)', async () => {
    const taskPath = await createSampleTask(
      'task-rew-usage.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );
    vi.spyOn(gitModule, 'execGit').mockResolvedValue({ stdout: 'commit-sha-123\n', stderr: '' });
    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: {
        kind: 'opencode',
        name: 'Mock OpenCode',
        execute: vi.fn().mockResolvedValue({
          exitCode: 1,
          stdout: '',
          stderr: 'Error: monthly quota exceeded',
          durationMs: 5,
        }),
      },
      workingDirectory: tempDir,
      stageConfig: { harness: 'opencode', model: 'm' },
    });
    expect(result.haltReason).toBe('USAGE_LIMIT_REACHED');
    expect(result.error).toBe(
      'The opencode account reached a usage limit: Error: monthly quota exceeded',
    );
  });

  it('halts with HARNESS_EXECUTION_FAILED when harness adapter throws an exception', async () => {
    const taskPath = await createSampleTask(
      'task-rew-7.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockRejectedValue(new Error('Process disconnected')),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('Process disconnected');
  });

  it('halts with STATUS_UNCHANGED when status remains In progress after exit code 0', async () => {
    const taskPath = await createSampleTask(
      'task-rew-8.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: 'No changes made',
        stderr: '',
        durationMs: 90,
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('STATUS_UNCHANGED');
    expect(result.taskStatus).toBe('In progress');
    expect(result.error).toContain("Task status remained 'In progress'");
  });

  it('halts with UNEXPECTED_STATUS when task is mutated to an invalid status', async () => {
    const taskPath = await createSampleTask(
      'task-rew-9.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-rew-9.html', 'Open');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 80,
        };
      }),
    };

    const result = await runReworkPhase({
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
    const taskPath = await createSampleTask(
      'task-rew-10.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async (_prompt, _cwd, options) => {
        options?.onStdoutChunk?.('rework chunk 1 ');
        options?.onStdoutChunk?.('rework chunk 2');
        options?.onStderrChunk?.('rework warn 1');
        await createSampleTask('task-rew-10.html', 'In Review');
        return {
          exitCode: 0,
          stdout: 'rework chunk 1 rework chunk 2',
          stderr: 'rework warn 1',
          durationMs: 70,
        };
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      onStdoutChunk: (chunk) => stdoutChunks.push(chunk),
      onStderrChunk: (chunk) => stderrChunks.push(chunk),
    });

    expect(result.success).toBe(true);
    expect(stdoutChunks).toEqual(['rework chunk 1 ', 'rework chunk 2']);
    expect(stderrChunks).toEqual(['rework warn 1']);
  });

  it('passes stage configuration parameters to executeOptions', async () => {
    const taskPath = await createSampleTask(
      'task-rew-11.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'codex',
      name: 'Mock Codex',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-rew-11.html', 'In Review');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 80,
        };
      }),
    };

    await runReworkPhase({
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
      `/address-report-review ${taskPath}`,
      tempDir,
      expect.objectContaining({
        model: 'o3-mini',
        reasoningEffort: 'high',
        endpoint: 'http://llm-server:8080',
        timeoutMs: 60000,
      }),
    );
  });

  it('skips git commit validation when skipGitCheck is true', async () => {
    const taskPath = await createSampleTask(
      'task-rew-12.html',
      'In progress',
      `<div class="callout callout--bad">
        <b>Review 2026-09-22 — confidence 70</b>
      </div>`,
    );
    const gitSpy = vi.spyOn(gitModule, 'execGit');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-rew-12.html', 'In Review');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 50,
        };
      }),
    };

    const result = await runReworkPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      skipGitCheck: true,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('In Review');
    expect(gitSpy).not.toHaveBeenCalled();
  });

  it('halts with MISSING_TASK_FILE if task file is missing before execution', async () => {
    const missingPath = path.join(tempDir, 'does-not-exist.html');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn(),
    };

    const result = await runReworkPhase({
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
