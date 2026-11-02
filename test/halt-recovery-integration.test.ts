import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { DrainRunStore } from '../src/db/drainRuns.js';
import { PipelineStore } from '../src/db/pipelines.js';
import { SkillStore } from '../src/db/skills.js';
import { QueueStore } from '../src/db/queue.js';
import { CostLedgerStore } from '../src/db/costLedger.js';
import { RateCardStore } from '../src/db/rateCards.js';
import { recordExecutionCost } from '../src/cost/ledger.js';
import { parseTokenUsage } from '../src/cost/tokenParser.js';
import { DrainCoordinator, toHarnessKind } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { createDaemonServer, stopOnTerminationSignals } from '../src/server/index.js';
import { applyAlignment } from '../src/skills/install.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import { cancelProcess, isProcessAlive } from '../src/supervisor/cancellation.js';
import type { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import type { HarnessAdapter, HarnessExecutionResult } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}<h2>Summary</h2><p>Body</p></body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';

const git = (root: string, args: string[]) =>
  execFileSync('git', ['-C', root, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).toString();

const OK: HarnessExecutionResult = { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
const FAILED: HarnessExecutionResult = { exitCode: 1, stdout: '', stderr: 'boom', durationMs: 1 };

type Harness = (context: {
  phase: string;
  id: string;
  taskFile: string;
  root: string;
  supervisor: ProcessSupervisor;
  haltSupervisor: HaltSupervisor;
}) => Promise<HarnessExecutionResult>;

/** Writes the phase's expected next badge, as a real harness would. */
async function advance(phase: string, id: string, taskFile: string, root: string) {
  if (phase === 'implement') {
    const writeups = path.join(root, 'docs', 'pr-writeups');
    await fs.mkdir(writeups, { recursive: true });
    await fs.writeFile(
      path.join(writeups, `${id}-pr-writeup.html`),
      '<h3><span class="file">src.txt</span></h3>',
    );
    await fs.writeFile(path.join(root, 'src.txt'), `change for ${id}\n`);
  }
  const next =
    phase === 'refine'
      ? 'Ready'
      : phase === 'implement'
        ? 'In Review'
        : phase === 'review'
          ? 'QA'
          : 'In Review';
  await fs.writeFile(taskFile, report(id, next, next === 'QA' ? PASSING_REVIEW : ''));
}

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 5_000) => {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

describe('durable halt resolution and recovery', () => {
  let directory: string | undefined;
  const daemons: ReturnType<typeof createDaemonServer>[] = [];

  let fakePathSaved: string | undefined;

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
      await daemon.drainCoordinator?.waitForCompletion();
      await daemon.stop();
    }
    if (fakePathSaved !== undefined) process.env.PATH = fakePathSaved;
    fakePathSaved = undefined;
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function repository(tasks: Record<string, string>) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-halt-')));
    const root = path.join(directory, 'repo');
    const taskDir = path.join(root, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, 'index.html'), '<html>Catalog</html>');
    for (const [id, content] of Object.entries(tasks)) {
      await fs.writeFile(path.join(taskDir, `${id}.html`), content);
    }
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    return { root, taskDir, dbPath: path.join(directory, 'baymax.db') };
  }

  async function daemonFor(dbPath: string, root: string, harness: Harness, events: string[]) {
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    const coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      adapterFactory: (phase, _stage, supervisor): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        outputSchemaAs: 'argument',
        async execute(prompt) {
          const command = prompt.split('\n')[0]!;
          const taskFile = command.slice(command.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
          events.push(`${id}:${phase}`);
          return harness({ phase, id, taskFile, root, supervisor, haltSupervisor });
        },
      }),
      async finalize(taskFile) {
        const id = path.basename(taskFile, '.html');
        events.push(`${id}:finalize`);
        await fs.writeFile(taskFile, report(id, 'Done'));
        git(root, ['add', '-A']);
        git(root, ['commit', '-q', '-m', `finalize ${id}`]);
      },
    });
    const daemon = createDaemonServer({
      db,
      dbPath,
      port: 0,
      multiplexer,
      haltSupervisor,
      drainCoordinator: coordinator,
    });
    daemons.push(daemon);
    await daemon.start();
    return { daemon, coordinator, haltSupervisor };
  }

  async function registerAndStage(
    daemon: ReturnType<typeof createDaemonServer>,
    root: string,
    ids: string[],
  ) {
    const registered = await daemon.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { path: root },
    });
    expect(registered.statusCode).toBe(201);
    const projectId = registered.json().data.id as string;
    const staged = await daemon.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: ids.map((id) => ({
          id,
          href: `${id}.html`,
          milestoneId: 'm1',
          milestoneTitle: 'M1',
        })),
      },
    });
    expect(staged.statusCode).toBe(201);
    return projectId;
  }

  const resolve = (
    daemon: ReturnType<typeof createDaemonServer>,
    projectId: string,
    payload: object,
  ) =>
    daemon.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/resolve`, payload });
  const startQueue = (daemon: ReturnType<typeof createDaemonServer>, projectId: string) =>
    daemon.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });

  it('does not carry the previous task phase over to the next task', async () => {
    const { root, dbPath } = await repository({
      A1: report('A1', 'Open'),
      A2: report('A2', 'Needs clarification', '<!-- CLARIFY\n  1. Which database?\n-->'),
    });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1', 'A2']);
    await startQueue(daemon, projectId);
    const final = await coordinator.waitForCompletion();
    expect(events).toContain('A1:finalize');
    expect(final.state).toBe('halted');
    expect(final.taskId).toBe('A2');
    expect(final.phase).toBeNull();
    const persisted = new DrainRunStore(daemon.db.getDatabase()).latest()!;
    expect(persisted.phase).toBeNull();
  }, 20_000);

  it('pause stops the run at the next phase boundary without killing the harness', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    let finishRefine = () => {};
    const refineGate = new Promise<void>((resolve) => (finishRefine = resolve));
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        if (phase === 'refine') await refineGate;
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect(
      (await daemon.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/pause` }))
        .statusCode,
    ).toBe(409);
    await startQueue(daemon, projectId);
    await waitFor(() => events.includes('A1:refine'));

    const paused = await daemon.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/pause`,
    });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().data.state).toBe('paused');
    // The running phase finishes normally; nothing is killed.
    finishRefine();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events).toEqual(['A1:refine']);
    expect(coordinator.getStatus().state).toBe('paused');
    expect(
      (await daemon.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })).json()
        .data.state,
    ).toBe('paused');
    expect(new DrainRunStore(daemon.db.getDatabase()).latest()!.state).toBe('paused');

    const resumed = await daemon.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resume`,
    });
    expect(resumed.statusCode).toBe(200);
    expect((await coordinator.waitForCompletion()).state).toBe('completed');
    expect(events).toEqual(['A1:refine', 'A1:implement', 'A1:review', 'A1:finalize']);
    expect(
      (await daemon.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/resume` }))
        .statusCode,
    ).toBe(409);
  }, 20_000);

  it('a run resumed from a pause re-checks HEAD before its next dispatch', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    // Land the pause inside the pre-dispatch checks that follow refine (the 2nd HEAD check after
    // refine: the first is the post-phase check), the window a phase-boundary pause cannot see.
    const internals = coordinator as unknown as {
      assertHeadUnchanged(repositoryPath: string, expected: string): Promise<void>;
    };
    const original = internals.assertHeadUnchanged.bind(coordinator);
    let checksAfterRefine = 0;
    let paused = false;
    internals.assertHeadUnchanged = async (repositoryPath, expected) => {
      await original(repositoryPath, expected);
      if (events.includes('A1:refine') && ++checksAfterRefine === 2 && !paused) {
        paused = true;
        coordinator.pause();
      }
    };
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await waitFor(() => paused && coordinator.getStatus().state === 'paused');
    await new Promise((resolve) => setTimeout(resolve, 100));

    // While paused, a foreign commit lands; the resumed run must see it before dispatching.
    await fs.writeFile(path.join(root, 'foreign.txt'), 'foreign');
    git(root, ['add', 'foreign.txt']);
    git(root, ['commit', '-q', '-m', 'foreign commit during pause']);
    coordinator.resume();
    const final = await coordinator.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(daemon.haltSupervisor!.currentHalt?.reason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
    expect(events).toEqual(['A1:refine']);
  }, 20_000);

  it('a paused run keeps owning the repository and still halts on a failed phase', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    let finishRefine = () => {};
    const refineGate = new Promise<void>((resolve) => (finishRefine = resolve));
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase }) => {
        if (phase === 'refine') await refineGate;
        return FAILED;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await waitFor(() => events.includes('A1:refine'));
    coordinator.pause();
    // Queue edits and a new start are refused while the paused run owns the repository.
    expect(
      (await daemon.app.inject({ method: 'DELETE', url: `/api/queue?projectId=${projectId}` }))
        .statusCode,
    ).toBe(409);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(409);
    // The phase that was already running fails after the pause request: the run halts.
    finishRefine();
    const final = await coordinator.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(daemon.haltSupervisor!.currentHalt?.reason).toBe('HARNESS_EXECUTION_FAILED');
  }, 20_000);

  it('a paused run stays frozen at the phase boundary while the operator works', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    let finishRefine = () => {};
    const refineGate = new Promise<void>((resolve) => (finishRefine = resolve));
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        if (phase === 'refine') await refineGate;
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await waitFor(() => events.includes('A1:refine'));
    coordinator.pause();
    // The operator starts working while the phase is still running.
    await fs.writeFile(path.join(root, 'scratch.txt'), 'operator notes');
    finishRefine();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Frozen: no checks run while paused, so the scratch file raises no halt.
    expect(coordinator.getStatus().state).toBe('paused');
    expect(daemon.haltSupervisor!.isHalted).toBe(false);
    expect(events).toEqual(['A1:refine']);

    await fs.rm(path.join(root, 'scratch.txt'));
    coordinator.resume();
    expect((await coordinator.waitForCompletion()).state).toBe('completed');
  }, 20_000);

  it('a daemon stop during a paused run waits for the running phase and restores halted', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    let finishRefine = () => {};
    const refineGate = new Promise<void>((resolve) => (finishRefine = resolve));
    let refineFinished = false;
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        if (phase === 'refine') {
          await refineGate;
          refineFinished = true;
        }
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await waitFor(() => events.includes('A1:refine'));
    coordinator.pause();

    let stopped = false;
    const stopping = coordinator.shutdown().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The stop fences the paused run: it does not return while its phase is still running.
    expect(stopped).toBe(false);
    finishRefine();
    await stopping;
    expect(refineFinished).toBe(true);
    expect(coordinator.getStatus().state).toBe('halted');
    expect(coordinator.getStatus().haltReason).toBe('DAEMON_STOPPED');
    expect(events).toEqual(['A1:refine']);
  }, 20_000);

  it('abort while paused ends the run, and a paused run left by a crash restores halted', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    let finishRefine = () => {};
    const refineGate = new Promise<void>((resolve) => (finishRefine = resolve));
    const first = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        if (phase === 'refine') await refineGate;
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    await startQueue(first.daemon, projectId);
    await waitFor(() => events.includes('A1:refine'));
    first.coordinator.pause();
    finishRefine();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const aborted = await resolve(first.daemon, projectId, { action: 'abort' });
    expect(aborted.statusCode).toBe(200);
    expect(aborted.json().data.run.state).toBe('aborted');
    expect(events).toEqual(['A1:refine']);
    await first.daemon.stop();

    const crashDb = createDatabaseManager({ dbPath });
    crashDb.initialize();
    const store = new DrainRunStore(crashDb.getDatabase());
    store.save({ ...store.latest()!, state: 'paused', phase: 'implement' });
    crashDb.close();
    const second = await daemonFor(dbPath, root, async () => OK, events);
    expect(second.coordinator.getStatus().state).toBe('halted');
    expect(second.haltSupervisor.currentHalt?.reason).toBe('DAEMON_STOPPED');
  }, 20_000);

  describe('cost ledger from actual phase runs (#M6.4·1)', () => {
    const USAGE = 'done\nInput tokens: 1,000\nOutput tokens: 200\n';
    const ledger = (daemon: ReturnType<typeof createDaemonServer>) =>
      new CostLedgerStore(daemon.db.getDatabase()).getAll();
    // The seeded models have no price until the user enters one (#M7.2·4); these tests price them.
    const priceSeedModels = (daemon: ReturnType<typeof createDaemonServer>) => {
      const cards = new RateCardStore(daemon.db.getDatabase());
      for (const [model, provider] of [
        ['claude-opus-5-5', 'anthropic'],
        ['gpt-6.1-sol', 'openai'],
      ] as const) {
        cards.upsertRateCard({
          model,
          provider,
          displayName: model,
          inputRatePerMillion: 5,
          outputRatePerMillion: 25,
        });
      }
    };

    it('records one attributed row per harness execution', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
      const { daemon, coordinator } = await daemonFor(
        dbPath,
        root,
        async ({ phase, id, taskFile }) => {
          await advance(phase, id, taskFile, root);
          return { ...OK, stdout: USAGE };
        },
        [],
      );
      priceSeedModels(daemon);
      const projectId = await registerAndStage(daemon, root, ['A1']);
      await startQueue(daemon, projectId);
      expect((await coordinator.waitForCompletion()).state).toBe('completed');

      const rows = ledger(daemon).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
      expect(rows.map((row) => row.phase).sort()).toEqual(['implement', 'refine', 'review']);
      for (const row of rows) {
        expect(row.taskFile).toBe('docs/tasks/A1.html');
        expect(row.milestone).toBe('m1');
        expect(row.projectId).toBe(projectId);
        expect(row.inputTokens).toBe(1000);
        expect(row.outputTokens).toBe(200);
        expect(row.totalCostUsd).toBeGreaterThan(0);
      }
      const refine = rows.find((row) => row.phase === 'refine')!;
      expect([refine.harness, refine.model]).toEqual(['claude', 'claude-opus-5-5']);
      const implement = rows.find((row) => row.phase === 'implement')!;
      expect([implement.harness, implement.model]).toEqual(['codex', 'gpt-6.1-sol']);
    }, 20_000);

    it('never counts one execution twice; a retry adds only the phase it re-runs', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
      let failRefine = true;
      const harness: Harness = async ({ phase, id, taskFile }) => {
        if (phase === 'refine' && failRefine) return { ...FAILED, stdout: USAGE };
        await advance(phase, id, taskFile, root);
        return { ...OK, stdout: USAGE };
      };
      const first = await daemonFor(dbPath, root, harness, []);
      const projectId = await registerAndStage(first.daemon, root, ['A1']);
      await startQueue(first.daemon, projectId);
      expect((await first.coordinator.waitForCompletion()).state).toBe('halted');
      // The failed refine still ran, so it cost something.
      expect(ledger(first.daemon).map((row) => row.phase)).toEqual(['refine']);

      // Writing the same execution again changes nothing.
      const [row] = ledger(first.daemon);
      const again = recordExecutionCost({
        executionId: row.id,
        taskFile: row.taskFile,
        phase: row.phase,
        harness: 'claude',
        model: row.model,
        tokens: parseTokenUsage(USAGE, 'claude'),
        db: first.daemon.db.getDatabase(),
      });
      expect(again.created).toBe(false);
      expect(ledger(first.daemon)).toHaveLength(1);
      await first.daemon.stop();

      // A restart by itself records nothing; the retry records the phases it actually runs.
      failRefine = false;
      const second = await daemonFor(dbPath, root, harness, []);
      expect(ledger(second.daemon)).toHaveLength(1);
      expect((await resolve(second.daemon, projectId, { action: 'retry' })).statusCode).toBe(200);
      expect((await second.coordinator.waitForCompletion()).state).toBe('completed');
      expect(
        ledger(second.daemon)
          .map((entry) => entry.phase)
          .sort(),
      ).toEqual(['implement', 'refine', 'refine', 'review']);
    }, 30_000);

    it('keeps zero-cost home-lab executions with their tokens', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
      const { daemon, coordinator } = await daemonFor(
        dbPath,
        root,
        async ({ phase, id, taskFile }) => {
          await advance(phase, id, taskFile, root);
          return {
            ...OK,
            stdout:
              'prompt_tokens: 900\ncompletion_tokens: 100\nInput tokens: 900\nOutput tokens: 100\n',
          };
        },
        [],
      );
      const projectId = await registerAndStage(daemon, root, ['A1']);
      const pipelines = (await daemon.app.inject({ method: 'GET', url: '/api/pipelines' })).json()
        .data as Array<{ id: string; name: string }>;
      const economy = pipelines.find((pipeline) => pipeline.name === 'Economy Local')!;
      const queue = (
        await daemon.app.inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })
      ).json().data.items as Array<{ queueId: string }>;
      expect(
        (
          await daemon.app.inject({
            method: 'PUT',
            url: `/api/queue/${queue[0].queueId}/pipeline`,
            payload: { projectId, pipelineId: economy.id },
          })
        ).statusCode,
      ).toBe(200);
      await startQueue(daemon, projectId);
      expect((await coordinator.waitForCompletion()).state).toBe('completed');
      const rows = ledger(daemon);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.harness).toBe('opencode');
        expect(row.totalCostUsd).toBe(0);
        // Parsed, not estimated: exactly the usage the harness printed.
        expect([row.inputTokens, row.outputTokens]).toEqual([900, 100]);
      }
    }, 20_000);

    it('dashboard totals match the selected project rows only', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
      const { daemon, coordinator } = await daemonFor(
        dbPath,
        root,
        async ({ phase, id, taskFile }) => {
          await advance(phase, id, taskFile, root);
          return { ...OK, stdout: USAGE };
        },
        [],
      );
      priceSeedModels(daemon);
      const projectId = await registerAndStage(daemon, root, ['A1']);
      await startQueue(daemon, projectId);
      await coordinator.waitForCompletion();
      // Another project's cost must not leak into this project's totals.
      const otherRoot = path.join(directory!, 'other');
      await fs.mkdir(path.join(otherRoot, 'docs', 'tasks'), { recursive: true });
      await fs.writeFile(path.join(otherRoot, 'docs', 'tasks', 'index.html'), '<html></html>');
      git(otherRoot, ['init', '-q', '-b', 'main']);
      git(otherRoot, ['add', '.']);
      git(otherRoot, ['commit', '-q', '-m', 'initial']);
      const other = (
        await daemon.app.inject({
          method: 'POST',
          url: '/api/projects',
          payload: { path: otherRoot },
        })
      ).json().data.id as string;
      new CostLedgerStore(daemon.db.getDatabase()).insert({
        taskFile: 'docs/tasks/B1.html',
        projectId: other,
        phase: 'refine',
        harness: 'claude',
        model: 'claude-3-opus-latest',
        inputTokens: 5,
        outputTokens: 5,
        apiCostUsd: 9.5,
        totalCostUsd: 9.5,
      });

      const rows = ledger(daemon).filter((row) => row.projectId === projectId);
      expect(rows).toHaveLength(3);
      const expected = rows.reduce((sum, row) => sum + row.totalCostUsd, 0);
      expect(expected).toBeGreaterThan(0);
      const summary = (
        await daemon.app.inject({ method: 'GET', url: `/api/costs/summary?projectId=${projectId}` })
      ).json().data;
      expect(summary.totals.totalApiCostUsd).toBeCloseTo(expected, 6);
      expect(summary.totals.totalInputTokens).toBe(
        rows.reduce((sum, row) => sum + row.inputTokens, 0),
      );
      expect(summary.totals.totalCostUsd).toBeCloseTo(expected, 6);
      expect(summary.totals.totalApiCostUsd).toBeLessThan(9.5);
    }, 20_000);

    it('maps pipeline harness names onto parser kinds', () => {
      expect(toHarnessKind('claude-code')).toBe('claude');
      expect(toHarnessKind('claude')).toBe('claude');
      expect(toHarnessKind('homelab')).toBe('opencode');
      expect(toHarnessKind('opencode')).toBe('opencode');
      expect(toHarnessKind('agy')).toBe('agy');
      expect(toHarnessKind('codex')).toBe('codex');
    });

    it('a failed ledger write is logged and broadcast, and the run still completes', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
      const { daemon, coordinator } = await daemonFor(
        dbPath,
        root,
        async ({ phase, id, taskFile }) => {
          await advance(phase, id, taskFile, root);
          return { ...OK, stdout: USAGE };
        },
        [],
      );
      daemon.db
        .getDatabase()
        .exec(
          "CREATE TRIGGER fail_ledger BEFORE INSERT ON cost_ledger BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        );
      const frames: string[] = [];
      const multiplexer = daemon.app.multiplexer!;
      const broadcast = multiplexer.broadcast.bind(multiplexer);
      vi.spyOn(multiplexer, 'broadcast').mockImplementation(((frame: { type: string }) => {
        frames.push(frame.type);
        return broadcast(frame as Parameters<typeof broadcast>[0]);
      }) as typeof multiplexer.broadcast);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const projectId = await registerAndStage(daemon, root, ['A1']);
        await startQueue(daemon, projectId);
        expect((await coordinator.waitForCompletion()).state).toBe('completed');
        expect(frames.filter((type) => type === 'task:cost_error')).toHaveLength(3);
        expect(
          logged.mock.calls.filter(([line]) => String(line).includes('disk full')),
        ).toHaveLength(3);
        expect(ledger(daemon)).toEqual([]);
      } finally {
        logged.mockRestore();
      }
    }, 20_000);

    it('records a phase killed by abort with the usage it printed', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
      const { daemon, coordinator } = await daemonFor(
        dbPath,
        root,
        async ({ supervisor }) => {
          const result = await supervisor.spawnProcess({
            command: 'sh',
            args: ['-c', 'echo "Input tokens: 1,000"; echo "Output tokens: 200"; exec sleep 30'],
            cwd: root,
          });
          return { ...OK, stdout: result.stdout, exitCode: result.exitCode ?? 1 };
        },
        [],
      );
      const projectId = await registerAndStage(daemon, root, ['A1']);
      await startQueue(daemon, projectId);
      await waitFor(() => coordinator.processSupervisor.getActiveProcesses().length > 0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await resolve(daemon, projectId, { action: 'abort' })).statusCode).toBe(200);
      const rows = ledger(daemon);
      expect(rows).toHaveLength(1);
      expect(rows[0].phase).toBe('refine');
      expect([rows[0].inputTokens, rows[0].outputTokens]).toEqual([1000, 200]);
    }, 20_000);
  });

  it('restores the halted task and reason after a restart', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    const first = await daemonFor(dbPath, root, async () => FAILED, events);
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    expect((await startQueue(first.daemon, projectId)).statusCode).toBe(202);
    expect((await first.coordinator.waitForCompletion()).state).toBe('halted');
    const firstHaltTimestamp = first.haltSupervisor.currentHalt!.timestamp;
    await first.daemon.stop();

    const second = await daemonFor(dbPath, root, async () => OK, events);
    const halt = (
      await second.daemon.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run/halt` })
    ).json().data;
    expect(halt.isHalted).toBe(true);
    expect(halt.currentHalt.taskId).toBe('A1');
    expect(halt.currentHalt.reason).toBe('HARNESS_EXECUTION_FAILED');
    const execution = (
      await second.daemon.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })
    ).json().data;
    expect(execution.state).toBe('halted');
    expect(execution.taskId).toBe('A1');
    expect(execution.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(halt.currentHalt.timestamp).toBe(firstHaltTimestamp);
    expect((await startQueue(second.daemon, projectId)).statusCode).toBe(409);
  }, 20_000);

  it('retries a mid-task halt with the uncommitted bundle intact', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    let failImplement = true;
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        await advance(phase, id, taskFile, root);
        if (phase === 'implement' && failImplement) {
          failImplement = false;
          return FAILED;
        }
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    expect(git(root, ['status', '--porcelain'])).toContain('src.txt');

    const retried = await resolve(daemon, projectId, { action: 'retry', taskId: 'A1' });
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.run.state).toBe('running');
    const final = await coordinator.waitForCompletion();
    expect(final.state).toBe('completed');
    expect(events).toEqual(['A1:implement', 'A1:review', 'A1:finalize']);
    expect(git(root, ['show', 'HEAD:src.txt'])).toBe('change for A1\n');
  }, 20_000);

  it('skips the halted task for good and refuses a skip that would strand its bundle', async () => {
    const { root, dbPath } = await repository({
      A1: report('A1', 'Open'),
      A2: report('A2', 'Open'),
    });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        if (id === 'A1') {
          // The halted task's own bundle: allowed for retry, but a skip would strand it.
          await fs.writeFile(taskFile, report('A1', 'Ready'));
          return FAILED;
        }
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1', 'A2']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');

    const refused = await resolve(daemon, projectId, { action: 'skip' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain('docs/tasks/A1.html');
    expect(coordinator.getStatus().skippedTaskIds).toEqual([]);

    git(root, ['checkout', '--', 'docs/tasks/A1.html']);
    const skipped = await resolve(daemon, projectId, { action: 'skip', taskId: 'A1' });
    expect(skipped.statusCode).toBe(200);
    const final = await coordinator.waitForCompletion();
    expect(final.state).toBe('completed');
    expect(final.skippedTaskIds).toEqual(['A1']);
    expect(events.filter((event) => event.startsWith('A1:'))).toEqual(['A1:refine']);
    expect(events).toContain('A2:finalize');
  }, 20_000);

  it('stops before the next dispatch when a halt is raised outside the coordinator', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile, haltSupervisor }) => {
        await advance(phase, id, taskFile, root);
        haltSupervisor.triggerHalt({ reason: 'MANUAL_HALT', message: 'operator stop' });
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    const final = await coordinator.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(final.message).toBe('operator stop');
    expect(events).toEqual(['A1:refine']);
  }, 20_000);

  it('abort kills the running harness group and ends the run', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    const pidFile = path.join(directory!, 'grandchild.pid');
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ supervisor }) => {
        const result = await supervisor.spawnProcess({
          command: 'sh',
          args: ['-c', `sleep 30 & echo $! > "${pidFile}"; wait`],
          cwd: root,
        });
        return { ...OK, exitCode: result.exitCode ?? 1 };
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await fs.stat(pidFile).catch(() => null)) !== null);
    await waitFor(async () => (await fs.readFile(pidFile, 'utf8')).trim().length > 0);
    const leader = coordinator.processSupervisor.getActiveProcesses()[0].pid!;
    const grandchild = Number((await fs.readFile(pidFile, 'utf8')).trim());
    expect(isProcessAlive(leader)).toBe(true);
    expect(isProcessAlive(grandchild)).toBe(true);

    const aborted = await resolve(daemon, projectId, { action: 'abort' });
    expect(aborted.statusCode).toBe(200);
    expect(aborted.json().data.run.state).toBe('aborted');
    expect(isProcessAlive(leader)).toBe(false);
    expect(isProcessAlive(grandchild)).toBe(false);
    expect(daemon.haltSupervisor!.isHalted).toBe(false);
    // The killed phase's failure belongs to the abort, not a new halt.
    expect(daemon.haltSupervisor!.haltHistory).toHaveLength(0);
    expect((await resolve(daemon, projectId, { action: 'abort' })).statusCode).toBe(409);
    expect((await resolve(daemon, projectId, { action: 'retry' })).statusCode).toBe(409);
  }, 20_000);

  it('stopping the daemon kills the harness, mutates no Git state, and restores halted', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    const first = await daemonFor(
      dbPath,
      root,
      async ({ supervisor }) => {
        const result = await supervisor.spawnProcess({
          command: 'sleep',
          args: ['30'],
          cwd: root,
        });
        return { ...OK, exitCode: result.exitCode ?? 1 };
      },
      events,
    );
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    const head = git(root, ['rev-parse', 'HEAD']);
    expect((await startQueue(first.daemon, projectId)).statusCode).toBe(202);
    await waitFor(() => first.coordinator.processSupervisor.getActiveProcesses().length > 0);
    const pid = first.coordinator.processSupervisor.getActiveProcesses()[0].pid!;

    await first.daemon.stop();
    expect(isProcessAlive(pid)).toBe(false);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(root, ['status', '--porcelain'])).toBe('');

    const second = await daemonFor(dbPath, root, async () => OK, events);
    expect(second.haltSupervisor.currentHalt?.reason).toBe('DAEMON_STOPPED');
    expect(second.coordinator.getStatus().taskId).toBe('A1');
  }, 20_000);

  it('writes clarification answers into the report before refine runs again', async () => {
    const blocked = report(
      'A1',
      'Needs clarification',
      '<!-- CLARIFY\n  1. Which database?\n-->\n<div class="callout callout--warn"><b>Needs clarification</b></div>',
    );
    const { root, dbPath } = await repository({ A1: blocked });
    const events: string[] = [];
    let seenAtRefine = '';
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        if (phase === 'refine') seenAtRefine = await fs.readFile(taskFile, 'utf8');
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    expect(daemon.haltSupervisor!.currentHalt?.reason).toBe('NEEDS_CLARIFICATION');
    expect(daemon.haltSupervisor!.currentHalt?.clarificationQuestions).toEqual(['Which database?']);

    expect(
      (await resolve(daemon, projectId, { action: 'clarify', answers: [' '] })).statusCode,
    ).toBe(400);

    const answered = await resolve(daemon, projectId, {
      action: 'clarify',
      answers: ['SQLite <local>'],
    });
    expect(answered.statusCode).toBe(200);
    await coordinator.waitForCompletion();
    expect(events[0]).toBe('A1:refine');
    expect(seenAtRefine).toContain('SQLite &lt;local&gt;');
    expect(seenAtRefine).toContain('<b>Which database?</b>');
    expect(seenAtRefine).toContain('<!-- ANSWERED CLARIFY');
    expect(seenAtRefine).toMatch(/<b>Status<\/b> <span class="badge[^"]*">Open</);
    expect(seenAtRefine).toContain('<h2>Clarification</h2>');
    expect(coordinator.getStatus().state).toBe('completed');
  }, 20_000);

  it('refuses a retry while the report still asks, and takes one once it was edited by hand', async () => {
    const asking = report('A1', 'Open', '<!-- CLARIFY\n  1. Which database?\n-->');
    const { root, dbPath } = await repository({ A1: asking });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    const halt = daemon.haltSupervisor!.currentHalt;
    expect(halt?.reason).toBe('NEEDS_CLARIFICATION');

    const refused = await resolve(daemon, projectId, { action: 'retry' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain('Use Submit Answers');
    // The same halt, so the cockpit keeps what the operator typed.
    expect(daemon.haltSupervisor!.currentHalt?.timestamp).toBe(halt?.timestamp);
    expect(coordinator.getStatus().state).toBe('halted');
    expect(events).toEqual([]);

    await fs.writeFile(path.join(root, 'docs', 'tasks', 'A1.html'), report('A1', 'Open'));
    expect((await resolve(daemon, projectId, { action: 'retry' })).statusCode).toBe(200);
    await waitFor(() => events.includes('A1:refine'));
    await coordinator.waitForCompletion();
  }, 20_000);

  it('only accepts clarification answers for a clarification halt', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => FAILED, []);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await coordinator.waitForCompletion();
    const refused = await resolve(daemon, projectId, { action: 'clarify', answers: ['anything'] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain('clarification halt');
  }, 20_000);

  const FAILED_ROUNDS = [1, 2, 3]
    .map(
      (day) =>
        `<div class="callout callout--bad"><b>Review 2026-10-0${day} — confidence 88 — Changes requested</b></div>`,
    )
    .join('');

  /** A harness whose review always comes back failed for the third time. */
  const cappedReview: Harness = async ({ phase, id, taskFile, root }) => {
    await advance(phase, id, taskFile, root);
    if (phase === 'implement') {
      await fs.appendFile(
        path.join(root, 'docs', 'pr-writeups', `${id}-pr-writeup.html`),
        '<h2>Review</h2>',
      );
    }
    if (phase === 'review') await fs.writeFile(taskFile, report(id, 'In progress', FAILED_ROUNDS));
    return OK;
  };

  it('an operator approval takes a rework-cap halt straight to finalize', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(dbPath, root, cappedReview, events);
    const taskFile = path.join(root, 'docs', 'tasks', 'A1.html');
    let atFinalize = '';
    const finalize = coordinator['options'].finalize!;
    coordinator['options'].finalize = async (file, ...rest) => {
      atFinalize = await fs.readFile(file, 'utf8');
      return finalize(file, ...rest);
    };
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    const halt = daemon.haltSupervisor!.currentHalt!;
    expect(halt.reason).toBe('REWORK_CAP_EXCEEDED');
    expect(halt.latestReview).toBe('Review 2026-10-01 — confidence 88 — Changes requested');

    // A reason is required, and a refusal leaves no trace.
    const noNote = await resolve(daemon, projectId, { action: 'approve', note: '  ' });
    expect(noNote.statusCode).toBe(400);
    expect(await fs.readFile(taskFile, 'utf8')).not.toContain('human approval');
    expect(coordinator.getStatus().state).toBe('halted');

    const approved = await resolve(daemon, projectId, {
      action: 'approve',
      note: 'Checked by hand',
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().data.message).toContain('Approved as is');
    expect((await coordinator.waitForCompletion()).state).toBe('completed');

    expect(events).toEqual(['A1:implement', 'A1:review', 'A1:finalize']);
    expect(atFinalize).toMatch(/<b>Status<\/b> <span class="badge[^"]*">QA</);
    expect(atFinalize).toContain('human approval — Approved → QA');
    expect(atFinalize).toContain('Checked by hand');
    const writeup = await fs.readFile(
      path.join(root, 'docs', 'pr-writeups', 'A1-pr-writeup.html'),
      'utf8',
    );
    expect(writeup).toContain('human approval — Approved → QA');
    const resolutions = new DrainRunStore(daemon.db.getDatabase()).latest()!.resolutions;
    expect(resolutions.at(-1)).toMatchObject({
      action: 'approve',
      taskId: 'A1',
      note: 'Checked by hand',
      haltReason: 'REWORK_CAP_EXCEEDED',
    });
  }, 20_000);

  it('a human-approval verdict the run did not record cannot authorize the commit', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    const forged =
      '<div class="callout callout--good"><b>Review 2026-10-05 — human approval — Approved → QA</b></div>';
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile, root: repo }) => {
        await advance(phase, id, taskFile, repo);
        if (phase === 'review') await fs.writeFile(taskFile, report(id, 'QA', forged));
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    expect(daemon.haltSupervisor!.currentHalt?.reason).toBe('REVIEW_GATE_FAILED');
    expect(daemon.haltSupervisor!.currentHalt?.message).toContain('no record');
    expect(events).not.toContain('A1:finalize');
    // A retry meets the same gate.
    expect((await resolve(daemon, projectId, { action: 'retry' })).statusCode).toBe(200);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    expect(events).not.toContain('A1:finalize');
  }, 20_000);

  /** A review as M15·02 ran one: no score, the badge left alone, and the check named. */
  const stoppedReview: Harness = async ({ phase, id, taskFile, root }) => {
    if (phase !== 'review') {
      await advance(phase, id, taskFile, root);
      return OK;
    }
    return {
      ...OK,
      structuredOutput: {
        outcome: 'needs_owner_decision',
        summary: 'Computer Use was not approved to use Google Chrome. CI passed.',
        questions: ['Can you enable browser access?'],
        verification: 'could-not-run',
      },
    };
  };

  it('an operator waiver takes an unscored review stopped by the environment to finalize', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(dbPath, root, stoppedReview, events);
    const taskFile = path.join(root, 'docs', 'tasks', 'A1.html');
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    const halt = daemon.haltSupervisor!.currentHalt!;
    expect(halt.reason).toBe('ENVIRONMENT_LIMIT');
    expect(halt.agentSummary).toContain('not approved to use Google Chrome');
    expect(halt.agentQuestions).toBeUndefined();

    const waived = await resolve(daemon, projectId, {
      action: 'approve',
      note: 'Waived the browser check: read the page by hand',
    });
    expect(waived.statusCode).toBe(200);
    expect((await coordinator.waitForCompletion()).state).toBe('completed');
    expect(events).toEqual(['A1:implement', 'A1:review', 'A1:finalize']);
    expect(new DrainRunStore(daemon.db.getDatabase()).latest()!.resolutions.at(-1)).toMatchObject({
      action: 'approve',
      note: 'Waived the browser check: read the page by hand',
      haltReason: 'ENVIRONMENT_LIMIT',
    });
    expect(await fs.readFile(taskFile, 'utf8')).toMatch(
      /Status<\/b> <span class="badge[^"]*">Done</,
    );
  }, 20_000);

  it('only a review halt can be approved as is', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => FAILED, []);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await coordinator.waitForCompletion();
    const refused = await resolve(daemon, projectId, { action: 'approve', note: 'ship it' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain('review halt');
    expect(new DrainRunStore(daemon.db.getDatabase()).latest()!.resolutions).toEqual([]);
  }, 20_000);

  async function publishing() {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-halt-')));
    const remote = path.join(directory, 'remote.git');
    const flag = path.join(directory, 'fail.flag');
    const slow = path.join(directory, 'slow.flag');
    const pushing = path.join(directory, 'pushing.marker');
    await fs.mkdir(remote);
    git(remote, ['init', '-q', '--bare', '-b', 'main']);
    await fs.writeFile(
      path.join(remote, 'hooks', 'pre-receive'),
      `#!/bin/sh\n[ -f "${flag}" ] && exit 1\nif [ -f "${slow}" ]; then touch "${pushing}"; sleep 3; fi\nexit 0\n`,
    );
    await fs.chmod(path.join(remote, 'hooks', 'pre-receive'), 0o755);
    const root = path.join(directory, 'repo');
    const taskDir = path.join(root, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, 'index.html'), '<html>Catalog</html>');
    await fs.writeFile(path.join(taskDir, 'A1.html'), report('A1', 'In Review'));
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.name', 'Test']);
    git(root, ['config', 'user.email', 'test@example.com']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-q', '-u', 'origin', 'main']);
    const dbPath = path.join(directory, 'baymax.db');

    const build = async () => {
      const db = createDatabaseManager({ dbPath });
      const multiplexer = new TerminalMultiplexer();
      const haltSupervisor = new HaltSupervisor({ multiplexer });
      const coordinator = new DrainCoordinator({
        db,
        multiplexer,
        haltSupervisor,
        adapterFactory: (): HarnessAdapter => ({
          kind: 'codex',
          name: 'test reviewer',
          async execute(prompt) {
            const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
            const writeups = path.join(root, 'docs', 'pr-writeups');
            await fs.mkdir(writeups, { recursive: true });
            await fs.writeFile(
              path.join(writeups, 'A1-pr-writeup.html'),
              '<div class="meta-row"><span><b>Status</b> <span class="badge">Approved · QA</span></span></div>' +
                '<h3><span class="file">src.txt</span></h3>',
            );
            await fs.writeFile(path.join(root, 'src.txt'), 'task change\n');
            await fs.writeFile(taskFile, report('A1', 'QA', PASSING_REVIEW));
            return OK;
          },
        }),
      });
      const daemon = createDaemonServer({
        db,
        dbPath,
        port: 0,
        multiplexer,
        haltSupervisor,
        drainCoordinator: coordinator,
      });
      daemons.push(daemon);
      await daemon.start();
      return { daemon, coordinator };
    };

    return { root, remote, flag, slow, pushing, build };
  }

  it('pushes an unpushed finalize commit recorded before a restart', async () => {
    const { root, remote, flag, build } = await publishing();
    await fs.writeFile(flag, '');
    const first = await build();
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    expect((await startQueue(first.daemon, projectId)).statusCode).toBe(202);
    expect((await first.coordinator.waitForCompletion()).state).toBe('halted');
    const taskCommit = git(root, ['rev-parse', 'HEAD']).trim();
    await first.daemon.stop();

    await fs.rm(flag);
    const second = await build();
    const retried = await resolve(second.daemon, projectId, { action: 'retry' });
    expect(retried.statusCode).toBe(200);
    expect((await second.coordinator.waitForCompletion()).state).toBe('completed');
    const subjects = git(remote, ['log', '--format=%s', 'main']).trim().split('\n');
    expect(subjects.filter((subject) => subject.startsWith('task:'))).toHaveLength(1);
    expect(git(remote, ['rev-parse', 'main~1']).trim()).toBe(taskCommit);
  }, 30_000);

  it('names the run on a halt restored from before halts named it, and on the Done frame (M10.2·2)', async () => {
    const { root, flag, build } = await publishing();
    await fs.writeFile(flag, '');
    const first = await build();
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    expect((await startQueue(first.daemon, projectId)).statusCode).toBe(202);
    const halted = await first.coordinator.waitForCompletion();
    expect(halted.state).toBe('halted');
    const runId = halted.runId!;
    // A halt recorded by an earlier version carries neither field.
    first.daemon.db
      .getDatabase()
      .prepare("UPDATE drain_runs SET halt_json = json_remove(halt_json, '$.projectId', '$.runId')")
      .run();
    expect(new DrainRunStore(first.daemon.db.getDatabase()).latest()!.halt).not.toHaveProperty(
      'runId',
    );
    await first.daemon.stop();

    await fs.rm(flag);
    const second = await build();
    const status = (
      await second.daemon.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run/halt` })
    ).json().data;
    expect(status).toMatchObject({ isHalted: true, projectId, runId });
    expect(status.currentHalt).toMatchObject({ projectId, runId });

    const frames: Array<{ type: string; projectId?: string; runId?: string }> = [];
    const multiplexer = second.daemon.app.multiplexer!;
    const broadcast = multiplexer.broadcast.bind(multiplexer);
    vi.spyOn(multiplexer, 'broadcast').mockImplementation(((frame: { type: string }) => {
      frames.push(frame);
      return broadcast(frame as Parameters<typeof broadcast>[0]);
    }) as typeof multiplexer.broadcast);
    expect((await resolve(second.daemon, projectId, { action: 'retry' })).statusCode).toBe(200);
    expect((await second.coordinator.waitForCompletion()).state).toBe('completed');
    expect(frames.find((frame) => frame.type === 'task:resumed')).toMatchObject({
      projectId,
      runId,
    });
    expect(frames.find((frame) => frame.type === 'task:completed')).toMatchObject({
      projectId,
      runId,
    });
  }, 30_000);

  const doneCommits = (repo: string) =>
    git(repo, ['log', '--format=%s', 'main'])
      .trim()
      .split('\n')
      .filter((subject) => subject.startsWith('docs(tasks)'));

  it('stops a finalize in flight without further Git mutation and resumes after a restart', async () => {
    const { root, remote, slow, pushing, build } = await publishing();
    await fs.writeFile(slow, '');
    const first = await build();
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    expect((await startQueue(first.daemon, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await fs.stat(pushing).catch(() => null)) !== null, 10_000);

    const stopping = Date.now();
    await first.daemon.stop();
    expect(Date.now() - stopping).toBeLessThan(3_000);
    const headAfterStop = git(root, ['rev-parse', 'HEAD']);
    expect(doneCommits(root)).toEqual([]);
    expect(await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8')).toContain(
      '>QA<',
    );
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(headAfterStop);
    expect(doneCommits(remote)).toEqual([]);

    await fs.rm(slow);
    const second = await build();
    expect(second.coordinator.getStatus().haltReason).toBe('DAEMON_STOPPED');
    expect((await resolve(second.daemon, projectId, { action: 'retry' })).statusCode).toBe(200);
    expect((await second.coordinator.waitForCompletion()).state).toBe('completed');
    const subjects = git(remote, ['log', '--format=%s', 'main']).trim().split('\n');
    expect(subjects.filter((subject) => subject.startsWith('task:'))).toHaveLength(1);
    expect(doneCommits(remote)).toHaveLength(1);
  }, 40_000);

  it('abort during a finalize push publishes no Done step', async () => {
    const { root, remote, slow, pushing, build } = await publishing();
    await fs.writeFile(slow, '');
    const { daemon, coordinator } = await build();
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await fs.stat(pushing).catch(() => null)) !== null, 10_000);

    const aborting = Date.now();
    const aborted = await resolve(daemon, projectId, { action: 'abort' });
    expect(aborted.statusCode).toBe(200);
    expect(aborted.json().data.run.state).toBe('aborted');
    expect(Date.now() - aborting).toBeLessThan(3_000);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(doneCommits(root)).toEqual([]);
    expect(doneCommits(remote)).toEqual([]);
    expect(await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8')).toContain(
      '>QA<',
    );
    expect(coordinator.getStatus().state).toBe('aborted');
  }, 40_000);

  it('refuses resolutions the halted run cannot apply', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => FAILED, []);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await coordinator.waitForCompletion();

    const mismatch = await resolve(daemon, projectId, { action: 'retry', taskId: 'B9' });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error.message).toContain('The halted task is A1, not B9');

    await fs.writeFile(path.join(root, 'foreign.txt'), 'not part of the task');
    const foreign = await resolve(daemon, projectId, { action: 'retry' });
    expect(foreign.statusCode).toBe(409);
    expect(foreign.json().error.message).toContain('foreign.txt');
    // Told what to do, and a commit alone would only be refused next as unpushed.
    expect(foreign.json().error.message).toContain(
      'Commit and push these files, or remove them from the working tree, then try again.',
    );
    await fs.rm(path.join(root, 'foreign.txt'));

    const [first, second] = await Promise.all([
      resolve(daemon, projectId, { action: 'retry' }),
      resolve(daemon, projectId, { action: 'retry' }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect([first, second].find((r) => r.statusCode === 409)!.json().error.message).toContain(
      'Another resolution is in progress',
    );
    await coordinator.waitForCompletion();

    expect(
      (await daemon.app.inject({ method: 'DELETE', url: `/api/queue?projectId=${projectId}` }))
        .statusCode,
    ).toBe(200);
    const unqueued = await resolve(daemon, projectId, { action: 'retry' });
    expect(unqueued.statusCode).toBe(409);
    expect(unqueued.json().error.message).toContain('Halted task A1 is no longer queued');
  }, 20_000);

  it('requires one clarification answer per question', async () => {
    const blocked = report(
      'A1',
      'Needs clarification',
      '<!-- CLARIFY\n  1. Which database?\n  2. Which port?\n-->',
    );
    const { root, dbPath } = await repository({ A1: blocked });
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => OK, []);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await coordinator.waitForCompletion();
    const short = await resolve(daemon, projectId, { action: 'clarify', answers: ['SQLite'] });
    expect(short.statusCode).toBe(400);
    expect(await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8')).toContain(
      '<!-- CLARIFY',
    );
  }, 20_000);

  it('does not launch a run when the daemon stops during a start preflight', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => OK, events);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    const starting = coordinator.start(projectId).catch((error: unknown) => error);
    await coordinator.shutdown();
    const refusal = (await starting) as { message: string; statusCode: number };
    expect(refusal.message).toBe('The daemon is stopping');
    expect(refusal.statusCode).toBe(503);
    expect(coordinator.getStatus().state).toBe('idle');
    expect(events).toEqual([]);
    await expect(coordinator.start(projectId)).rejects.toThrow('The daemon is stopping');
    void daemon;
  }, 20_000);

  it('refuses resolutions once the daemon is stopping, including one mid-preflight', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    let fail = true;
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async () => (fail ? FAILED : OK),
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await coordinator.waitForCompletion();
    fail = false;

    const retrying = coordinator.resolve({ action: 'retry' }).catch((error: unknown) => error);
    await coordinator.shutdown();
    const refusal = (await retrying) as { message: string; statusCode: number };
    expect(refusal.statusCode).toBe(503);
    expect(coordinator.getStatus().state).toBe('halted');
    expect(events).toEqual(['A1:refine']);

    const recorded = new DrainRunStore(daemon.db.getDatabase()).latest()!.resolutions.length;
    const after = (await coordinator
      .resolve({ action: 'retry' })
      .catch((error: unknown) => error)) as { statusCode: number };
    expect(after.statusCode).toBe(503);
    // Refused on entry: a stopping daemon records no further operator action.
    expect(new DrainRunStore(daemon.db.getDatabase()).latest()!.resolutions).toHaveLength(recorded);
  }, 20_000);

  it('a skip refused because the daemon is stopping changes nothing', async () => {
    const { root, dbPath } = await repository({
      A1: report('A1', 'Open'),
      A2: report('A2', 'Open'),
    });
    const events: string[] = [];
    let fail = true;
    const harness: Harness = async ({ phase, id, taskFile }) => {
      if (fail) return FAILED;
      await advance(phase, id, taskFile, root);
      return OK;
    };
    const first = await daemonFor(dbPath, root, harness, events);
    const projectId = await registerAndStage(first.daemon, root, ['A1', 'A2']);
    await startQueue(first.daemon, projectId);
    expect((await first.coordinator.waitForCompletion()).state).toBe('halted');

    const skipping = first.coordinator
      .resolve({ action: 'skip', taskId: 'A1' })
      .catch((error: unknown) => error);
    await first.coordinator.shutdown();
    expect(((await skipping) as { statusCode: number }).statusCode).toBe(503);
    expect(first.coordinator.getStatus().skippedTaskIds).toEqual([]);
    const persisted = new DrainRunStore(first.daemon.db.getDatabase()).latest()!;
    expect(persisted.skipped).toEqual([]);
    expect(persisted.resolutions.map((entry) => entry.action)).toEqual(['skip']);
    await first.daemon.stop();

    fail = false;
    const second = await daemonFor(dbPath, root, harness, events);
    expect(second.coordinator.getStatus().skippedTaskIds).toEqual([]);
    expect(
      (await resolve(second.daemon, projectId, { action: 'retry', taskId: 'A1' })).statusCode,
    ).toBe(200);
    expect((await second.coordinator.waitForCompletion()).state).toBe('completed');
    expect(events.filter((event) => event === 'A1:refine')).toHaveLength(2);
    expect(events).toContain('A1:finalize');
  }, 20_000);

  it('a clarify cut off by a stop while writing says the answers were written', async () => {
    const blocked = report('A1', 'Needs clarification', '<!-- CLARIFY\n  1. Which database?\n-->');
    const { root, dbPath } = await repository({ A1: blocked });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => OK, events);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    await coordinator.waitForCompletion();

    const writeFile = fs.writeFile.bind(fs);
    let stopping: Promise<void> | undefined;
    const spy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
      stopping = coordinator.shutdown();
      return writeFile(...(args as Parameters<typeof writeFile>));
    });
    try {
      const refusal = (await coordinator
        .resolve({ action: 'clarify', answers: ['SQLite'] })
        .catch((error: unknown) => error)) as { statusCode: number; message: string };
      await stopping;
      expect(refusal.statusCode).toBe(503);
      expect(refusal.message).toContain('the answers were written');
      expect(await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8')).toContain(
        'SQLite',
      );
      expect(coordinator.getStatus().state).toBe('halted');
      expect(events).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, 20_000);

  it('starts and completes a new run in the same daemon after an abort', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    let block = true;
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile, supervisor }) => {
        if (block) {
          const result = await supervisor.spawnProcess({
            command: 'sleep',
            args: ['30'],
            cwd: root,
          });
          return { ...OK, exitCode: result.exitCode ?? 1 };
        }
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    await waitFor(() => coordinator.processSupervisor.getActiveProcesses().length > 0);
    expect((await resolve(daemon, projectId, { action: 'abort' })).statusCode).toBe(200);

    block = false;
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    const final = await coordinator.waitForCompletion();
    expect(final.state).toBe('completed');
    expect(events).toEqual(['A1:refine', 'A1:refine', 'A1:implement', 'A1:review', 'A1:finalize']);
  }, 30_000);

  it('a stop kills a slow preflight fetch instead of waiting for it', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const remote = path.join(directory!, 'remote.git');
    git(remote.replace(/remote\.git$/, ''), ['init', '-q', '--bare', '-b', 'main', remote]);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-q', '-u', 'origin', 'main']);
    const slowUploadPack = path.join(directory!, 'slow-upload-pack');
    await fs.writeFile(slowUploadPack, '#!/bin/sh\nsleep 20\nexec git-upload-pack "$@"\n');
    await fs.chmod(slowUploadPack, 0o755);
    git(root, ['config', 'remote.origin.uploadpack', slowUploadPack]);
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => OK, []);
    const projectId = await registerAndStage(daemon, root, ['A1']);

    const starting = coordinator.start(projectId).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stopping = Date.now();
    await coordinator.shutdown();
    expect(Date.now() - stopping).toBeLessThan(3_000);
    expect(((await starting) as { statusCode: number }).statusCode).toBe(503);
    expect(coordinator.getStatus().state).toBe('idle');
  }, 30_000);

  it('a stop that kills a retry preflight fetch answers 503', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const remote = path.join(directory!, 'remote.git');
    git(directory!, ['init', '-q', '--bare', '-b', 'main', remote]);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-q', '-u', 'origin', 'main']);
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => FAILED, []);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await startQueue(daemon, projectId);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    const slowUploadPack = path.join(directory!, 'slow-upload-pack');
    await fs.writeFile(slowUploadPack, '#!/bin/sh\nsleep 20\nexec git-upload-pack "$@"\n');
    await fs.chmod(slowUploadPack, 0o755);
    git(root, ['config', 'remote.origin.uploadpack', slowUploadPack]);

    const retrying = coordinator.resolve({ action: 'retry' }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stopping = Date.now();
    await coordinator.shutdown();
    expect(Date.now() - stopping).toBeLessThan(3_000);
    const refusal = (await retrying) as { statusCode: number; message: string };
    expect(refusal.statusCode).toBe(503);
    expect(coordinator.getStatus().state).toBe('halted');
  }, 30_000);

  it('finalize takes no Git step once an interruption has begun', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => OK, []);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    await fs.writeFile(path.join(root, 'docs', 'tasks', 'A1.html'), report('A1', 'QA'));
    // A complete bundle, so without the checkpoints finalize would get as far as the commit.
    await advance('implement', 'A1', path.join(root, 'docs', 'tasks', 'A1.html'), root);
    await fs.writeFile(path.join(root, 'docs', 'tasks', 'A1.html'), report('A1', 'QA'));
    const head = git(root, ['rev-parse', 'HEAD']);
    const internals = coordinator as unknown as {
      beginInterruption(kind: string): void;
      finalize(taskFile: string, repositoryPath: string, href: string): Promise<unknown>;
      options: { finalize?: unknown };
      status: { projectId: string | null };
    };
    internals.options.finalize = undefined;
    internals.status.projectId = projectId;
    internals.beginInterruption('shutdown');
    await expect(
      internals.finalize(path.join(root, 'docs', 'tasks', 'A1.html'), root, 'A1.html'),
    ).rejects.toThrow('interrupted');
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(head);
  }, 20_000);

  it('restores a run the daemon crashed out of as halted, and resumes it on retry', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const events: string[] = [];
    const first = await daemonFor(dbPath, root, async () => FAILED, events);
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    await startQueue(first.daemon, projectId);
    const halted = await first.coordinator.waitForCompletion();
    await first.daemon.stop();
    // What a SIGKILL mid-refine leaves behind: the row still says running, and nobody halted it.
    const crashDb = createDatabaseManager({ dbPath });
    crashDb.initialize();
    const store = new DrainRunStore(crashDb.getDatabase());
    const row = store.latest()!;
    store.save({ ...row, state: 'running', phase: 'refine', halt: null, message: null });
    crashDb.close();

    const second = await daemonFor(
      dbPath,
      root,
      async ({ phase, id, taskFile }) => {
        await advance(phase, id, taskFile, root);
        return OK;
      },
      events,
    );
    const halt = (
      await second.daemon.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run/halt` })
    ).json().data;
    expect(halt.currentHalt.reason).toBe('DAEMON_STOPPED');
    expect(halt.currentHalt.taskId).toBe('A1');
    const execution = (
      await second.daemon.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })
    ).json().data;
    expect(execution.state).toBe('halted');
    expect(execution.haltReason).toBe('DAEMON_STOPPED');
    expect(execution.runId).toBe(halted.runId);
    expect((await resolve(second.daemon, projectId, { action: 'retry' })).statusCode).toBe(200);
    expect((await second.coordinator.waitForCompletion()).state).toBe('completed');
  }, 20_000);

  it('refuses to skip a halt that is not tied to a task', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const first = await daemonFor(dbPath, root, async () => FAILED, []);
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    await startQueue(first.daemon, projectId);
    await first.coordinator.waitForCompletion();
    await first.daemon.stop();
    const crashDb = createDatabaseManager({ dbPath });
    crashDb.initialize();
    const store = new DrainRunStore(crashDb.getDatabase());
    const row = store.latest()!;
    store.save({
      ...row,
      taskId: null,
      halt: { reason: 'GIT_PUSH_FAILED', message: 'push failed', timestamp: row.updatedAt },
    });
    crashDb.close();

    const second = await daemonFor(dbPath, root, async () => OK, []);
    const skipped = await resolve(second.daemon, projectId, { action: 'skip' });
    expect(skipped.statusCode).toBe(409);
    expect(skipped.json().error.message).toContain('not tied to a task');
    expect(second.coordinator.getStatus().skippedTaskIds).toEqual([]);
  }, 20_000);

  it('kills a harness that spawns after an interruption began', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const { coordinator } = await daemonFor(dbPath, root, async () => OK, []);
    (coordinator as unknown as { beginInterruption(kind: string): void }).beginInterruption(
      'abort',
    );
    const started = Date.now();
    const result = await coordinator.processSupervisor.spawnProcess({
      command: 'sleep',
      args: ['30'],
      cwd: root,
    });
    expect(result.signal).toBe('SIGKILL');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  /** The test's own home for the agents' folders: these runs spawn the CLIs, so skills are checked. */
  const agentsHome = () => path.join(directory!, 'agents-home');
  /** Installs every stored skill there for both agents, as the owner does with Align. */
  async function installSkills(db: ReturnType<typeof createDatabaseManager>) {
    const store = new SkillStore(db.getDatabase());
    await applyAlignment(
      store.listSkills().map((skill) => store.getSkill(skill.key)!),
      {
        homeDir: agentsHome(),
        agents: ['claude', 'codex'],
        backupRoot: path.join(directory!, 'skill-backups'),
      },
    );
  }

  it('runs default harness adapters under the coordinator supervisor', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Open') });
    const bin = path.join(directory!, 'bin');
    await fs.mkdir(bin);
    for (const name of ['claude', 'codex', 'opencode']) {
      // Answers the harness preflight's --help/--version like the real CLIs, then runs "the agent".
      await fs.writeFile(
        path.join(bin, name),
        '#!/bin/sh\ncase " $* " in *" --help "*) echo "  -m, --model <MODEL>"; echo "  -c, --config"; echo "  --effort <level>"; echo "  -p, --print"; echo "  --json-schema <schema>"; echo "  --output-format <format>"; echo "  --verbose"; echo "  --output-schema <FILE>"; echo "  --json"; exit 0;; *" --version "*) echo "fake 1.0"; exit 0;; esac\nexec sleep 30\n',
      );
      await fs.chmod(path.join(bin, name), 0o755);
    }
    // Restored by afterEach once the daemon is stopped, so no harness spawns under the real PATH.
    fakePathSaved ??= process.env.PATH;
    process.env.PATH = `${bin}:${fakePathSaved}`;
    {
      const db = createDatabaseManager({ dbPath });
      const multiplexer = new TerminalMultiplexer();
      const haltSupervisor = new HaltSupervisor({ multiplexer });
      const coordinator = new DrainCoordinator({
        db,
        multiplexer,
        haltSupervisor,
        skillAlignment: { homeDir: agentsHome() },
        // The stages' modes are not this test's subject (test/write-mode-check.test.ts).
        writeModeCheck: false,
      });
      const daemon = createDaemonServer({
        db,
        dbPath,
        port: 0,
        multiplexer,
        haltSupervisor,
        drainCoordinator: coordinator,
      });
      daemons.push(daemon);
      await daemon.start();
      await installSkills(db);
      const projectId = await registerAndStage(daemon, root, ['A1']);
      expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
      await waitFor(() => coordinator.processSupervisor.getActiveProcesses().length > 0);
      const [harness] = coordinator.processSupervisor.getActiveProcesses();
      expect(['claude', 'codex', 'opencode']).toContain(harness.command);

      const aborted = await resolve(daemon, projectId, { action: 'abort' });
      expect(aborted.statusCode).toBe(200);
      expect(isProcessAlive(harness.pid!)).toBe(false);
    }
  }, 20_000);

  /** A CLI that answers --help and --version like the real ones, then runs "the agent". */
  async function fakeCli(bin: string, name: string, help: string) {
    await fs.writeFile(
      path.join(bin, name),
      `#!/bin/sh\ncase " $* " in *" --help "*) printf '${help}\\n'; exit 0;; *" --version "*) echo "${name} 9.9.9"; exit 0;; esac\nexec sleep 30\n`,
    );
    await fs.chmod(path.join(bin, name), 0o755);
  }

  async function preflightRefusal(
    bins: Record<string, string>,
    tasks: Record<string, string> = { A1: report('A1', 'Open') },
    pipelineOf: Record<string, string> = {},
  ) {
    const { root, dbPath } = await repository(tasks);
    const bin = path.join(directory!, 'bin');
    await fs.mkdir(bin);
    for (const [name, help] of Object.entries(bins)) await fakeCli(bin, name, help);
    // Only the fake CLIs and the system tools: an installed claude or codex must not leak in.
    // Restored by afterEach once the daemon is stopped, so no harness spawns under the real PATH.
    fakePathSaved ??= process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    {
      const db = createDatabaseManager({ dbPath });
      const multiplexer = new TerminalMultiplexer();
      const haltSupervisor = new HaltSupervisor({ multiplexer });
      const coordinator = new DrainCoordinator({
        db,
        multiplexer,
        haltSupervisor,
        skillAlignment: { homeDir: agentsHome() },
        // The stages' modes are not this test's subject (test/write-mode-check.test.ts).
        writeModeCheck: false,
      });
      const daemon = createDaemonServer({
        db,
        dbPath,
        port: 0,
        multiplexer,
        haltSupervisor,
        drainCoordinator: coordinator,
      });
      daemons.push(daemon);
      await daemon.start();
      await installSkills(db);
      const projectId = await registerAndStage(daemon, root, Object.keys(tasks));
      const queue = new QueueStore(db.getDatabase());
      for (const [id, name] of Object.entries(pipelineOf)) {
        const item = queue.list(projectId).find((entry) => entry.id === id)!;
        queue.assignPipeline(
          projectId,
          item.queueId,
          new PipelineStore(db.getDatabase()).getPipelineByName(name)!.id,
        );
      }
      const started = await startQueue(daemon, projectId);
      return { started, coordinator, daemon, projectId, bin };
    }
  }

  const FULL_HELP =
    '  -m, --model <MODEL>\\n  -c, --config\\n  --effort <level>\\n  -p, --print\\n  --json-schema <schema>\\n  --output-format <format>\\n  --verbose\\n  --output-schema <FILE>\\n  --json';

  it('refuses a start whose pipeline needs a CLI that is not installed', async () => {
    const { started, coordinator } = await preflightRefusal({
      claude: FULL_HELP,
      opencode: FULL_HELP,
    });
    expect(started.statusCode).toBe(409);
    expect(started.json().error.message).toContain(
      '"codex" is not installed or not on PATH (harness codex)',
    );
    expect(coordinator.processSupervisor.getActiveProcesses()).toHaveLength(0);
    expect(coordinator.getStatus().state).toBe('idle');
  }, 20_000);

  it('accepts the next start once the missing CLI is installed, without a restart', async () => {
    const { started, coordinator, daemon, projectId, bin } = await preflightRefusal({
      claude: FULL_HELP,
    });
    expect(started.statusCode).toBe(409);
    expect(started.json().error.message).toContain('"codex" is not installed');

    await fakeCli(bin, 'codex', FULL_HELP);
    const again = await startQueue(daemon, projectId);
    expect(again.statusCode).toBe(202);
    await waitFor(() => coordinator.processSupervisor.getActiveProcesses().length > 0);
    await coordinator.resolve({ action: 'abort' });
  }, 20_000);

  it('does not refuse a start for the pipeline of an item that is already finished', async () => {
    const { started, coordinator } = await preflightRefusal(
      { claude: FULL_HELP, codex: FULL_HELP },
      { A1: report('A1', 'Done'), A2: report('A2', 'Open') },
      { A1: 'Economy Local' },
    );
    expect(started.statusCode).toBe(202);
    await waitFor(() => coordinator.processSupervisor.getActiveProcesses().length > 0);
    expect(coordinator.processSupervisor.getActiveProcesses()[0].command).toBe('claude');
    await coordinator.resolve({ action: 'abort' });
  }, 20_000);

  it('refuses a start whose adapter would pass a flag the installed CLI does not list', async () => {
    const { started } = await preflightRefusal({
      claude: FULL_HELP,
      codex: '  -m, --model <MODEL>\\n  --output-schema <FILE>\\n  --json\\n  --full-auto',
      opencode: FULL_HELP,
    });
    expect(started.statusCode).toBe(409);
    expect(started.json().error.message).toMatch(
      /implement: codex codex 9\.9\.9 does not accept -c \(harness codex\)/,
    );
    expect(started.json().error.message).not.toContain('claude');
  }, 20_000);

  it('refuses a start, naming the flag, when Claude does not list its event-stream flags', async () => {
    const { started } = await preflightRefusal({
      claude:
        '  -m, --model <MODEL>\\n  --effort <level>\\n  -p, --print\\n  --json-schema <schema>\\n  --verbose',
      codex: FULL_HELP,
      opencode: FULL_HELP,
    });
    expect(started.statusCode).toBe(409);
    expect(started.json().error.message).toMatch(
      /refine: claude claude 9\.9\.9 does not accept --output-format \(harness claude\)/,
    );
    expect(started.json().error.message).not.toContain('--verbose');
    expect(started.json().error.message).not.toContain('codex');
  }, 20_000);

  it('refuses a start, naming the flag, when Codex does not list --json', async () => {
    const { started } = await preflightRefusal({
      claude: FULL_HELP,
      codex: '  -m, --model <MODEL>\\n  -c, --config\\n  --output-schema <FILE>',
      opencode: FULL_HELP,
    });
    expect(started.statusCode).toBe(409);
    expect(started.json().error.message).toMatch(
      /implement: codex codex 9\.9\.9 does not accept --json \(harness codex\)/,
    );
    expect(started.json().error.message).not.toContain('claude');
  }, 20_000);

  it('refuses a start, naming the flag, when Claude does not list --json-schema', async () => {
    const { started } = await preflightRefusal({
      claude: FULL_HELP.replace('--json-schema <schema>', '--other <schema>'),
      codex: FULL_HELP,
      opencode: FULL_HELP,
    });
    expect(started.statusCode).toBe(409);
    expect(started.json().error.message).toMatch(
      /refine: claude claude 9\.9\.9 does not accept --json-schema \(harness claude\)/,
    );
    expect(started.json().error.message).not.toContain('codex');
  }, 20_000);

  it('refuses a start, naming the flag, when Codex does not list --output-schema', async () => {
    const { started } = await preflightRefusal({
      claude: FULL_HELP,
      codex: FULL_HELP.replace('--output-schema <FILE>', '--other <FILE>'),
      opencode: FULL_HELP,
    });
    expect(started.statusCode).toBe(409);
    expect(started.json().error.message).toMatch(
      /implement: codex codex 9\.9\.9 does not accept --output-schema \(harness codex\)/,
    );
    expect(started.json().error.message).not.toContain('claude');
  }, 20_000);

  it('cancels an orphaned process group after its leader has exited', async () => {
    const child = spawn('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
    await new Promise((resolve) => child.on('close', resolve));
    const grandchild = Number(output.trim());
    expect(isProcessAlive(child.pid!)).toBe(false);
    expect(isProcessAlive(grandchild)).toBe(true);

    const result = await cancelProcess(child.pid!, { signal: 'SIGTERM', gracePeriodMs: 1_000 });
    expect(result.success).toBe(true);
    await waitFor(() => !isProcessAlive(grandchild), 2_000);
  }, 10_000);
});

describe('stopOnTerminationSignals', () => {
  const fakeProcess = () => {
    const target = new EventEmitter() as EventEmitter & { exit: ReturnType<typeof vi.fn> };
    target.exit = vi.fn();
    return target;
  };

  it('stops the daemon before exiting on SIGTERM', async () => {
    const target = fakeProcess();
    const order: string[] = [];
    const daemon = {
      stop: vi.fn(async () => {
        order.push('stop');
      }),
    };
    target.exit.mockImplementation(() => order.push('exit'));
    stopOnTerminationSignals(daemon, target as unknown as NodeJS.Process, 1_000);
    target.emit('SIGTERM');
    await waitFor(() => target.exit.mock.calls.length > 0);
    expect(order).toEqual(['stop', 'exit']);
    expect(target.exit).toHaveBeenCalledWith(143);
  });

  it('exits at once on a second signal during a slow stop', async () => {
    const target = fakeProcess();
    const daemon = { stop: vi.fn(() => new Promise<void>(() => undefined)) };
    stopOnTerminationSignals(daemon, target as unknown as NodeJS.Process, 60_000);
    target.emit('SIGINT');
    expect(target.exit).not.toHaveBeenCalled();
    target.emit('SIGINT');
    expect(target.exit).toHaveBeenCalledWith(130);
    expect(daemon.stop).toHaveBeenCalledTimes(1);
  });

  it('exits after the timeout when the stop hangs', async () => {
    const target = fakeProcess();
    const daemon = { stop: vi.fn(() => new Promise<void>(() => undefined)) };
    stopOnTerminationSignals(daemon, target as unknown as NodeJS.Process, 50);
    target.emit('SIGINT');
    await waitFor(() => target.exit.mock.calls.length > 0, 1_000);
    expect(target.exit).toHaveBeenCalledWith(130);
    expect(daemon.stop).toHaveBeenCalledTimes(1);
  });
});
