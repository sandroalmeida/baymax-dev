import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InvalidStageParametersError,
  parseStageParameters,
} from '../src/orchestrator/stageParameters.js';
import { assertLoopbackBindHost, devProxyOrigin } from '../src/server/localAccess.js';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import { runImplementationPhase } from '../src/orchestrator/phases/implement.js';
import { runRefinementPhase } from '../src/orchestrator/phases/refine.js';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import { runReworkPhase } from '../src/orchestrator/phases/rework.js';
import { runFinalizeVerification } from '../src/orchestrator/phases/finalize.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

describe('Pipeline stage parameter allowlist at dispatch', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-stage-params-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('keeps only allowlisted keys and rejects everything else', () => {
    expect(parseStageParameters(undefined)).toEqual({});
    expect(parseStageParameters({ endpoint: 'http://llm-server:8080', timeoutMs: 1000 })).toEqual({
      endpoint: 'http://llm-server:8080',
      timeoutMs: 1000,
    });
    for (const parameters of [
      { binaryPath: '/bin/sh' },
      { extraArgs: ['-c', 'id'] },
      { env: { PATH: '/tmp' } },
      { dangerouslySkipPermissions: true },
      { apiKey: 'k' },
      { verifyCommand: 'id' },
      { model: 'other' },
      { endpoint: 'javascript:alert(1)' },
      { timeoutMs: -1 },
    ]) {
      expect(() => parseStageParameters(parameters)).toThrow(InvalidStageParametersError);
    }
  });

  it('refuses to build an adapter from a stored preset carrying a forbidden key', () => {
    for (const harness of ['claude-code', 'codex', 'opencode', 'homelab']) {
      expect(() =>
        resolveHarnessAdapter({
          harness,
          model: 'm',
          parameters: { binaryPath: '/bin/sh', extraArgs: ['-c', 'id'] },
        }),
      ).toThrow(InvalidStageParametersError);
    }
  });

  const reportWith = (status: string, extra = '') =>
    `<div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}`;
  const failedReview =
    '<div class="callout callout--bad"><b>Review 2026-09-27 — confidence 70</b></div>';

  it.each([
    ['refine', 'Open', '', runRefinementPhase],
    ['implement', 'Ready', '', runImplementationPhase],
    ['review', 'In Review', '', runReviewPhase],
    ['rework', 'In progress', failedReview, runReworkPhase],
  ] as const)(
    'halts the %s runner before the harness is invoked when stored parameters are forbidden',
    async (_phase, status, extra, run) => {
      const taskPath = path.join(tempDir, 'task-sample.html');
      await fs.writeFile(taskPath, reportWith(status, extra));
      const adapter: HarnessAdapter = { kind: 'codex', name: 'Mock', execute: vi.fn() };

      await expect(
        run({
          taskFilePath: taskPath,
          adapter,
          workingDirectory: tempDir,
          skipGitCheck: true,
          stageConfig: { harness: 'codex', model: 'm', parameters: { binaryPath: '/bin/sh' } },
        }),
      ).rejects.toThrow(InvalidStageParametersError);
      expect(adapter.execute).not.toHaveBeenCalled();
    },
  );

  it('never runs a verifyCommand stored in pipeline stage parameters during finalize', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tempDir });
    await fs.mkdir(path.join(tempDir, 'docs', 'tasks'), { recursive: true });
    await fs.mkdir(path.join(tempDir, 'docs', 'pr-writeups'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'docs', 'tasks', 'task-sample.html'), reportWith('QA'));
    await fs.writeFile(path.join(tempDir, 'docs', 'pr-writeups', 'sample-pr-writeup.html'), '<p/>');
    const marker = path.join(tempDir, 'verify-ran');

    const result = await runFinalizeVerification({
      taskFilePath: 'docs/tasks/task-sample.html',
      writeupFilePath: 'docs/pr-writeups/sample-pr-writeup.html',
      workingDirectory: tempDir,
      repoRoot: tempDir,
      stageConfig: {
        harness: 'codex',
        model: 'm',
        parameters: { verifyCommand: `touch ${marker}; exit 1` },
      },
    });

    expect(result.success).toBe(true);
    expect(result.testOutput).toBeUndefined();
    await expect(fs.access(marker)).rejects.toThrow();
  });

  it("rewrites only the dev server's own loopback origin in the Vite proxy", () => {
    const daemon = 'http://127.0.0.1:4000';
    expect(devProxyOrigin('http://localhost:5173', 5173, daemon)).toBe(daemon);
    expect(devProxyOrigin('http://127.0.0.1:5173', 5173, daemon)).toBe(daemon);
    expect(devProxyOrigin('https://evil.example', 5173, daemon)).toBe('https://evil.example');
    expect(devProxyOrigin('http://attacker.example:5173', 5173, daemon)).toBe(
      'http://attacker.example:5173',
    );
    expect(devProxyOrigin('http://localhost:3000', 5173, daemon)).toBe('http://localhost:3000');
    expect(devProxyOrigin(undefined, 5173, daemon)).toBeUndefined();
  });

  it('rejects the bracketed IPv6 form as a bind host with the explanatory error', () => {
    expect(() => assertLoopbackBindHost('[::1]')).toThrow(/only loopback/);
    expect(() => assertLoopbackBindHost('::1')).not.toThrow();
  });
});
