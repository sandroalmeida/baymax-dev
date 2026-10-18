import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  runRefinementPhase,
  resolveHarnessAdapter,
  buildRefinementPrompt,
} from '../src/orchestrator/index.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { OpenCodeAdapter } from '../src/supervisor/adapters/opencode.js';

describe('Refinement Phase Runner', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-refine-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const createSampleTask = async (
    fileName: string,
    status = 'Open',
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

  it('builds canonical refinement prompt with task file path', () => {
    const prompt = buildRefinementPrompt('docs/tasks/task-foo.html');
    expect(prompt).toBe('/refine-report docs/tasks/task-foo.html');
  });

  it('resolves correct adapter based on stageConfig harness', () => {
    const claudeAdapter = resolveHarnessAdapter({
      harness: 'claude-code',
      model: 'claude-3-7-sonnet',
    });
    expect(claudeAdapter).toBeInstanceOf(ClaudeCodeAdapter);

    const claudeAliasAdapter = resolveHarnessAdapter({
      harness: 'claude',
      model: 'claude-3-7-sonnet',
    });
    expect(claudeAliasAdapter).toBeInstanceOf(ClaudeCodeAdapter);

    const codexAdapter = resolveHarnessAdapter({
      harness: 'codex',
      model: 'o3-mini',
      effort: 'high',
    });
    expect(codexAdapter).toBeInstanceOf(CodexAdapter);

    const opencodeAdapter = resolveHarnessAdapter({
      harness: 'opencode',
      model: 'deepseek-coder',
    });
    expect(opencodeAdapter).toBeInstanceOf(OpenCodeAdapter);
  });

  it('completes successfully when task transitions to Ready', async () => {
    const taskPath = await createSampleTask('task-1.html', 'Open');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        // Mutate task file to Ready
        await createSampleTask('task-1.html', 'Ready');
        return {
          exitCode: 0,
          stdout: 'Refined task successfully',
          stderr: '',
          durationMs: 150,
        };
      }),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.taskStatus).toBe('Ready');
    expect(result.shouldHalt).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Refined task successfully');
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      `/refine-report ${taskPath}`,
      tempDir,
      expect.anything(),
    );
  });

  it('halts with NEEDS_CLARIFICATION when task transitions to Needs clarification', async () => {
    const taskPath = await createSampleTask('task-2.html', 'Open');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask(
          'task-2.html',
          'Needs clarification',
          `<!-- CLARIFY
            1. What database schema should be used?
            2. Should we support SQLite?
          -->`,
        );
        return {
          exitCode: 0,
          stdout: 'Needs human input before proceeding',
          stderr: '',
          durationMs: 120,
        };
      }),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('NEEDS_CLARIFICATION');
    expect(result.taskStatus).toBe('Needs clarification');
    expect(result.clarificationQuestions).toEqual([
      'What database schema should be used?',
      'Should we support SQLite?',
    ]);
  });

  it('halts with HARNESS_EXECUTION_FAILED when process exits non-zero', async () => {
    const taskPath = await createSampleTask('task-3.html', 'Open');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 1,
        stdout: '',
        stderr: 'Fatal error: connection reset by peer',
        durationMs: 80,
      }),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('Fatal error: connection reset by peer');
  });

  it('halts with USAGE_LIMIT_REACHED when a failed run names a usage limit (M10.3·5)', async () => {
    const taskPath = await createSampleTask('task-usage.html', 'Open');
    const failing = (result: Record<string, unknown>): HarnessAdapter => ({
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({ stdout: '', durationMs: 5, ...result }),
    });

    const limited = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: failing({
        exitCode: 1,
        stderr: 'warning: retrying\nFatal error: API rate limit exceeded',
      }),
      workingDirectory: tempDir,
      stageConfig: { harness: 'claude', model: 'claude-opus-5-5' },
    });
    expect(limited.haltReason).toBe('USAGE_LIMIT_REACHED');
    expect(limited.error).toBe(
      'The claude account reached a usage limit: Fatal error: API rate limit exceeded',
    );

    // A run stopped by its time limit keeps its reason, whatever it printed.
    const timedOut = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: failing({ exitCode: 124, timedOut: true, stderr: 'usage limit reached' }),
      workingDirectory: tempDir,
      timeoutMs: 1_000,
    });
    expect(timedOut.haltReason).toBe('HARNESS_EXECUTION_FAILED');
  });

  it('halts with STATUS_UNCHANGED when process exits 0 but disk status remains Open', async () => {
    const taskPath = await createSampleTask('task-4.html', 'Open');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: 'No edits made',
        stderr: '',
        durationMs: 50,
      }),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('STATUS_UNCHANGED');
    expect(result.exitCode).toBe(0);
    expect(result.error).toContain("Task status remained 'Open'");
  });

  it('halts with STATUS_UNCHANGED when process exits 0 but disk status remains Proposed', async () => {
    const taskPath = await createSampleTask('task-4b.html', 'Proposed');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 40,
      }),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('STATUS_UNCHANGED');
  });

  it('halts with UNEXPECTED_STATUS when task is mutated to an invalid status for refinement', async () => {
    const taskPath = await createSampleTask('task-5.html', 'Open');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-5.html', 'Done');
        return {
          exitCode: 0,
          stdout: 'Unexpectedly marked done',
          stderr: '',
          durationMs: 50,
        };
      }),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('UNEXPECTED_STATUS');
    expect(result.error).toContain("Unexpected task status 'Done'");
  });

  it('forwards streaming stdout and stderr chunks in real time', async () => {
    const taskPath = await createSampleTask('task-6.html', 'Open');
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockImplementation(async (_prompt, _cwd, options) => {
        options?.onStdoutChunk?.('chunk 1 ');
        options?.onStdoutChunk?.('chunk 2');
        options?.onStderrChunk?.('warn 1');
        await createSampleTask('task-6.html', 'Ready');
        return {
          exitCode: 0,
          stdout: 'chunk 1 chunk 2',
          stderr: 'warn 1',
          durationMs: 60,
        };
      }),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      onStdoutChunk: (chunk) => stdoutChunks.push(chunk),
      onStderrChunk: (chunk) => stderrChunks.push(chunk),
    });

    expect(result.success).toBe(true);
    expect(stdoutChunks).toEqual(['chunk 1 ', 'chunk 2']);
    expect(stderrChunks).toEqual(['warn 1']);
  });

  it('handles adapter throwing an unexpected exception', async () => {
    const taskPath = await createSampleTask('task-7.html', 'Open');

    const mockAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      execute: vi.fn().mockRejectedValue(new Error('Process spawn ENOENT')),
    };

    const result = await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(result.error).toContain('Process spawn ENOENT');
  });

  it('passes stage configuration parameters to executeOptions', async () => {
    const taskPath = await createSampleTask('task-8.html', 'Open');

    const mockAdapter: HarnessAdapter = {
      kind: 'codex',
      name: 'Mock Codex',
      execute: vi.fn().mockImplementation(async () => {
        await createSampleTask('task-8.html', 'Ready');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 70,
        };
      }),
    };

    await runRefinementPhase({
      taskFilePath: taskPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
      stageConfig: {
        harness: 'codex',
        model: 'gpt-4o',
        effort: 'high',
        parameters: { endpoint: 'http://llm-server:8080', timeoutMs: 60000 },
      },
    });

    expect(mockAdapter.execute).toHaveBeenCalledWith(
      `/refine-report ${taskPath}`,
      tempDir,
      expect.objectContaining({
        model: 'gpt-4o',
        reasoningEffort: 'high',
        endpoint: 'http://llm-server:8080',
        timeoutMs: 60000,
      }),
    );
  });

  it('halts with MISSING_TASK_FILE if task file is missing', async () => {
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

    const result = await runRefinementPhase({
      taskFilePath: missingPath,
      adapter: mockAdapter,
      workingDirectory: tempDir,
    });

    expect(result.success).toBe(false);
    expect(result.shouldHalt).toBe(true);
    expect(result.haltReason).toBe('MISSING_TASK_FILE');
  });
});
