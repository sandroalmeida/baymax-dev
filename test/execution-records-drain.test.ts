import { ClaudeConnectionRegistry } from '../src/supervisor/claudeConnections.js';
import {
  computeReviewFingerprint,
  computeReviewFingerprintDetail,
} from '../src/catalog/reviewFingerprint.js';
import { QueueStore } from '../src/db/queue.js';
import { OUTCOME_INSTRUCTION, OUTCOME_REPORT_SCHEMA } from '../src/orchestrator/outcomeReport.js';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { ExecutionStore, type ExecutionRecord } from '../src/db/executions.js';
import { PipelineStore } from '../src/db/pipelines.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import { CLAUDE_HEADLESS_ENV, ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

const INHERITED = 'BAYMAX_TEST_INHERITED_ONLY';
const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';

/**
 * The time limit of the stage that is meant to hang. The supervisor counts it from the spawn, and
 * the fake does the phase's work and installs its SIGTERM handler only once Node has started, so
 * the limit leaves seconds for that start: a signal that arrives first ends the process by its
 * default action, whatever it had done by then.
 */
const HANG_STARTUP_ALLOWANCE_MS = 3000;
/** Written beside the fake by a hanging phase after its SIGTERM handler is installed. */
const HANDLER_READY_FILE = 'sigterm-handler-ready';

function report(id: string, status: string): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div><!--verdict--></body></html>`;
}

/**
 * A stand-in for both CLIs, run through the real adapters and the real supervisor. It logs what
 * it was spawned with to `calls.log`, then plays the phase named by the prompt. `control.json`
 * scripts one phase: `fail` exits 3, `stall` exits 0 without touching the report, `inProgress`
 * leaves the badge at In progress, and `hang` does
 * the phase's work, then waits and exits 0 on SIGTERM, as codex does at its time limit.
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
const env = Object.fromEntries(control.reportEnv.map((name) => [name, process.env[name] ?? null]));
fs.appendFileSync(
  path.join(__dirname, 'calls.log'),
  JSON.stringify({ phase, args, cwd: process.cwd(), env }) + '\\n',
);
if (control.fail === phase) {
  process.stderr.write('fake harness failed\\n');
  process.exit(3);
}
if (control.stall === phase) process.exit(0);
const next =
  control.inProgress === phase
    ? 'In progress'
    : { refine: 'Ready', implement: 'In Review', review: 'QA', rework: 'In Review' }[phase];
let report = fs.readFileSync(reportPath, 'utf8');
report = report.replace(/(<b>Status<\\/b> <span class="badge[^"]*">)[^<]*/, '$1' + next);
if (next === 'QA') report = report.replace('<!--verdict-->', ${JSON.stringify(PASSING_REVIEW)});
fs.writeFileSync(reportPath, report);
if (control.invalid === phase) {
  process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{outcome:'finished',summary:'raw-invalid-payload',questions:[]}})+'\\n');
  process.stderr.write('native-validation-stderr\\n');
}
if (control.hang === phase) {
  process.on('SIGTERM', () => process.exit(0));
  fs.writeFileSync(path.join(__dirname, '${HANDLER_READY_FILE}'), phase);
  setInterval(() => {}, 1000);
}
`;

interface Call {
  phase: string;
  args: string[];
  cwd: string;
  env: Record<string, string | null>;
}

describe('Execution records written by a queue run (M8.1·1)', () => {
  let directory: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  let coordinator: DrainCoordinator | undefined;

  afterEach(async () => {
    await coordinator?.waitForCompletion();
    await daemon?.stop();
    daemon = undefined;
    coordinator = undefined;
    delete process.env[INHERITED];
    vi.restoreAllMocks();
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

  /** One registered repository with task A1 queued, and both CLIs replaced by the fake. */
  async function setup(
    control: {
      fail?: string;
      stall?: string;
      hang?: string;
      inProgress?: string;
      invalid?: string;
    } = {},
    // Changes each adapter before the coordinator gets it.
    wrap: (adapter: HarnessAdapter) => HarnessAdapter = (adapter) => adapter,
    connectionRegistry?: ClaudeConnectionRegistry,
  ) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-executions-')));
    process.env[INHERITED] = 'from-the-daemon';
    const bin = path.join(directory, 'bin');
    await fs.mkdir(bin);
    const binary = path.join(bin, 'fake-cli');
    await fs.writeFile(binary, FAKE_CLI, { mode: 0o755 });
    await fs.writeFile(
      path.join(bin, 'control.json'),
      JSON.stringify({ ...control, reportEnv: [...Object.keys(CLAUDE_HEADLESS_ENV), INHERITED] }),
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
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      claudeConnections: connectionRegistry,
      // The real adapters, pointed at the fake CLI.
      adapterFactory: (_phase, stage, supervisor): HarnessAdapter => {
        const options = {
          binaryPath: binary,
          model: stage.model,
          reasoningEffort: stage.effort,
          supervisor,
        };
        return wrap(
          stage.harness === 'claude'
            ? new ClaudeCodeAdapter({
                ...options,
                connection: String(stage.parameters?.connection ?? 'subscription'),
                connectionBinding: stage.claudeConnection,
                connectionRegistry: connectionRegistry ?? null,
              })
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
    expect(registered.statusCode).toBe(201);
    const projectId = registered.json().data.id as string;
    if (control.hang) {
      // A hanging phase gets a short time limit, set the way an operator sets it: on the stage.
      const pipelines = new PipelineStore(db.getDatabase());
      pipelines.updatePipeline(pipelines.getDefaultPipeline()!.id, {
        [control.hang]: { parameters: { timeoutMs: HANG_STARTUP_ALLOWANCE_MS } },
      });
    }
    const staged = await daemon.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: [{ id: 'A1', href: 'A1.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
      },
    });
    expect(staged.statusCode).toBe(201);

    const calls = async (): Promise<Call[]> =>
      (await fs.readFile(path.join(bin, 'calls.log'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Call);
    const records = async (): Promise<ExecutionRecord[]> => {
      const response = await daemon!.app.inject({
        method: 'GET',
        url: `/api/executions?projectId=${projectId}&taskId=A1`,
      });
      expect(response.statusCode).toBe(200);
      return response.json().data as ExecutionRecord[];
    };
    const run = async () => {
      const started = await daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(started.statusCode).toBe(202);
      const runId = started.json().data.runId as string;
      return { runId, final: await coordinator!.waitForCompletion() };
    };
    return { root, binary, db, dbPath, projectId, calls, records, run };
  }

  it('freezes API connection identity for a queued task, records native costs and refuses profile redirection between phases', async () => {
    const credentials = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-queue-api-'));
    try {
      const credentialFile = path.join(credentials, 'key');
      const configPath = path.join(credentials, 'connections.json');
      const profile = {
        id: 'api',
        name: 'API fixture',
        billingMode: 'api',
        credentialFile,
        workspaceId: 'wrkspc_queue',
        maxBudgetUsd: 0.5,
      };
      await fs.writeFile(credentialFile, 'queue-api-private-fixture', { mode: 0o600 });
      await fs.writeFile(configPath, JSON.stringify({ connections: [profile] }));
      const registry = new ClaudeConnectionRegistry({
        configPath,
        dataDir: credentials,
        homeDir: credentials,
      });
      let calls = 0;
      const { db, run, projectId } = await setup(
        {},
        (adapter) => ({
          kind: adapter.kind,
          name: adapter.name,
          execute: async (...args) => {
            calls++;
            const result = await adapter.execute(...args);
            await fs.writeFile(
              configPath,
              JSON.stringify({ connections: [{ ...profile, workspaceId: 'wrkspc_changed' }] }),
            );
            return { ...result, reportedCostUsd: 0.007 };
          },
        }),
        registry,
      );
      const pipelines = new PipelineStore(db.getDatabase());
      const pipeline = pipelines.getDefaultPipeline()!;
      pipelines.updatePipeline(
        pipeline.id,
        Object.fromEntries(
          ['refine', 'implement', 'review', 'rework'].map((phase) => [
            phase,
            { harness: 'claude', model: 'claude-fixture', parameters: { connection: 'api' } },
          ]),
        ),
      );
      const final = (await run()).final;
      expect(final.state).toBe('halted');
      expect(final.message).toContain('connection changed');
      const execution = new ExecutionStore(db.getDatabase()).list()[0]!;
      expect(execution.connection).toMatchObject({
        id: 'api',
        billingMode: 'api',
        workspaceId: 'wrkspc_queue',
      });
      expect(execution.reportedCostUsd).toBe(0.007);
      expect(
        db
          .getDatabase()
          .prepare('SELECT api_cost_usd FROM cost_ledger WHERE id=?')
          .get(execution.id),
      ).toEqual({ api_cost_usd: 0.007 });
      const queued = new QueueStore(db.getDatabase()).list(projectId)[0]!;
      expect(queued.pipelineSnapshot?.implement.claudeConnection?.workspaceId).toBe('wrkspc_queue');
      // The second wrapper is reached, but its native process is refused before invocation.
      expect(calls).toBe(2);
      expect(new ExecutionStore(db.getDatabase()).list()).toHaveLength(1);
    } finally {
      await fs.rm(credentials, { recursive: true, force: true });
    }
  });

  it('halts the queue on invalid requested output and keeps native execution/transcript evidence', async () => {
    const { root, records, calls, run } = await setup({ invalid: 'refine' });
    const { final } = await run();
    expect(final).toMatchObject({
      state: 'halted',
      haltReason: 'INVALID_OUTCOME_REPORT',
      phase: 'refine',
    });
    expect((await calls()).map((call) => call.phase)).toEqual(['refine']);
    const recorded = await records();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      state: 'finished',
      phase: 'refine',
      exitCode: 0,
      signal: null,
      timedOut: false,
      haltReason: 'INVALID_OUTCOME_REPORT',
      reported: false,
      report: null,
    });
    expect(await fs.readFile(path.join(root, 'docs/tasks/A1.html'), 'utf8')).toContain('Ready');
    const response = await daemon!.app.inject({
      method: 'GET',
      url: `/api/executions/${recorded[0]!.id}/transcript`,
    });
    expect(response.statusCode).toBe(200);
    const transcript = JSON.stringify(response.json());
    expect(transcript).toContain('raw-invalid-payload');
    expect(transcript).toContain('native-validation-stderr');
    expect(git(root, ['log', '--oneline']).toString().trim().split('\n')).toHaveLength(1);
  }, 30_000);

  it('writes one finished record per harness run, matching what was spawned', async () => {
    const { root, binary, db, projectId, calls, records, run } = await setup();

    const { runId, final } = await run();
    expect(final.state).toBe('completed');

    const spawned = await calls();
    const recorded = await records();
    expect(spawned.map((call) => call.phase)).toEqual(['refine', 'implement', 'review']);
    // Newest first, and exactly one record per process the run started.
    expect(recorded.map((record) => record.phase)).toEqual(['review', 'implement', 'refine']);

    const queueId = (
      await daemon!.app.inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })
    ).json().data.items[0].queueId as string;
    for (const call of spawned) {
      const record = recorded.find((candidate) => candidate.phase === call.phase)!;
      expect(record.command).toBe(binary);
      expect(record.args).toEqual(call.args);
      expect(record.cwd).toBe(call.cwd);
      expect(record.cwd).toBe(root);
      expect(record).toMatchObject({
        runId,
        projectId,
        queueId,
        taskId: 'A1',
        taskFile: 'docs/tasks/A1.html',
        state: 'finished',
        exitCode: 0,
        signal: null,
        timedOut: false,
        haltReason: null,
      });
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
      expect(Date.parse(record.endedAt!)).toBeGreaterThanOrEqual(Date.parse(record.startedAt));
      // The process inherited the daemon's variable; the record never holds it.
      expect(call.env[INHERITED]).toBe('from-the-daemon');
      expect(record.env).not.toHaveProperty(INHERITED);
      // Every variable the record holds reached the process with that value.
      for (const [name, value] of Object.entries(record.env)) expect(call.env[name]).toBe(value);
    }

    // The default pipeline refines on Claude and implements and reviews on Codex.
    const refine = recorded.find((record) => record.phase === 'refine')!;
    expect(refine).toMatchObject({ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' });
    expect(refine.env).toEqual({ ...CLAUDE_HEADLESS_ENV });
    expect(refine.args).toEqual([
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '--json-schema',
      JSON.stringify(OUTCOME_REPORT_SCHEMA),
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      `/refine-report ${path.join(root, 'docs', 'tasks', 'A1.html')}\n\n${OUTCOME_INSTRUCTION}`,
    ]);
    const review = recorded.find((record) => record.phase === 'review')!;
    expect(review).toMatchObject({ harness: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    expect(review.env).toEqual({});

    // Each record shares its ID with that execution's cost ledger row.
    const ledger = db
      .getDatabase()
      .prepare('SELECT id, phase FROM cost_ledger ORDER BY phase')
      .all() as { id: string; phase: string }[];
    expect(ledger).toEqual(
      recorded
        .map((record) => ({ id: record.id, phase: record.phase }))
        .sort((a, b) => a.phase.localeCompare(b.phase)),
    );

    const one = await daemon!.app.inject({ method: 'GET', url: `/api/executions/${refine.id}` });
    expect(one.json().data).toEqual(refine);
    expect(JSON.stringify(recorded)).not.toContain('from-the-daemon');
  }, 20_000);

  it('records a timed-out phase and halts, though the CLI exits 0 and the report advanced', async () => {
    const { root, binary, records, run } = await setup({ hang: 'implement' });

    const { final } = await run();

    // The handler was in place when the signal came: the exit 0 below is the handler's own.
    expect(await fs.readFile(path.join(path.dirname(binary), HANDLER_READY_FILE), 'utf8')).toBe(
      'implement',
    );
    // The fake finished the phase's work before hanging: only the time limit explains the halt.
    expect(await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8')).toContain(
      '<span class="badge">In Review',
    );
    expect(final.state).toBe('halted');
    expect(final.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(final.message).toBe('Phase implement timed out after its 3s time limit and was stopped');
    const [implement, refine] = await records();
    expect(implement).toMatchObject({
      phase: 'implement',
      state: 'finished',
      timedOut: true,
      exitCode: 0,
      signal: null,
      haltReason: 'HARNESS_EXECUTION_FAILED',
    });
    expect(refine).toMatchObject({ phase: 'refine', timedOut: false, haltReason: null });
    expect(await records()).toHaveLength(2);
  }, 20_000);

  it('stores a review’s verdict from the badge it left, and none for other phases (M8.3·2)', async () => {
    const { records, run } = await setup();
    const { final } = await run();
    expect(final.state).toBe('completed');

    const [review, implement, refine] = await records();
    // The stand-in review moves the badge to QA under a heading the parser reads.
    expect(review).toMatchObject({
      phase: 'review',
      reviewVerdict: 'promoted',
      reviewConfidence: 95,
    });
    expect(implement).toMatchObject({
      phase: 'implement',
      reviewVerdict: null,
      reviewConfidence: null,
    });
    expect(refine).toMatchObject({ phase: 'refine', reviewVerdict: null, reviewConfidence: null });
  }, 20_000);

  it('records the fingerprint of the change a review judged, and none for other phases (M9.2·1)', async () => {
    let judged: string | undefined;
    const { records, run } = await setup({}, (adapter) => ({
      kind: adapter.kind,
      name: adapter.name,
      outputSchemaAs: adapter.outputSchemaAs,
      readsEvents: adapter.readsEvents,
      execute: async (prompt, cwd, options) => {
        const result = await adapter.execute(prompt, cwd, options);
        const taskFile = prompt.split('\n')[0].split(' ')[1];
        // The implementation changes a source file, so the change is not empty.
        if (prompt.startsWith('/implement-report')) {
          await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
          await fs.writeFile(path.join(cwd, 'src', 'app.ts'), 'export const a = 1;\n');
        }
        // The tree as the review left it, which is what its verdict is recorded against.
        if (prompt.startsWith('/review-report')) {
          judged = await computeReviewFingerprint(cwd, {
            taskFile,
            writeupFile: path.join(cwd, 'docs', 'pr-writeups', 'A1-pr-writeup.html'),
          });
        }
        return result;
      },
    }));
    const { final } = await run();
    expect(final.state).toBe('completed');

    const [review, implement, refine] = await records();
    expect(judged).toMatch(/^[0-9a-f]{64}$/);
    // Not the fingerprint of no change: the source file is in it, the report is not.
    expect(judged).not.toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(review).toMatchObject({
      phase: 'review',
      reviewVerdict: 'promoted',
      reviewFingerprint: judged,
    });
    expect(implement).toMatchObject({ phase: 'implement', reviewFingerprint: null });
    expect(refine).toMatchObject({ phase: 'refine', reviewFingerprint: null });
  }, 20_000);

  it('records a verdict with no fingerprint, and logs it, when Git cannot be read (M9.2·1)', async () => {
    await setup();
    const db = (
      coordinator as unknown as { options: { db: ReturnType<typeof createDatabaseManager> } }
    ).options.db;
    const store = new ExecutionStore(db.getDatabase());
    // A report outside any repository: the badge is readable, Git is not.
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-no-git-')));
    const taskFile = path.join(outside, 'A1.html');
    await fs.writeFile(taskFile, report('A1', 'QA').replace('<!--verdict-->', PASSING_REVIEW));
    store.start({
      id: 'review-outside',
      projectId: 'p',
      taskId: 'A1',
      taskFile,
      phase: 'review',
      harness: 'codex',
      model: 'm',
      command: 'codex',
      args: [],
      cwd: outside,
      env: {},
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await (
        coordinator as unknown as {
          recordReviewVerdict(
            id: string,
            file: string,
            before: { badge: string; headings: number },
          ): Promise<void>;
        }
      ).recordReviewVerdict('review-outside', taskFile, { badge: 'In Review', headings: 0 });
      expect(store.get('review-outside')).toMatchObject({
        reviewVerdict: 'promoted',
        reviewConfidence: 95,
        reviewFingerprint: null,
      });
      expect(errors.mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringContaining('[baymax] review fingerprint could not be computed'),
      );
    } finally {
      errors.mockRestore();
      await fs.rm(outside, { recursive: true, force: true });
    }
  }, 20_000);

  describe('refuses to finalize a change that differs from the one reviewed (M9.2·2)', () => {
    /** An adapter that runs `after` once a phase of this kind has ended. */
    const after =
      (phase: string, then: (cwd: string, round: number) => Promise<void>) =>
      (adapter: HarnessAdapter): HarnessAdapter => {
        let round = 0;
        return {
          kind: adapter.kind,
          name: adapter.name,
          outputSchemaAs: adapter.outputSchemaAs,
          readsEvents: adapter.readsEvents,
          execute: async (prompt, cwd, options) => {
            const result = await adapter.execute(prompt, cwd, options);
            if (prompt.startsWith(`/${phase}-report`)) await then(cwd, ++round);
            return result;
          },
        };
      };
    const resolve = (projectId: string, payload: Record<string, unknown>) =>
      daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload,
      });
    const commits = (root: string) =>
      git(root, ['log', '--oneline']).toString().trim().split('\n').length;
    const badge = async (root: string) =>
      /<b>Status<\/b> <span class="badge[^"]*">([^<]*)/.exec(
        await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8'),
      )![1];

    it('finalizes an unchanged tree as before', async () => {
      const { root, run } = await setup(
        {},
        after('implement', async (cwd) => {
          await fs.writeFile(path.join(cwd, 'app.ts'), 'export const a = 1;\n');
        }),
      );
      const { final } = await run();
      expect(final.state).toBe('completed');
      expect(commits(root)).toBe(2);
    }, 20_000);

    /**
     * Runs `then` each time a review's verdict has been recorded, with its fingerprint: the
     * moment between a passing review and the finalize that follows it.
     */
    const afterVerdict = (then: (round: number) => void) => {
      const original = ExecutionStore.prototype.setReviewVerdict;
      let round = 0;
      return vi.spyOn(ExecutionStore.prototype, 'setReviewVerdict').mockImplementation(function (
        this: ExecutionStore,
        ...args
      ) {
        original.apply(this, args);
        then(++round);
      });
    };

    it('halts when the tree changed after a passing review, names the paths, commits nothing, and a retry reviews it again', async () => {
      const { root, projectId, run, records } = await setup(
        {},
        after('implement', async (cwd) => {
          await fs.writeFile(path.join(cwd, 'app.ts'), 'export const a = 1;\n');
        }),
      );
      // After the first passing review only: a formatter, a hand edit, a reply turn.
      const spy = afterVerdict((round) => {
        if (round !== 1) return;
        writeFileSync(path.join(root, 'late.ts'), 'export const late = true;\n');
        writeFileSync(path.join(root, 'docs', 'tasks', 'index.html'), '<html>Tallies</html>');
      });
      try {
        const { final } = await run();
        expect(final).toMatchObject({ state: 'halted', haltReason: 'REVIEWED_CHANGE_DIFFERS' });
        // Only what changed after the review is named: not the implementation it judged, and not
        // a catalog page, which is not part of the change.
        expect(final.message).toContain('so it is not the change that passed: late.ts.');
        expect(final.message).not.toContain('app.ts');
        expect(final.message).not.toContain('index.html');
        expect(final.message).not.toContain('predates per-path digests');
        expect(commits(root)).toBe(1);
        // Back In Review, so a retry dispatches review, not finalize.
        expect(await badge(root)).toBe('In Review');

        const retried = await resolve(projectId, { action: 'retry' });
        expect(retried.statusCode, retried.body).toBe(200);
        const resumed = await coordinator!.waitForCompletion();
        expect(resumed.state).toBe('completed');
        expect(commits(root)).toBe(2);
        const reviews = (await records()).filter((record) => record.phase === 'review');
        expect(reviews).toHaveLength(2);
        // The second review judged the tree with the late file in it.
        expect(reviews[0].reviewFingerprint).not.toBe(reviews[1].reviewFingerprint);
      } finally {
        spy.mockRestore();
      }
    }, 30_000);

    it('approves the tree as it stands, and halts again on a change after the approval', async () => {
      const { root, projectId, run } = await setup();
      const spy = afterVerdict(() =>
        writeFileSync(path.join(root, 'late.ts'), 'export const late = true;\n'),
      );
      try {
        const { final } = await run();
        expect(final.haltReason).toBe('REVIEWED_CHANGE_DIFFERS');
      } finally {
        spy.mockRestore();
      }
      const coordinatorWith = coordinator as unknown as {
        changedSinceReview(
          item: unknown,
          file: string,
          repositoryPath: string,
        ): Promise<{ paths: string[]; source: string } | null>;
        resolutions: Array<{ action: string; fingerprint?: string; fingerprintPaths?: object }>;
      };
      const approved = await resolve(projectId, {
        action: 'approve',
        note: 'the late file is fine',
      });
      expect(approved.statusCode, approved.body).toBe(200);
      const done = await coordinator!.waitForCompletion();
      // The tree equals the approved one: it is committed.
      expect(done.state).toBe('completed');
      expect(commits(root)).toBe(2);
      const approval = coordinatorWith.resolutions.find((entry) => entry.action === 'approve')!;
      expect(approval.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(approval.fingerprintPaths!)).toEqual(['late.ts']);

      // An approval of the committed, clean tree; then a change after it is named.
      const report = path.join(root, 'docs', 'tasks', 'A1.html');
      const clean = await computeReviewFingerprintDetail(root, {
        taskFile: report,
        writeupFile: path.join(root, 'docs', 'pr-writeups', 'A1-pr-writeup.html'),
      });
      approval.fingerprint = clean.fingerprint;
      approval.fingerprintPaths = clean.paths;
      const item = { queueId: 'no-reviews', id: 'A1' };
      expect(await coordinatorWith.changedSinceReview(item, report, root)).toBeNull();
      await fs.writeFile(path.join(root, 'after-approval.ts'), 'export {};\n');
      expect(await coordinatorWith.changedSinceReview(item, report, root)).toMatchObject({
        paths: ['after-approval.ts'],
        source: 'the approval',
      });
    }, 30_000);

    it('compares with a passing review that is newer than an approval, not with the approval', async () => {
      // A real reviewer heads each round's verdict above the older ones; the stand-in writes its
      // verdict once, so the second review adds its own.
      let reviewRounds = 0;
      const { root, projectId, run } = await setup(
        {},
        after('review', async (cwd) => {
          // Each phase gets a new adapter, so the rounds are counted here.
          if (++reviewRounds !== 2) return;
          const file = path.join(cwd, 'docs', 'tasks', 'A1.html');
          const content = await fs.readFile(file, 'utf8');
          await fs.writeFile(
            file,
            content.replace(
              '<h1>Task A1</h1>',
              '<h1>Task A1</h1><div class="callout callout--good"><b>Review 2026-10-20 — confidence 96 — promoted to QA</b></div>',
            ),
          );
        }),
      );
      const verdicts = afterVerdict((round) => {
        if (round === 1) writeFileSync(path.join(root, 'late.ts'), 'export const late = true;\n');
      });
      const internals = coordinator as unknown as {
        treeFingerprint(file: string): Promise<unknown>;
      };
      const original = internals.treeFingerprint.bind(coordinator);
      let approving = false;
      // Just after the approval fingerprints the tree, the tree changes again.
      const fingerprints = vi
        .spyOn(internals, 'treeFingerprint')
        .mockImplementation(async (file) => {
          const result = await original(file);
          if (approving) {
            approving = false;
            // A file of the task's own change, edited again: not a foreign change.
            writeFileSync(path.join(root, 'late.ts'), 'export const late = false;\n');
          }
          return result;
        });
      try {
        expect((await run()).final.haltReason).toBe('REVIEWED_CHANGE_DIFFERS');
        approving = true;
        const approved = await resolve(projectId, { action: 'approve', note: 'late is fine' });
        expect(approved.statusCode, approved.body).toBe(200);
        // The change after the approval halts again, named against the approval.
        const halted = await coordinator!.waitForCompletion();
        expect(halted).toMatchObject({ state: 'halted', haltReason: 'REVIEWED_CHANGE_DIFFERS' });
        expect(halted.message).toContain(
          'changed after the approval, so it is not the change that passed: late.ts.',
        );
        expect(commits(root)).toBe(1);

        // A retry reviews again; that newer passing review, not the approval, is what finalize
        // compares with, so the run commits.
        const retried = await resolve(projectId, { action: 'retry' });
        expect(retried.statusCode, retried.body).toBe(200);
        const done = await coordinator!.waitForCompletion();
        expect(done.state).toBe('completed');
        expect(commits(root)).toBe(2);
      } finally {
        fingerprints.mockRestore();
        verdicts.mockRestore();
      }
    }, 30_000);

    it('names every path of the change when the passing review predates per-path digests', async () => {
      const { root, run } = await setup(
        {},
        after('implement', async (cwd) => {
          await fs.writeFile(path.join(cwd, 'app.ts'), 'export const a = 1;\n');
        }),
      );
      // One spy, since a second would replace it: a review recorded between M9.2·1 and M9.2·2
      // (a fingerprint, no digests), then a change after it.
      const original = ExecutionStore.prototype.setReviewVerdict;
      const verdicts = vi
        .spyOn(ExecutionStore.prototype, 'setReviewVerdict')
        .mockImplementation(function (this: ExecutionStore, id, verdict, confidence, fingerprint) {
          original.call(this, id, verdict, confidence, fingerprint, null);
          writeFileSync(path.join(root, 'late.ts'), 'export const late = true;\n');
        });
      try {
        const { final } = await run();
        expect(final.haltReason).toBe('REVIEWED_CHANGE_DIFFERS');
        expect(final.message).toContain('so it is not the change that passed: app.ts, late.ts.');
        expect(final.message).toContain(
          'The review predates per-path digests, so every path of the current change is named.',
        );
      } finally {
        verdicts.mockRestore();
      }
    }, 20_000);

    it('still halts when only the report differs and the reviewed code is gone from the tree', async () => {
      const { root, run } = await setup(
        {},
        after('implement', async (cwd) => {
          await fs.writeFile(path.join(cwd, 'app.ts'), 'export const a = 1;\n');
        }),
      );
      // The reviewed code is discarded by hand; the QA report is the only change left.
      const spy = afterVerdict(() => rmSync(path.join(root, 'app.ts')));
      try {
        const { final } = await run();
        expect(final).toMatchObject({ state: 'halted', haltReason: 'REVIEWED_CHANGE_DIFFERS' });
        expect(final.message).toContain('so it is not the change that passed: app.ts.');
      } finally {
        spy.mockRestore();
      }
    }, 20_000);

    it('names at most 20 paths, and says when the report could not be set back', async () => {
      await setup();
      const message = (
        coordinator as unknown as {
          changedSinceReviewMessage(
            changed: { paths: string[]; source: string; perPath: boolean },
            badgeWritten: boolean,
          ): string;
        }
      ).changedSinceReviewMessage.bind(coordinator);
      const paths = Array.from(
        { length: 21 },
        (_, index) => `f${String(index).padStart(2, '0')}.ts`,
      );
      const many = message({ paths, source: 'the passing review', perPath: true }, true);
      expect(many).toContain(`${paths.slice(0, 20).join(', ')} and 1 more.`);
      expect(many).not.toContain('f20.ts');
      expect(many).toContain('the report is back In Review');
      const unwritten = message({ paths: ['a.ts'], source: 'the approval', perPath: true }, false);
      expect(unwritten).toContain('the report could not be set back to In Review');
      expect(unwritten).not.toContain('the report is back In Review');
    }, 20_000);

    it('halts without a commit when the tree cannot be compared at finalize, leaving the badge at QA', async () => {
      const { root, run } = await setup();
      const internals = coordinator as unknown as {
        treeFingerprint(file: string): Promise<unknown>;
      };
      const original = internals.treeFingerprint.bind(coordinator);
      let calls = 0;
      // The review records its fingerprint; the read at finalize fails.
      const spy = vi.spyOn(internals, 'treeFingerprint').mockImplementation(async (file) => {
        if (++calls === 1) return original(file);
        throw new Error('git unavailable');
      });
      try {
        const { final } = await run();
        expect(final).toMatchObject({ state: 'halted', haltReason: 'REVIEWED_CHANGE_DIFFERS' });
        expect(final.message).toContain('could not be compared');
        expect(final.message).toContain('git unavailable');
        expect(commits(root)).toBe(1);
        expect(await badge(root)).toBe('QA');
      } finally {
        spy.mockRestore();
      }
    }, 20_000);

    it('finalizes as today when the passing review holds no fingerprint', async () => {
      // Reviews recorded as before fingerprints were kept: the verdict without one.
      const original = ExecutionStore.prototype.setReviewVerdict;
      const spy = vi
        .spyOn(ExecutionStore.prototype, 'setReviewVerdict')
        .mockImplementation(function (this: ExecutionStore, id, verdict, confidence) {
          original.call(this, id, verdict, confidence, null, null);
        });
      try {
        const { root, run, records } = await setup(
          {},
          after('review', async (cwd) => {
            await fs.writeFile(path.join(cwd, 'late.ts'), 'export const late = true;\n');
          }),
        );
        const { final } = await run();
        expect(final.state).toBe('completed');
        expect(commits(root)).toBe(2);
        const [review] = (await records()).filter((record) => record.phase === 'review');
        expect(review).toMatchObject({ reviewVerdict: 'promoted', reviewFingerprint: null });
      } finally {
        spy.mockRestore();
      }
    }, 20_000);
  });

  it('stores no verdict for a review that ended before it touched the badge (M8.3·2)', async () => {
    const { records, run } = await setup({ fail: 'review' });
    const { final } = await run();
    expect(final).toMatchObject({ state: 'halted', haltReason: 'HARNESS_EXECUTION_FAILED' });

    const [review] = await records();
    expect(review).toMatchObject({
      phase: 'review',
      exitCode: 3,
      reviewVerdict: null,
      reviewConfidence: null,
    });
  }, 20_000);

  it('stores no verdict for another phase that left the badge at In progress (M8.3·2)', async () => {
    const { records, run } = await setup({ inProgress: 'implement' });
    const { final } = await run();
    expect(final).toMatchObject({ state: 'halted', haltReason: 'STATUS_UNCHANGED' });

    const [implement] = await records();
    // In progress is a failed round only when a review left it there.
    expect(implement).toMatchObject({
      phase: 'implement',
      haltReason: 'STATUS_UNCHANGED',
      reviewVerdict: null,
      reviewConfidence: null,
    });
  }, 20_000);

  it.each(['live', 'ci-only', 'could-not-run'] as const)(
    'stores the verification level a review reported (%s) on its execution (M9.3·2)',
    async (level) => {
      const { records, run } = await setup({}, (adapter) => ({
        kind: adapter.kind,
        name: adapter.name,
        outputSchemaAs: adapter.outputSchemaAs,
        readsEvents: adapter.readsEvents,
        execute: async (prompt, cwd, options) => {
          const result = await adapter.execute(prompt, cwd, options);
          if (!prompt.startsWith('/review-report')) return result;
          // The review was asked with its own schema, and answers it.
          expect(JSON.stringify(options?.outputSchema)).toContain('"verification"');
          return {
            ...result,
            structuredOutput: {
              outcome: 'completed',
              summary: 'Reviewed.',
              questions: [],
              verification: level,
            },
          };
        },
      }));
      const { final } = await run();
      expect(final.state).toBe('completed');
      const [review, implement] = await records();
      expect(review).toMatchObject({ phase: 'review', reviewVerification: level });
      expect(implement).toMatchObject({ phase: 'implement', reviewVerification: null });
    },
    20_000,
  );

  describe('the criteria gate in a queue run (M9.4·2)', () => {
    /** After the stand-in review passes, its verdict callout carries these criteria. */
    const withCriteria =
      (verdicts: string[] | null) =>
      (adapter: HarnessAdapter): HarnessAdapter => ({
        kind: adapter.kind,
        name: adapter.name,
        outputSchemaAs: adapter.outputSchemaAs,
        readsEvents: adapter.readsEvents,
        execute: async (prompt, cwd, options) => {
          const result = await adapter.execute(prompt, cwd, options);
          if (prompt.startsWith('/review-report') && verdicts) {
            const file = prompt.split('\n')[0].split(' ')[1];
            const items = verdicts
              .map(
                (verdict, index) =>
                  `<li class="criterion" data-verdict="${verdict}"><span class="criterion-text">Criterion ${index + 1}</span> — <span class="criterion-evidence">e</span></li>`,
              )
              .join('');
            const content = await fs.readFile(file, 'utf8');
            await fs.writeFile(
              file,
              content.replace(
                'promoted to QA</b>',
                `promoted to QA</b><ul class="review-criteria">${items}</ul>`,
              ),
            );
          }
          return result;
        },
      });

    it('finalizes a passing review with every criterion met, and records met of total', async () => {
      const { records, run, root } = await setup({}, withCriteria(['met', 'met']));
      const { final } = await run();
      expect(final.state).toBe('completed');
      expect(git(root, ['log', '--oneline']).toString().trim().split('\n')).toHaveLength(2);
      const [review] = (await records()).filter((record) => record.phase === 'review');
      expect(review).toMatchObject({ reviewCriteriaMet: 2, reviewCriteriaTotal: 2 });
    }, 20_000);

    it('halts a passing score with a criterion not met before finalize, as a review gate failure', async () => {
      const { records, run, root, projectId } = await setup({}, withCriteria(['met', 'not-met']));
      const { final } = await run();
      // At the review phase, before finalize starts.
      expect(final).toMatchObject({
        state: 'halted',
        haltReason: 'REVIEW_GATE_FAILED',
        phase: 'review',
      });
      expect(final.message).toContain('"Criterion 2" (not-met)');
      // Nothing was committed.
      expect(git(root, ['log', '--oneline']).toString().trim().split('\n')).toHaveLength(1);
      const [review] = (await records()).filter((record) => record.phase === 'review');
      expect(review).toMatchObject({ reviewCriteriaMet: 1, reviewCriteriaTotal: 2 });

      // The owner may approve the halt as is, as for any review gate failure: it then commits.
      const approved = await daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'approve', note: 'Criterion 2 is covered elsewhere' },
      });
      expect(approved.statusCode, approved.body).toBe(200);
      expect((await coordinator!.waitForCompletion()).state).toBe('completed');
      expect(git(root, ['log', '--oneline']).toString().trim().split('\n')).toHaveLength(2);
    }, 20_000);

    it('gates a review with no criteria list on the confidence alone, and records no counts', async () => {
      const { records, run } = await setup({}, withCriteria(null));
      const { final } = await run();
      expect(final.state).toBe('completed');
      const [review] = (await records()).filter((record) => record.phase === 'review');
      expect(review).toMatchObject({ reviewCriteriaMet: null, reviewCriteriaTotal: null });
    }, 20_000);
  });

  it('stores the verdict of a review whose adapter failed after the badge moved (M8.3·2)', async () => {
    const { records, run } = await setup({}, (adapter) => ({
      kind: adapter.kind,
      name: adapter.name,
      outputSchemaAs: adapter.outputSchemaAs,
      readsEvents: adapter.readsEvents,
      execute: async (prompt, cwd, options) => {
        const result = await adapter.execute(prompt, cwd, options);
        // The review did its work on disk; then the adapter loses the CLI.
        if (prompt.startsWith('/review-report')) throw new Error('lost the CLI');
        return result;
      },
    }));
    const { final } = await run();
    expect(final).toMatchObject({ state: 'halted', haltReason: 'HARNESS_EXECUTION_FAILED' });

    const [review] = await records();
    expect(review).toMatchObject({
      phase: 'review',
      reviewVerdict: 'promoted',
      reviewConfidence: 95,
    });
  }, 20_000);

  it('writes the halt reason onto the record of a failed phase only', async () => {
    const { records, run } = await setup({ fail: 'implement' });

    const { final } = await run();

    expect(final.state).toBe('halted');
    const [implement, refine] = await records();
    expect(implement).toMatchObject({
      phase: 'implement',
      state: 'finished',
      exitCode: 3,
      timedOut: false,
      haltReason: 'HARNESS_EXECUTION_FAILED',
    });
    expect(final.haltReason).toBe(implement!.haltReason);
    expect(refine).toMatchObject({ phase: 'refine', exitCode: 0, haltReason: null });
  }, 20_000);

  it('writes the halt reason of a phase that exits 0 without advancing the report', async () => {
    const { records, run } = await setup({ stall: 'refine' });

    const { final } = await run();

    expect(final.state).toBe('halted');
    expect(final.haltReason).toBe('STATUS_UNCHANGED');
    const recorded = await records();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      phase: 'refine',
      state: 'finished',
      exitCode: 0,
      haltReason: 'STATUS_UNCHANGED',
    });
  }, 20_000);

  it('records a run through an adapter that takes no schema as unreported, whatever it returns', async () => {
    const report = { outcome: 'needs_owner_decision', summary: 'Two fit.', questions: ['Which?'] };
    const { calls, records, run } = await setup({}, (adapter) => ({
      // No `outputSchemaAs`, as with OpenCode and home-lab: nothing is asked of this adapter.
      kind: adapter.kind,
      name: adapter.name,
      execute: async (prompt, cwd, options) => ({
        ...(await adapter.execute(prompt, cwd, options)),
        structuredOutput: report,
      }),
    }));

    const { final } = await run();
    // What the run printed is not read as a report, so nothing halts it.
    expect(final.state).toBe('completed');
    for (const call of await calls()) {
      expect(call.args).not.toContain('--json-schema');
      expect(call.args).not.toContain('--output-schema');
      // The slash command alone, or a review's with what an unattended run can do after it.
      expect(String(call.args.at(-1)).split('\n')[0]).toMatch(/^\/[a-z-]+ \S+$/);
    }
    expect(
      (await records()).map((record) => [record.phase, record.reported, record.report]),
    ).toEqual([
      ['review', false, null],
      ['implement', false, null],
      ['refine', false, null],
    ]);
  }, 30_000);

  it('reports a record left unfinished by a killed daemon as interrupted after the restart', async () => {
    const { db, dbPath } = await setup();
    // What a daemon killed mid-phase leaves behind: the start write and nothing else.
    new ExecutionStore(db.getDatabase()).start({
      id: 'cut-off',
      taskId: 'A1',
      taskFile: 'docs/tasks/A1.html',
      phase: 'implement',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      command: 'codex',
      args: ['exec', '/implement-report A1.html'],
      cwd: '/repo',
      env: {},
    });
    const before = await daemon!.app.inject({ method: 'GET', url: '/api/executions/cut-off' });
    expect(before.json().data.state).toBe('running');
    await daemon!.stop();

    // The restart: a fresh daemon and coordinator over the same database file.
    const restartedDb = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    coordinator = new DrainCoordinator({ db: restartedDb, multiplexer, haltSupervisor });
    daemon = createDaemonServer({
      db: restartedDb,
      dbPath,
      port: 0,
      multiplexer,
      haltSupervisor,
      drainCoordinator: coordinator,
    });
    await daemon.start();

    const after = await daemon.app.inject({ method: 'GET', url: '/api/executions/cut-off' });
    expect(after.statusCode).toBe(200);
    expect(after.json().data).toMatchObject({
      id: 'cut-off',
      state: 'interrupted',
      endedAt: null,
      exitCode: null,
    });
  }, 20_000);

  it('logs a failed record write and reaches the same outcome', async () => {
    const { root, db, calls, run } = await setup();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Every record write now throws: the table is gone.
    db.getDatabase().exec('DROP TABLE executions');

    const { final } = await run();

    expect(final.state).toBe('completed');
    expect(final.completedTasks).toBe(1);
    expect((await calls()).map((call) => call.phase)).toEqual(['refine', 'implement', 'review']);
    expect(await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8')).toContain(
      '<span class="badge">Done',
    );
    const logged = errors.mock.calls.map((call) => String(call[0]));
    // A start and an end write failed for each of the three phases, and the review's verdict.
    expect(logged.filter((line) => line.includes('execution record write failed'))).toHaveLength(7);
    // The cost ledger is untouched by the failure.
    expect(
      (db.getDatabase().prepare('SELECT COUNT(*) AS n FROM cost_ledger').get() as { n: number }).n,
    ).toBe(3);
  }, 20_000);
});
