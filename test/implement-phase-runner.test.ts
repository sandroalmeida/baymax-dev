import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runImplementationPhase, buildImplementationPrompt } from '../src/orchestrator/index.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';
import * as gitModule from '../src/catalog/git.js';

describe('Implementation Phase Runner', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-implement-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const createSampleTask = async (
    fileName: string,
    status = 'Ready',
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

  it('builds canonical implementation prompt with task file path', () => {
    const prompt = buildImplementationPrompt('docs/tasks/task-bar.html');
    expect(prompt).toBe('/implement-report docs/tasks/task-bar.html');
  });

  it('completes successfully when task transitions to In Review and git commits remain unchanged', async () => {
    const taskPath = await createSampleTask('task-impl-1.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        // Implementation transitions task to In Review
        await createSampleTask('task-impl-1.html', 'In Review');
        return {
          exitCode: 0,
          stdout: 'Implemented task successfully',
          stderr: '',
          durationMs: 250,
        };
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('In Review');
    expect(result.shouldHalt).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.initialCommitSha).toBe('commit-sha-123456');
    expect(result.finalCommitSha).toBe('commit-sha-123456');
    expect(result.stdout).toContain('Implemented task successfully');
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      `/implement-report ${taskPath}`,
      tempDir,
      expect.anything(),
    );
  });

  it('halts with UNAUTHORIZED_COMMITS_DETECTED when HEAD commit moves during implementation', async () => {
    const taskPath = await createSampleTask('task-impl-2.html', 'Ready');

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
        await createSampleTask('task-impl-2.html', 'In Review');
        return {
          exitCode: 0,
          stdout: 'Created commits on main',
          stderr: '',
          durationMs: 200,
        };
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
    expect(result.initialCommitSha).toBe('commit-sha-initial');
    expect(result.finalCommitSha).toBe('commit-sha-advanced');
    expect(result.error).toContain(
      'Unauthorized git commits detected on main during implementation',
    );
    expect(result.error).toContain('commit-sha-initial to commit-sha-advanced');
  });

  it('skips git commit validation when skipGitCheck is true', async () => {
    const taskPath = await createSampleTask('task-impl-skip-git.html', 'Ready');
    const gitSpy = vi.spyOn(gitModule, 'execGit');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-impl-skip-git.html', 'In Review');
        return {
          exitCode: 0,
          stdout: 'Implemented with skipped git check',
          stderr: '',
          durationMs: 100,
        };
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      skipGitCheck: true,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('In Review');
    expect(gitSpy).not.toHaveBeenCalled();
  });

  it('halts with BLOCKED_SELF_CHECK when task reports self-check block', async () => {
    const taskPath = await createSampleTask('task-impl-3.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-impl-3.html',
          'In progress',
          `<div class="callout callout--danger">
            <b>Blocked on self-check</b>
            <p>Self check failed due to breaking regression in api.</p>
          </div>`,
        );
        return {
          exitCode: 0,
          stdout: 'Self check failed',
          stderr: '',
          durationMs: 180,
        };
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('BLOCKED_SELF_CHECK');
    expect(result.taskStatus).toBe('In progress');
    expect(result.error).toMatch(/blocked on local CI self-check/i);
  });

  it('halts with HARNESS_EXECUTION_FAILED when harness exits non-zero', async () => {
    const taskPath = await createSampleTask('task-impl-4.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 2,
        stdout: '',
        stderr: 'Fatal error: harness timed out',
        durationMs: 500,
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.exitCode).toBe(2);
    expect(result.error).toContain('Harness process failed with exit code 2');
  });

  it('halts with USAGE_LIMIT_REACHED when the failed run names a usage limit (M10.3·5)', async () => {
    const taskPath = await createSampleTask('task-impl-usage.html', 'Ready');
    vi.spyOn(gitModule, 'execGit').mockResolvedValue({ stdout: 'commit-sha-123456\n', stderr: '' });
    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: {
        kind: 'codex',
        name: 'Mock Codex',
        execute: vi.fn().mockResolvedValue({
          exitCode: 1,
          stdout: '',
          stderr: "You've hit your usage limit. Try again later.",
          durationMs: 5,
        }),
      },
      workingDirectory: tempDir,
      stageConfig: { harness: 'codex', model: 'gpt' },
    });
    expect(result.haltReason).toBe('USAGE_LIMIT_REACHED');
    expect(result.error).toBe(
      "The codex account reached a usage limit: You've hit your usage limit. Try again later.",
    );
  });

  it('halts with HARNESS_EXECUTION_FAILED when harness throws an unexpected exception', async () => {
    const taskPath = await createSampleTask('task-impl-5.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockRejectedValue(new Error('Process spawn error')),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('Process spawn error');
  });

  it('halts with STATUS_UNCHANGED when status remains Ready after exit code 0', async () => {
    const taskPath = await createSampleTask('task-impl-6a.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: 'No edits made',
        stderr: '',
        durationMs: 120,
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('STATUS_UNCHANGED');
    expect(result.taskStatus).toBe('Ready');
    expect(result.error).toContain("Task status remained 'Ready'");
  });

  it('halts with STATUS_UNCHANGED when status remains In progress after exit code 0', async () => {
    const taskPath = await createSampleTask('task-impl-6b.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-impl-6b.html', 'In progress');
        return {
          exitCode: 0,
          stdout: 'Still in progress',
          stderr: '',
          durationMs: 120,
        };
      }),
    };

    const result = await runImplementationPhase({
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

  it('halts with UNEXPECTED_STATUS when task transitions to an invalid status like Open', async () => {
    const taskPath = await createSampleTask('task-impl-7.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-impl-7.html', 'Open');
        return {
          exitCode: 0,
          stdout: 'Reverted to open',
          stderr: '',
          durationMs: 120,
        };
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('UNEXPECTED_STATUS');
    expect(result.taskStatus).toBe('Open');
    expect(result.error).toContain("Unexpected task status 'Open'");
  });

  it('forwards streaming stdout and stderr chunks in real time', async () => {
    const taskPath = await createSampleTask('task-impl-8.html', 'Ready');
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async (_prompt, _cwd, options) => {
        options?.onStdoutChunk?.('impl chunk 1 ');
        options?.onStdoutChunk?.('impl chunk 2');
        options?.onStderrChunk?.('impl warn 1');
        await createSampleTask('task-impl-8.html', 'In Review');
        return {
          exitCode: 0,
          stdout: 'impl chunk 1 impl chunk 2',
          stderr: 'impl warn 1',
          durationMs: 80,
        };
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      onStdoutChunk: (chunk) => stdoutChunks.push(chunk),
      onStderrChunk: (chunk) => stderrChunks.push(chunk),
    });

    expect(result.success).toBe(true);
    expect(stdoutChunks).toEqual(['impl chunk 1 ', 'impl chunk 2']);
    expect(stderrChunks).toEqual(['impl warn 1']);
  });

  it('passes stage configuration parameters to executeOptions', async () => {
    const taskPath = await createSampleTask('task-impl-9.html', 'Ready');

    vi.spyOn(gitModule, 'execGit').mockResolvedValue({
      stdout: 'commit-sha-123456\n',
      stderr: '',
    });

    const mockAdapter: HarnessAdapter = {
      kind: 'codex',
      name: 'Mock Codex',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-impl-9.html', 'In Review');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 90,
        };
      }),
    };

    await runImplementationPhase({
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
      `/implement-report ${taskPath}`,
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
      execute: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 10,
      }),
    };

    const result = await runImplementationPhase({
      taskFilePath: missingPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('MISSING_TASK_FILE');
    expect(mockAdapter.execute).not.toHaveBeenCalled();
  });

  it('halts immediately if task file is already in a halt state before execution', async () => {
    const taskPath = await createSampleTask(
      'task-impl-preflight-halt.html',
      'In progress',
      `<div class="callout callout--danger">
        <b>Blocked on self-check</b>
        <p>Already blocked</p>
      </div>`,
    );

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn(),
    };

    const result = await runImplementationPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('BLOCKED_SELF_CHECK');
    expect(mockAdapter.execute).not.toHaveBeenCalled();
  });
});
