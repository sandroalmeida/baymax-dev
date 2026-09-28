import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessSupervisor, exitOnTerminationSignals } from '../src/supervisor/supervisor.js';
import { EventEmitter } from 'node:events';
import {
  UnsupportedHarnessError,
  resolveHarnessAdapter,
  runRefinementPhase,
} from '../src/orchestrator/phases/refine.js';
import { runImplementationPhase } from '../src/orchestrator/phases/implement.js';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import { runReworkPhase } from '../src/orchestrator/phases/rework.js';
import { DEFAULT_PHASE_TIMEOUT_MS } from '../src/orchestrator/stageParameters.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

const failedReview =
  '<div class="callout callout--bad"><b>Review 2026-09-28 — confidence 70</b></div>';
const runners = [
  ['refine', 'Open', '', runRefinementPhase],
  ['implement', 'Ready', '', runImplementationPhase],
  ['review', 'In Review', '', runReviewPhase],
  ['rework', 'In progress', failedReview, runReworkPhase],
] as const;

describe('Harness invocation for phase runs', () => {
  let tempDir: string;
  let supervisor: ProcessSupervisor;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-harness-invocation-'));
    supervisor = new ProcessSupervisor({ workingDirectory: tempDir });
  });

  afterEach(async () => {
    supervisor.dispose();
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const writeReport = async (status: string, extra = '') => {
    const taskPath = path.join(tempDir, 'task-sample.html');
    await fs.writeFile(
      taskPath,
      `<div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}`,
    );
    return taskPath;
  };

  describe('process lifecycle', () => {
    it.each([
      ['a grandchild that keeps stdout open', 'sleep 5; true'],
      ['a grandchild that ignores SIGTERM', "trap '' TERM; sleep 5; true"],
    ])('terminates the whole process group on timeout for %s', async (_label, script) => {
      const started = Date.now();
      const result = await supervisor.spawnProcess({
        command: 'sh',
        args: ['-c', script],
        timeoutMs: 150,
      });
      expect(Date.now() - started).toBeLessThan(3000);
      expect(result.timedOut).toBe(true);
    });

    it('stops a grandchild when the process is killed', async () => {
      const started = Date.now();
      const running = supervisor.spawnProcess({ command: 'sh', args: ['-c', 'sleep 5; true'] });
      await new Promise((resolve) => setTimeout(resolve, 150));
      supervisor.killAll('SIGTERM');
      await running;
      expect(Date.now() - started).toBeLessThan(3000);
    });

    it('gives a stdin-reading harness end-of-file when no input is supplied', async () => {
      const started = Date.now();
      const result = await supervisor.spawnProcess({ command: 'cat', timeoutMs: 4000 });
      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(Date.now() - started).toBeLessThan(3000);
    });
  });

  describe('daemon termination', () => {
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    /** Runs a real daemon-like process whose harness (and its grandchild) sit in their own group. */
    const runSupervisedChild = async (installHandlers: boolean) => {
      const out = path.join(tempDir, 'lib');
      await fs.mkdir(out, { recursive: true });
      for (const name of ['supervisor', 'cancellation']) {
        const source = await fs.readFile(path.resolve('src/supervisor', `${name}.ts`), 'utf8');
        const { outputText } = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        });
        await fs.writeFile(path.join(out, `${name}.js`), outputText);
      }
      await fs.writeFile(
        path.join(out, 'daemon.mjs'),
        `import { ProcessSupervisor, exitOnTerminationSignals } from './supervisor.js';
${installHandlers ? 'exitOnTerminationSignals();' : ''}
const supervisor = new ProcessSupervisor();
supervisor.spawnProcess({
  command: 'sh',
  args: ['-c', 'sleep 30 & echo $$ $!; wait'],
  onStdout: (chunk) => process.stdout.write(chunk),
});
`,
      );
      const daemon = spawn(process.execPath, [path.join(out, 'daemon.mjs')], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const pids = await new Promise<number[]>((resolve, reject) => {
        daemon.stdout.once('data', (chunk: Buffer) =>
          resolve(chunk.toString().trim().split(/\s+/).map(Number)),
        );
        daemon.once('error', reject);
      });
      const exited = new Promise<void>((resolve) => daemon.once('exit', () => resolve()));
      daemon.kill('SIGINT');
      await exited;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const survivors = pids.filter(isAlive);
      for (const pid of survivors) process.kill(pid, 'SIGKILL');
      return { pids, survivors };
    };

    it('stops detached harnesses and their grandchildren when the daemon gets SIGINT', async () => {
      const { pids, survivors } = await runSupervisedChild(true);
      expect(pids).toHaveLength(2);
      expect(survivors).toEqual([]);
    }, 15_000);

    it('would leave detached harnesses running without the signal handlers', async () => {
      const { survivors } = await runSupervisedChild(false);
      expect(survivors).toHaveLength(2);
    }, 15_000);

    it('maps termination signals to conventional exit codes', () => {
      const target = Object.assign(new EventEmitter(), { exit: vi.fn() });
      exitOnTerminationSignals(target as unknown as NodeJS.Process);
      target.emit('SIGINT');
      target.emit('SIGTERM');
      target.emit('SIGHUP');
      expect(target.exit.mock.calls).toEqual([[130], [143], [129]]);
    });
  });

  describe('adapter resolution', () => {
    it('resolves every supported harness name', () => {
      for (const harness of ['claude', 'claude-code', 'codex', 'opencode']) {
        expect(() => resolveHarnessAdapter({ harness, model: 'm' })).not.toThrow();
      }
      expect(() =>
        resolveHarnessAdapter({ harness: 'homelab', model: 'gemma-4-26b' }),
      ).not.toThrow();
    });

    it('rejects agy and unknown names instead of silently running Claude Code', () => {
      expect(() => resolveHarnessAdapter({ harness: 'agy', model: 'm' })).toThrow(
        /"agy".*no adapter/,
      );
      for (const harness of ['claud', 'gpt', 'antigravity']) {
        let error: unknown;
        try {
          resolveHarnessAdapter({ harness, model: 'm' });
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(UnsupportedHarnessError);
        expect((error as UnsupportedHarnessError).harness).toBe(harness);
      }
    });

    it.each(runners)(
      'halts the %s runner on an unsupported harness before any process is spawned',
      async (_phase, status, extra, run) => {
        const spawn = vi.spyOn(ProcessSupervisor.prototype, 'spawnProcess');
        const taskPath = await writeReport(status, extra);
        await expect(
          run({
            taskFilePath: taskPath,
            workingDirectory: tempDir,
            skipGitCheck: true,
            stageConfig: { harness: 'agy', model: 'm' },
          }),
        ).rejects.toThrow(UnsupportedHarnessError);
        expect(spawn).not.toHaveBeenCalled();
      },
    );
  });

  describe('phase timeouts', () => {
    it.each(runners)(
      'passes the default, parameter and explicit timeout to the %s harness in that order',
      async (_phase, status, extra, run) => {
        const observed: unknown[] = [];
        const adapter: HarnessAdapter = {
          kind: 'codex',
          name: 'Mock',
          execute: vi.fn(async (_prompt, _cwd, options) => {
            observed.push(options?.timeoutMs);
            return { exitCode: 1, stdout: '', stderr: '', durationMs: 1 };
          }),
        };
        const base = { adapter, workingDirectory: tempDir, skipGitCheck: true };
        const stage = { harness: 'codex', model: 'm' };

        await run({ ...base, taskFilePath: await writeReport(status, extra), stageConfig: stage });
        await run({
          ...base,
          taskFilePath: await writeReport(status, extra),
          stageConfig: { ...stage, parameters: { timeoutMs: 5000 } },
        });
        await run({
          ...base,
          timeoutMs: 9000,
          taskFilePath: await writeReport(status, extra),
          stageConfig: { ...stage, parameters: { timeoutMs: 5000 } },
        });

        expect(observed).toEqual([DEFAULT_PHASE_TIMEOUT_MS, 5000, 9000]);
      },
    );
  });
});
