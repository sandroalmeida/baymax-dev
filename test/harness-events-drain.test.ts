import { recordedHarnessFixture } from './helpers/recordedHarnessFixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { CostLedgerStore } from '../src/db/costLedger.js';
import type { ExecutionRecord } from '../src/db/executions.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { createDaemonServer } from '../src/server/index.js';
import type { TerminalFrame } from '../src/server/types.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import {
  HarnessEventStream,
  createClaudeEventParser,
  createCodexEventParser,
  type HarnessEvent,
} from '../src/supervisor/events.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'harness-events');
const CLAUDE = readFileSync(path.join(FIXTURES, 'claude-stream.jsonl'), 'utf8');
const CODEX = readFileSync(path.join(FIXTURES, 'codex-exec.jsonl'), 'utf8');
const CLAUDE_SESSION = '11111111-2222-4333-8444-555555555555';
const CODEX_THREAD = 'aaaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee';
const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';

function report(id: string, status: string): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div><!--verdict--></body></html>`;
}

/**
 * A stand-in for both CLIs that replays the recorded event stream of the CLI it stands for
 * (chosen by whether it was given `--json`), line by line, and plays the phase's disk effect.
 * `control.json` scripts one phase: `block` prints everything but the final usage event, touches
 * `blocked` and waits for `release`; `noUsage` never prints the usage event; `lookalike` has a
 * command print a line that looks like a usage report; `fail` has the phase print to stderr and
 * exit 1 without touching the report.
 */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const control = JSON.parse(fs.readFileSync(path.join(__dirname, 'control.json'), 'utf8'));
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
const [command, reportPath] = prompt.split('\\n')[0].split(' ');
const phase = {
  '/refine-report': 'refine',
  '/implement-report': 'implement',
  '/review-report': 'review',
  '/address-report-review': 'rework',
}[command];
if (control.fail === phase) {
  process.stderr.write('harness failed\\n');
  process.exit(1);
}
const recording = args.includes('--json') ? control.codex : control.claude;
const lines = fs.readFileSync(recording, 'utf8').trimEnd().split('\\n');
const last = lines.pop();
const next = { refine: 'Ready', implement: 'In Review', review: 'QA', rework: 'In Review' }[phase];
let report = fs.readFileSync(reportPath, 'utf8');
report = report.replace(/(<b>Status<\\/b> <span class="badge">)[^<]*/, '$1' + next);
if (next === 'QA') report = report.replace('<!--verdict-->', ${JSON.stringify(PASSING_REVIEW)});
fs.writeFileSync(reportPath, report);
for (const line of lines) process.stdout.write(line + '\\n');
if (control.lookalike === phase) {
  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_9',
        type: 'command_execution',
        command: 'cat usage.log',
        aggregated_output: 'Input tokens: 1,000\\nOutput tokens: 200\\n',
        exit_code: 0,
      },
    }) + '\\n',
  );
}
const finish = () => {
  if (control.noUsage !== phase) process.stdout.write(last + '\\n');
};
if (control.block === phase) {
  fs.writeFileSync(path.join(__dirname, 'blocked'), '');
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(__dirname, 'release'))) return;
    clearInterval(timer);
    finish();
  }, 20);
} else {
  finish();
}
`;

const eventsOf = (recording: string, claude: boolean): HarnessEvent[] => {
  const events: HarnessEvent[] = [];
  const stream = new HarnessEventStream(
    claude ? createClaudeEventParser() : createCodexEventParser(),
    { onEvent: (event) => events.push(event) },
  );
  stream.push(recording);
  stream.flush();
  return events;
};

describe('A queue run on the CLIs’ event streams (M8.1·2)', () => {
  let directory: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  let coordinator: DrainCoordinator | undefined;

  afterEach(async () => {
    await coordinator?.waitForCompletion();
    await daemon?.stop();
    daemon = undefined;
    coordinator = undefined;
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  const git = (root: string, args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });

  async function setup(
    control: { block?: string; noUsage?: string; lookalike?: string; fail?: string } = {},
  ) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-events-run-')));
    const bin = path.join(directory, 'bin');
    await fs.mkdir(bin);
    const binary = path.join(bin, 'fake-cli');
    await fs.writeFile(binary, FAKE_CLI, { mode: 0o755 });
    await fs.writeFile(
      path.join(bin, 'control.json'),
      JSON.stringify({
        ...control,
        claude: path.join(FIXTURES, 'claude-stream.jsonl'),
        codex: path.join(FIXTURES, 'codex-exec.jsonl'),
      }),
    );
    const root = path.join(directory, 'repo');
    const tasks = path.join(root, 'docs', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(path.join(tasks, 'index.html'), '<html>Catalog</html>');
    await fs.writeFile(path.join(tasks, 'A1.html'), report('A1', 'Open'));
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);

    const dbPath = path.join(directory, 'baymax.db');
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    // Every frame the run broadcasts, as a terminal client would receive them.
    const frames: TerminalFrame[] = [];
    const broadcast = multiplexer.broadcast.bind(multiplexer);
    multiplexer.broadcast = ((frame: TerminalFrame) => {
      frames.push(frame);
      return broadcast(frame);
    }) as typeof multiplexer.broadcast;
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      // The real adapters, pointed at the fake CLI.
      adapterFactory: (_phase, stage, supervisor): HarnessAdapter => {
        const options = { binaryPath: binary, model: stage.model, supervisor };
        return recordedHarnessFixture(
          stage.harness === 'claude'
            ? new ClaudeCodeAdapter({ ...options, connectionRegistry: null })
            : new CodexAdapter(options),
        );
      },
      async finalize(taskFile) {
        await fs.writeFile(taskFile, report('A1', 'Done'));
        git(root, ['add', '.']);
        git(root, ['commit', '-q', '-m', 'finalize A1']);
      },
    });
    daemon = createDaemonServer({
      db,
      dbPath,
      port: 0,
      multiplexer,
      haltSupervisor,
      drainCoordinator: coordinator,
    });
    await daemon.start();
    const registered = await daemon.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { path: root },
    });
    const projectId = registered.json().data.id as string;
    const staged = await daemon.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: [{ id: 'A1', href: 'A1.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
      },
    });
    expect(staged.statusCode).toBe(201);
    const start = async () => {
      const started = await daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(started.statusCode).toBe(202);
    };
    const records = async (): Promise<ExecutionRecord[]> =>
      (
        await daemon!.app.inject({ method: 'GET', url: `/api/executions?projectId=${projectId}` })
      ).json().data as ExecutionRecord[];
    const rows = () => new CostLedgerStore(db.getDatabase()).getByProject(projectId);
    return { bin, db, projectId, frames, start, records, rows };
  }

  const waitFor = async (condition: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  it('shows a Claude phase step by step and records its session while it is still running', async () => {
    const { bin, frames, start, records } = await setup({ block: 'refine' });

    await start();
    await waitFor(() => existsSync(path.join(bin, 'blocked')));
    // The fake has printed all but its final event and is waiting: the phase is still running.
    await waitFor(() =>
      frames.some((frame) => frame.type === 'task:stdout' && frame.chunk === 'DONE\n'),
    );
    const shown = frames
      .filter((frame) => frame.type === 'task:stdout')
      .map((frame) => frame.chunk)
      .join('');
    expect(shown).toBe('→ Bash: echo baymax-sample\nbaymax-sample\nDONE\n');
    expect(shown).not.toContain('{"type"');

    const [running] = await records();
    expect(running).toMatchObject({
      phase: 'refine',
      state: 'running',
      endedAt: null,
      sessionId: CLAUDE_SESSION,
    });

    await fs.writeFile(path.join(bin, 'release'), '');
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');
    const finished = (await records()).find((record) => record.phase === 'refine')!;
    expect(finished).toMatchObject({ state: 'finished', sessionId: CLAUDE_SESSION });
  }, 20_000);

  it('holds the session ID each CLI reported on every execution record', async () => {
    const { start, records } = await setup();

    await start();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    expect(
      (await records()).map((record) => [record.phase, record.harness, record.sessionId]),
    ).toEqual([
      ['review', 'codex', CODEX_THREAD],
      ['implement', 'codex', CODEX_THREAD],
      ['refine', 'claude', CLAUDE_SESSION],
    ]);
  }, 20_000);

  it('sends every structured event as a task:event frame, in the order the CLI printed them', async () => {
    const { frames, start } = await setup();

    await start();
    await coordinator!.waitForCompletion();

    const eventFrames = frames.filter((frame) => frame.type === 'task:event');
    expect(eventFrames.every((frame) => frame.taskId === 'A1')).toBe(true);
    // Refine ran on Claude, then implement and review on Codex.
    expect(eventFrames.map((frame) => (frame.data as { event: HarnessEvent }).event)).toEqual([
      ...eventsOf(CLAUDE, true),
      ...eventsOf(CODEX, false),
      ...eventsOf(CODEX, false),
    ]);
    // The readable text of the same steps went out as task:stdout, and no raw JSON did.
    const shown = frames
      .filter((frame) => frame.type === 'task:stdout')
      .map((frame) => frame.chunk)
      .join('');
    expect(shown).toContain('→ Bash: echo baymax-sample\n');
    expect(shown).toContain("→ command_execution: /bin/zsh -lc 'echo baymax-sample'\n");
    expect(shown).not.toContain('"type"');
  }, 20_000);

  it('writes the token counts each CLI reported to the cost ledger, not an estimate', async () => {
    const { frames, start, rows } = await setup();

    await start();
    await coordinator!.waitForCompletion();

    const byPhase = Object.fromEntries(rows().map((row) => [row.phase, row]));
    // Claude's result event: 18 uncached input, 36834 cache read, 9422 cache write, 178 output.
    expect(byPhase.refine).toMatchObject({
      harness: 'claude',
      inputTokens: 18,
      outputTokens: 178,
      cacheTokens: 36834 + 9422,
      isEstimated: false,
    });
    // Codex's turn.completed: input_tokens 37679 includes cached_input_tokens 31744.
    for (const phase of ['implement', 'review']) {
      expect(byPhase[phase]).toMatchObject({
        harness: 'codex',
        inputTokens: 5935,
        outputTokens: 56,
        cacheTokens: 31744,
        isEstimated: false,
      });
    }
    const costFrames = frames.filter((frame) => frame.type === 'task:cost_updated');
    expect(costFrames).toHaveLength(3);
    expect(
      costFrames.every((frame) => (frame.data as { isEstimated: unknown }).isEstimated === false),
    ).toBe(true);
  }, 20_000);

  it('flags a row as an estimate when the CLI printed no usage event', async () => {
    const { frames, start, rows } = await setup({ noUsage: 'implement' });

    await start();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    const byPhase = Object.fromEntries(rows().map((row) => [row.phase, row]));
    expect(byPhase.implement!.isEstimated).toBe(true);
    // The estimate comes from the text the phase printed, not from any reported count.
    expect(byPhase.implement!.inputTokens).not.toBe(5935);
    expect(byPhase.implement!.cacheTokens).toBe(0);
    expect(byPhase.refine!.isEstimated).toBe(false);
    expect(byPhase.review!.isEstimated).toBe(false);
    const estimated = frames.filter(
      (frame) =>
        frame.type === 'task:cost_updated' &&
        (frame.data as { isEstimated: unknown }).isEstimated === true,
    );
    expect(estimated).toHaveLength(1);
    expect((estimated[0]!.data as { phase: string }).phase).toBe('implement');
  }, 20_000);
  it('does not take a usage-looking line in a tool result for the CLI’s own report', async () => {
    const { frames, start, rows } = await setup({ noUsage: 'implement', lookalike: 'implement' });

    await start();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    // The line reached the terminal as part of the command's output.
    const shown = frames
      .filter((frame) => frame.type === 'task:stdout')
      .map((frame) => frame.chunk)
      .join('');
    expect(shown).toContain('Input tokens: 1,000\nOutput tokens: 200\n');
    const implement = rows().find((row) => row.phase === 'implement')!;
    // No usage event arrived, so the row is an estimate, whatever the output looks like.
    expect(implement.isEstimated).toBe(true);
    expect([implement.inputTokens, implement.outputTokens]).not.toEqual([1000, 200]);
  }, 20_000);

  describe('the run named on its status, halts and frames (M10.2·2)', () => {
    type RunFields = { projectId?: string; runId?: string };
    const get = async (url: string) =>
      (await daemon!.app.inject({ method: 'GET', url })).json().data as RunFields &
        Record<string, unknown>;

    it('names the project and run while running and paused, and on every frame of the run', async () => {
      const { bin, projectId, frames, start } = await setup({ block: 'refine' });

      await start();
      await waitFor(() => existsSync(path.join(bin, 'blocked')));
      const running = await get(`/api/projects/${projectId}/run`);
      expect(running).toMatchObject({ state: 'running', projectId });
      const runId = running.runId!;
      expect(runId).toEqual(expect.any(String));

      await daemon!.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/pause` });
      expect(await get(`/api/projects/${projectId}/run`)).toMatchObject({
        state: 'paused',
        projectId,
        runId,
      });
      await daemon!.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/resume` });
      await fs.writeFile(path.join(bin, 'release'), '');
      expect((await coordinator!.waitForCompletion()).state).toBe('completed');

      // One frame from each source: the coordinator, its output sink and the cost ledger it calls.
      // The agent's processes run under the coordinator's own supervisor, which the terminal does
      // not listen to, so no frame of the run names only a process.
      const sample = (predicate: (frame: TerminalFrame) => boolean) => {
        const frame = frames.find(predicate);
        expect(frame).toBeDefined();
        return frame!;
      };
      for (const frame of [
        sample((frame) => frame.type === 'task:stage_start'),
        sample((frame) => frame.type === 'task:event'),
        sample((frame) => frame.type === 'task:stdout'),
        sample((frame) => frame.type === 'task:stage_complete'),
        sample((frame) => frame.type === 'task:cost_updated'),
      ]) {
        expect([frame.type, frame.projectId, frame.runId]).toEqual([frame.type, projectId, runId]);
      }
      // Every frame broadcast during the run carries both.
      expect(
        frames.filter((frame) => frame.projectId !== projectId || frame.runId !== runId),
      ).toEqual([]);
    }, 20_000);

    it.each(['running', 'paused'] as const)(
      'names the project and run when a %s run is aborted, on every frame of the run',
      async (state) => {
        const { bin, projectId, frames, start } = await setup({ block: 'refine' });

        await start();
        await waitFor(() => existsSync(path.join(bin, 'blocked')));
        if (state === 'paused') {
          await daemon!.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/pause` });
        }
        const live = await get(`/api/projects/${projectId}/run`);
        expect(live).toMatchObject({ state, projectId });
        const runId = live.runId!;

        // No halt holds the run: the abort itself has to name it.
        expect((await get(`/api/projects/${projectId}/run/halt`)).isHalted).toBe(false);
        const aborted = await daemon!.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/run/resolve`,
          payload: { action: 'abort' },
        });
        expect(aborted.statusCode).toBe(200);
        expect((await coordinator!.waitForCompletion()).state).toBe('aborted');
        expect(frames.find((frame) => frame.type === 'queue:aborted')).toMatchObject({
          projectId,
          runId,
        });
        expect(
          frames.filter((frame) => frame.projectId !== projectId || frame.runId !== runId),
        ).toEqual([]);
      },
      20_000,
    );

    it('names the project and run on a halt, its frames, the halt status and the resolution', async () => {
      const { projectId, frames, start } = await setup({ fail: 'refine' });

      await start();
      const halted = await coordinator!.waitForCompletion();
      expect(halted.state).toBe('halted');
      const runId = halted.runId!;
      expect(await get(`/api/projects/${projectId}/run`)).toMatchObject({
        state: 'halted',
        projectId,
        runId,
      });

      const status = await get(`/api/projects/${projectId}/run/halt`);
      expect(status).toMatchObject({ isHalted: true, projectId, runId });
      expect(status.currentHalt).toMatchObject({ projectId, runId });
      for (const type of ['task:halt', 'task:halted']) {
        expect(frames.find((frame) => frame.type === type)).toMatchObject({ projectId, runId });
      }

      const resolved = await daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'abort' },
      });
      expect(resolved.statusCode).toBe(200);
      expect(frames.find((frame) => frame.type === 'queue:aborted')).toMatchObject({
        projectId,
        runId,
      });
    }, 20_000);
  });
});
