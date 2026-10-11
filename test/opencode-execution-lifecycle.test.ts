import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeAdapter } from '../src/supervisor/adapters/opencode.js';
import { HomeLabAdapter } from '../src/supervisor/adapters/homelab.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import { defaultOpenCodeModelRunner } from '../src/supervisor/opencodeModels.js';
import { runRefinementPhase } from '../src/orchestrator/phases/refine.js';
import { runImplementationPhase } from '../src/orchestrator/phases/implement.js';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import { runReworkPhase } from '../src/orchestrator/phases/rework.js';

const MODEL = 'openrouter/qwen/qwen3.7-flash';
const phases = [
  ['refine', 'Open', runRefinementPhase],
  ['implement', 'Ready', runImplementationPhase],
  ['review', 'In Review', runReviewPhase],
  ['rework', 'In progress', runReworkPhase],
] as const;
const adapters = ['opencode', 'homelab'] as const;
const cases = adapters.flatMap((harness) =>
  phases.map(([phase, status, run]) => ({ harness, phase, status, run })),
);
const report = (status: string) =>
  `<html><body><div class="eyebrow">Issue · Task</div><div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div><div class="callout callout--bad"><b>Review 2026-10-10 — confidence 70</b></div></body></html>`;

// A native stand-in that can finish a valid listing when stopped. Its agent run would
// advance the report, so an unchanged report proves validation never dispatched that run.
const CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const marker = name => require('node:path').join(process.cwd(), name);
if (args[0] === 'models') {
 const provider = args[1];
 const model = provider === 'baymax-local' ? 'gemma-4-26b' : 'qwen/qwen3.7-flash';
 const listing = provider+'/'+model+'\\n'+JSON.stringify({providerID:provider,id:model,name:model,capabilities:{toolcall:true}})+'\\n';
 const finish = () => { fs.writeSync(1, listing); process.exit(0); };
 const timer = setTimeout(finish, Number(process.env.LISTING_DELAY || 800));
 process.on('SIGTERM', () => { clearTimeout(timer); finish(); });
 fs.writeFileSync(marker('listing-started'), 'ready');
} else {
 fs.writeFileSync(marker('agent-started'), 'started');
 const work = () => {
  const prompt = args.at(-1);
  const file = /Task arguments: ([^\\n]+)/.exec(prompt)?.[1];
  if (file) {
   let value = fs.readFileSync(file, 'utf8');
   const skill = /load ([^ ]+)/.exec(prompt)?.[1];
   const next = {'refine-report':'Ready','implement-report':'In Review','review-report':'QA','address-report-review':'In Review'}[skill];
   value = value.replace(/(<b>Status<\\/b> <span class="badge">)[^<]*/, '$1'+next);
   fs.writeFileSync(file, value);
  }
  fs.writeSync(1, JSON.stringify({type:'text',sessionID:'ses_fixture',part:{text:'OK'}})+'\\n');
 };
 const timer = setTimeout(() => { work(); process.exit(0); }, Number(process.env.RUN_DELAY || 0));
 process.on('SIGTERM', () => { clearTimeout(timer); process.exit(0); });
 fs.writeFileSync(marker('agent-ready'), 'ready');
}
`;

describe('OpenCode validation shares the execution deadline and cancellation lifecycle', () => {
  let dir: string;
  let binary: string;
  let supervisor: ProcessSupervisor;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-opencode-lifecycle-')));
    binary = path.join(dir, 'opencode');
    fs.writeFileSync(binary, CLI, { mode: 0o755 });
    supervisor = new ProcessSupervisor();
  });
  afterEach(() => {
    supervisor.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const createAdapter = (harness: (typeof adapters)[number]) =>
    harness === 'homelab'
      ? new HomeLabAdapter({
          binaryPath: binary,
          model: 'gemma-4-26b',
          fetchFn: async () => new Response(JSON.stringify({ data: [{ id: 'gemma-4-26b' }] })),
          endpointUrl: 'http://localhost:8080/v1',
          supervisor,
        })
      : new OpenCodeAdapter({ binaryPath: binary, model: MODEL, supervisor });
  const started = (name: string) =>
    vi.waitFor(() => expect(fs.existsSync(path.join(dir, name))).toBe(true), {
      timeout: 3000,
      interval: 10,
    });

  it.each(cases)(
    'halts $harness/$phase during a slow listing without advancing the report',
    async ({ harness, phase, status, run }) => {
      const task = path.join(dir, 'task-fixture.html');
      fs.writeFileSync(task, report(status));
      const adapter = createAdapter(harness);
      const result = await run({
        taskFilePath: task,
        workingDirectory: dir,
        adapter,
        timeoutMs: 100,
        skipGitCheck: true,
      });
      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.error).toBe(
        `Phase ${phase} timed out after its 100ms time limit and was stopped`,
      );
      expect(result.durationMs).toBeGreaterThanOrEqual(90);
      expect(fs.readFileSync(task, 'utf8')).toBe(report(status));
      expect(fs.existsSync(path.join(dir, 'agent-started'))).toBe(false);
      expect(supervisor.getActiveProcesses()).toEqual([]);
      adapter.dispose();
    },
  );

  it.each(adapters)(
    'cancels a tracked %s listing that exits zero and never dispatches the agent',
    async (harness) => {
      const adapter = createAdapter(harness);
      const pending = adapter.execute('OK', dir);
      await started('listing-started');
      expect(supervisor.getActiveProcesses()).toHaveLength(1);
      expect(supervisor.getActiveProcesses()[0]!.args[0]).toBe('models');
      const canceled = await supervisor.cancelAll({ signal: 'SIGTERM', gracePeriodMs: 200 });
      expect(canceled.size).toBe(1);
      const result = await pending;
      expect(result).toMatchObject({ exitCode: 130, processExitCode: 0, timedOut: false });
      expect(result.errorText).toContain('canceled during model validation');
      expect(fs.existsSync(path.join(dir, 'agent-started'))).toBe(false);
      adapter.dispose();
    },
  );

  it('spends the listing time from the run budget and reports the total duration', async () => {
    const adapter = createAdapter('opencode');
    const startedAt = Date.now();
    // Listing + agent work exceeds the shared budget, but agent work alone fits it.
    // The two-second startup margin avoids coupling this proof to subsecond scheduling.
    const timeoutMs = 3000;
    const result = await adapter.execute('OK', dir, {
      timeoutMs,
      env: { LISTING_DELAY: '1000', RUN_DELAY: '2500' },
    });
    expect(fs.existsSync(path.join(dir, 'agent-started'))).toBe(true);
    expect(result.timedOut).toBe(true);
    expect(result.processExitCode).toBe(0); // The native fixture handles SIGTERM gracefully.
    expect(result.durationMs).toBeGreaterThanOrEqual(timeoutMs - 10);
    expect(result.durationMs).toBeLessThanOrEqual(Date.now() - startedAt);
    expect(result.stdout).not.toContain('OK');
    expect(supervisor.getActiveProcesses()).toEqual([]);
    adapter.dispose();
  });

  it('retains the listing duration on successful execution', async () => {
    const adapter = createAdapter('opencode');
    const result = await adapter.execute('OK', dir, {
      timeoutMs: 3000,
      env: { LISTING_DELAY: '150' },
    });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(result.stdout.trim()).toBe('OK');
    expect(result.durationMs).toBeGreaterThanOrEqual(150);
    adapter.dispose();
  });

  it('blocks dispatch if the invocation callback cancels between validation and the agent', async () => {
    const adapter = createAdapter('opencode');
    const result = await adapter.execute('OK', dir, {
      env: { LISTING_DELAY: '0' },
      onInvocation: () => {
        void supervisor.cancelAll();
      },
    });
    expect(result.exitCode).toBe(130);
    expect(fs.existsSync(path.join(dir, 'agent-started'))).toBe(false);
    adapter.dispose();
  });

  it('keeps explicit cancellation unsuccessful when the agent gracefully exits zero', async () => {
    const adapter = createAdapter('opencode');
    const pending = adapter.execute('OK', dir, { env: { LISTING_DELAY: '0', RUN_DELAY: '800' } });
    await started('agent-ready');
    await supervisor.cancelAll({ signal: 'SIGTERM', gracePeriodMs: 200 });
    expect(await pending).toMatchObject({ exitCode: 130, processExitCode: 0, timedOut: false });
    adapter.dispose();
  });

  it('keeps bounded metadata stderr private and rejects error-output overflow', async () => {
    const stderr = vi.fn();
    supervisor.on('stderr', stderr);
    await expect(
      defaultOpenCodeModelRunner(
        process.execPath,
        ['-e', "process.stderr.write('private'.repeat(800000)); setInterval(() => {}, 1000)"],
        dir,
        undefined,
        { supervisor },
      ),
    ).rejects.toThrow('error output limit');
    expect(stderr).not.toHaveBeenCalled();
    expect(supervisor.getActiveProcesses()).toEqual([]);
  });
});
