import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessAdapter } from '../src/supervisor/types.js';

// Defence in depth: even if a parameter named model/reasoningEffort ever got past the schema,
// the explicit stage fields are applied after the spread and must win.
vi.mock('../src/orchestrator/stageParameters.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/orchestrator/stageParameters.js')>()),
  parseStageParameters: () => ({
    model: 'injected-model',
    reasoningEffort: 'low',
    timeoutMs: 7,
    server: 'llm-server',
  }),
}));

const { resolveHarnessAdapter } = await import('../src/orchestrator/phases/refine.js');
const { runRefinementPhase } = await import('../src/orchestrator/phases/refine.js');
const { runImplementationPhase } = await import('../src/orchestrator/phases/implement.js');
const { runReviewPhase } = await import('../src/orchestrator/phases/review.js');
const { runReworkPhase } = await import('../src/orchestrator/phases/rework.js');

describe('Stage fields win over parsed parameters', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-param-order-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('keeps the stage model and effort in every adapter constructor', () => {
    for (const [harness, model] of [
      ['claude-code', 'stage-model'],
      ['codex', 'stage-model'],
      ['opencode', 'stage-model'],
      ['homelab', 'gemma-4-26b'],
    ]) {
      const adapter = resolveHarnessAdapter({ harness, model, effort: 'high' }) as unknown as {
        options: { model?: string; reasoningEffort?: string };
      };
      expect(adapter.options.model, harness).toBe(model);
      if (harness === 'codex') expect(adapter.options.reasoningEffort).toBe('high');
    }
  });

  it.each([
    ['refine', 'Open', '', runRefinementPhase],
    ['implement', 'Ready', '', runImplementationPhase],
    ['review', 'In Review', '', runReviewPhase],
    [
      'rework',
      'In progress',
      '<div class="callout callout--bad"><b>Review 2026-09-27 — confidence 70</b></div>',
      runReworkPhase,
    ],
  ] as const)(
    'passes the stage model and effort to the %s harness',
    async (_p, status, extra, run) => {
      const taskPath = path.join(tempDir, 'task-sample.html');
      await fs.writeFile(
        taskPath,
        `<div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}`,
      );
      const execute = vi
        .fn()
        .mockResolvedValue({ exitCode: 1, stdout: '', stderr: '', durationMs: 1 });
      const adapter: HarnessAdapter = { kind: 'codex', name: 'Mock', execute };

      await run({
        taskFilePath: taskPath,
        adapter,
        workingDirectory: tempDir,
        skipGitCheck: true,
        stageConfig: { harness: 'codex', model: 'stage-model', effort: 'high', parameters: {} },
      });

      expect(execute).toHaveBeenCalledWith(
        expect.any(String),
        tempDir,
        expect.objectContaining({ model: 'stage-model', reasoningEffort: 'high', timeoutMs: 7 }),
      );
    },
  );
});
