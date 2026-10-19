import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DrainRunStore } from '../src/db/drainRuns.js';
import { SettingsStore } from '../src/db/settings.js';
import {
  DrainCoordinator,
  type DrainCoordinatorOptions,
} from '../src/orchestrator/drainCoordinator.js';
import { RunManager } from '../src/orchestrator/runManager.js';
import { createDaemonServer } from '../src/server/index.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}</body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';
const NEXT: Record<string, string> = { refine: 'Ready', implement: 'In Review', review: 'QA' };

describe('one queue run per repository (M10.3·3)', () => {
  let directory: string | undefined;
  const daemons: Array<ReturnType<typeof createDaemonServer>> = [];
  /** Phases held until the test releases them, by task ID. */
  const holds = new Map<string, { entered: Promise<void>; release: () => void }>();

  afterEach(async () => {
    for (const hold of holds.values()) hold.release();
    holds.clear();
    for (const daemon of daemons.splice(0)) await daemon.stop();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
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

  async function repository(name: string, id: string) {
    const root = path.join(directory!, name);
    const tasks = path.join(root, 'docs', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(path.join(tasks, 'index.html'), '<html>Catalog</html>');
    await fs.writeFile(path.join(tasks, `${id}.html`), report(id, 'Open'));
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    return root;
  }

  /** Holds the refine of a task until `release`; `entered` resolves once it has begun. */
  function hold(id: string) {
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    holds.set(id, { entered: enteredPromise, release });
    return { entered, released };
  }

  /**
   * A daemon whose coordinators, one per project, run on test harnesses. Tasks named in `fail`
   * fail their first phase; tasks with a hold wait in refine.
   */
  async function daemonFor(dbPath: string, fail: string[] = []) {
    const gates = new Map<string, { entered: () => void; released: Promise<void> }>();
    const coordinatorOptions: Partial<DrainCoordinatorOptions> = {
      // Skills are not this test's subject: the start's skill check stays off.
      skillAlignment: null,
      // Nor is Claude sign-in: the start never asks the real CLI for its auth status.
      claudeConnections: null,
      adapterFactory: (phase): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        async execute(prompt) {
          const taskFile = prompt.slice(prompt.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
          if (fail.includes(id)) {
            return { exitCode: 1, stdout: '', stderr: 'harness failed', durationMs: 1 };
          }
          const gate = gates.get(id);
          if (phase === 'refine' && gate) {
            gate.entered();
            await gate.released;
          }
          const next = NEXT[phase] ?? 'QA';
          await fs.writeFile(taskFile, report(id, next, next === 'QA' ? PASSING_REVIEW : ''));
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        },
      }),
      async finalize(taskFile, cwd) {
        const id = path.basename(taskFile, '.html');
        await fs.writeFile(taskFile, report(id, 'Done'));
        git(cwd, ['add', '.']);
        git(cwd, ['commit', '-q', '-m', `finalize ${id}`]);
      },
    };
    const daemon = createDaemonServer({
      dbPath,
      port: 0,
      skillAlignment: {
        homeDir: path.join(directory!, 'agents-home'),
        backupDir: path.join(directory!, 'skill-backups'),
      },
      coordinatorOptions,
    });
    daemons.push(daemon);
    await daemon.start();
    const api = daemon.app;
    const inject = api.inject.bind(api);
    const register = async (root: string) =>
      (await inject({ method: 'POST', url: '/api/projects', payload: { path: root } })).json().data
        .id as string;
    const stage = async (projectId: string, id: string) => {
      const response = await inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: [{ id, href: `${id}.html`, milestoneId: 'm1', milestoneTitle: 'M1' }],
        },
      });
      expect(response.statusCode, response.body).toBe(201);
    };
    const start = (projectId: string) =>
      inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
    /** Holds this task's refine on this daemon. */
    const held = (id: string) => {
      const gate = hold(id);
      gates.set(id, gate);
      return holds.get(id)!;
    };
    const statusOf = (projectId: string) => api.runManager!.coordinatorFor(projectId).getStatus();
    return { daemon, api, inject, register, stage, start, held, statusOf, coordinatorOptions };
  }

  async function world() {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-runs-')));
    const rootA = await repository('repo-a', 'A1');
    const rootB = await repository('repo-b', 'B1');
    return { rootA, rootB, dbPath: path.join(directory, 'baymax.db') };
  }

  it('keeps the M10.2 rule at the default limit of 1: a second project waits, naming the first', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    const gate = d.held('A1');
    expect((await d.start(a)).statusCode).toBe(202);
    await gate.entered;

    const refused = await d.start(b);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe(
      `A queue run is already active for project "repo-a" (${a})`,
    );
    // The first project's run is still under way.
    expect(
      (await d.inject({ method: 'GET', url: `/api/projects/${a}/run` })).json().data,
    ).toMatchObject({ state: 'running', projectId: a });
    gate.release();
    await d.api.runManager!.coordinatorFor(a).waitForCompletion();
    expect(d.statusOf(a).state).toBe('completed');
  }, 30_000);

  it('runs two projects at the same time when the limit is 2, each in its own repository', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath);
    new SettingsStore(d.api.db!.getDatabase()).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    const gateA = d.held('A1');
    const gateB = d.held('B1');

    expect((await d.start(a)).statusCode).toBe(202);
    expect((await d.start(b)).statusCode).toBe(202);
    // Both are inside their refine at once.
    await Promise.all([gateA.entered, gateB.entered]);
    expect(d.statusOf(a)).toMatchObject({ state: 'running', projectId: a, taskId: 'A1' });
    expect(d.statusOf(b)).toMatchObject({ state: 'running', projectId: b, taskId: 'B1' });
    expect(d.api.runManager!.coordinatorFor(a)).not.toBe(d.api.runManager!.coordinatorFor(b));
    // The routes that name no project show the run whose record changed last.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const coordinatorA = d.api.runManager!.coordinatorFor(a);
    const coordinatorB = d.api.runManager!.coordinatorFor(b);
    await tick();
    coordinatorB.pause();
    await tick();
    coordinatorB.resume();
    expect(d.api.drainCoordinator).toBe(coordinatorB);
    await tick();
    coordinatorA.pause();
    expect(d.api.drainCoordinator).toBe(coordinatorA);
    await tick();
    coordinatorA.resume();

    // A third start over the limit names both.
    const rootC = await repository('repo-c', 'C1');
    const c = await d.register(rootC);
    await d.stage(c, 'C1');
    const third = await d.start(c);
    expect(third.statusCode).toBe(409);
    expect(third.json().error.message).toBe(
      `The limit of 2 running projects is reached: "repo-a" (${a}), "repo-b" (${b})`,
    );

    gateA.release();
    gateB.release();
    await Promise.all([
      d.api.runManager!.coordinatorFor(a).waitForCompletion(),
      d.api.runManager!.coordinatorFor(b).waitForCompletion(),
    ]);
    expect(d.statusOf(a)).toMatchObject({ state: 'completed', completedTasks: 1 });
    expect(d.statusOf(b)).toMatchObject({ state: 'completed', completedTasks: 1 });
    for (const [root, id] of [
      [rootA, 'A1'],
      [rootB, 'B1'],
    ] as const) {
      expect(await fs.readFile(path.join(root, 'docs', 'tasks', `${id}.html`), 'utf8')).toContain(
        '>Done<',
      );
    }
  }, 30_000);

  it('refuses a start on a repository another run holds, running or halted, and counts a halted run', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath, ['A1']);
    const db = d.api.db!.getDatabase();
    new SettingsStore(db).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    // A second project on the same repository. The API stores real paths, so two projects on one
    // repository only come from a path written as it was given; the lock is checked first.
    const aliasId = 'alias';
    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
      aliasId,
      'alias',
      `${rootA}/.`,
    );
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');

    // A halts on its first phase and keeps its repository.
    expect((await d.start(a)).statusCode).toBe(202);
    await d.api.runManager!.coordinatorFor(a).waitForCompletion();
    expect(d.statusOf(a).state).toBe('halted');
    const locked = await d.start(aliasId);
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.message).toBe(
      `Repository ${rootA} is held by the queue run of project "repo-a" (${a})`,
    );

    // At a limit of 1, the halted run also holds the only slot.
    new SettingsStore(db).setMaxRunningProjects(1);
    const full = await d.start(b);
    expect(full.statusCode).toBe(409);
    expect(full.json().error.message).toBe(
      `A queue run is already active for project "repo-a" (${a})`,
    );
  }, 30_000);

  it("says, before a start, whether it would be refused, in the refused start's words (M10.3·6)", async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath, ['A1']);
    const db = d.api.db!.getDatabase();
    new SettingsStore(db).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    const aliasId = 'alias';
    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
      aliasId,
      'alias',
      `${rootA}/.`,
    );
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    const availability = async (projectId: string) => {
      const response = await d.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/run/availability`,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data as { canStart: boolean; reason: string | null };
    };

    // Nothing under way: any project may start, and asking makes no coordinator.
    const before = d.api.runManager!.coordinators.length;
    expect(await availability(b)).toEqual({ canStart: true, reason: null });
    expect(d.api.runManager!.coordinators.length).toBe(before);

    // A halts on its first phase and keeps its repository and a slot.
    expect((await d.start(a)).statusCode).toBe(202);
    await d.api.runManager!.runOf(a)!.waitForCompletion();
    expect(await availability(a)).toEqual({ canStart: false, reason: null });
    // Below the limit, another repository may start.
    expect(await availability(b)).toEqual({ canStart: true, reason: null });
    // The held repository: the same sentence a refused start gives.
    const locked = await availability(aliasId);
    expect(locked.canStart).toBe(false);
    expect(locked.reason).toBe((await d.start(aliasId)).json().error.message);
    expect(locked.reason).toBe(
      `Repository ${rootA} is held by the queue run of project "repo-a" (${a})`,
    );

    // At the limit: the same sentence again.
    new SettingsStore(db).setMaxRunningProjects(1);
    const full = await availability(b);
    expect(full.canStart).toBe(false);
    expect(full.reason).toBe((await d.start(b)).json().error.message);
    expect(full.reason).toBe(`A queue run is already active for project "repo-a" (${a})`);

    const unknown = await d.inject({
      method: 'GET',
      url: '/api/projects/missing/run/availability',
    });
    expect(unknown.statusCode).toBe(404);
  }, 30_000);

  it('restores every unfinished run after a restart', async () => {
    const { rootA, rootB, dbPath } = await world();
    const first = await daemonFor(dbPath);
    new SettingsStore(first.api.db!.getDatabase()).setMaxRunningProjects(2);
    const a = await first.register(rootA);
    const b = await first.register(rootB);
    await first.stage(a, 'A1');
    await first.stage(b, 'B1');
    const gateA = first.held('A1');
    const gateB = first.held('B1');
    await first.start(a);
    await first.start(b);
    await Promise.all([gateA.entered, gateB.entered]);
    const runA = first.statusOf(a).runId;
    const runB = first.statusOf(b).runId;
    const stopping = first.daemon.stop();
    gateA.release();
    gateB.release();
    await stopping;
    daemons.splice(daemons.indexOf(first.daemon), 1);

    const second = await daemonFor(dbPath);
    expect(second.statusOf(a)).toMatchObject({ state: 'halted', runId: runA, projectId: a });
    expect(second.statusOf(b)).toMatchObject({ state: 'halted', runId: runB, projectId: b });
    expect(second.api.runManager!.coordinatorFor(a).haltSupervisor.currentHalt).toMatchObject({
      reason: 'DAEMON_STOPPED',
      projectId: a,
    });
    expect(second.api.runManager!.coordinatorFor(b).haltSupervisor.currentHalt).toMatchObject({
      reason: 'DAEMON_STOPPED',
      projectId: b,
    });
  }, 30_000);

  it('refuses Align while an agent of any run is at work, not only of the run shown', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath, ['A1']);
    new SettingsStore(d.api.db!.getDatabase()).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    const gateB = d.held('B1');
    await d.start(b);
    await gateB.entered;
    // A starts after B and halts at once: it is the run the project-free routes now show.
    await d.start(a);
    await d.api.runManager!.coordinatorFor(a).waitForCompletion();
    expect(d.api.drainCoordinator).toBe(d.api.runManager!.coordinatorFor(a));
    expect(d.api.drainCoordinator!.isHarnessRunning()).toBe(false);

    const align = await d.inject({
      method: 'POST',
      url: '/api/skill-alignment/apply',
      payload: { agents: ['claude'], keys: ['refine-report'] },
    });
    expect(align.statusCode).toBe(409);
    gateB.release();
  }, 30_000);

  it('refuses a start on a repository whose run is paused', async () => {
    const { rootA, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const db = d.api.db!.getDatabase();
    new SettingsStore(db).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(
      'alias',
      'alias',
      `${rootA}/.`,
    );
    await d.stage(a, 'A1');
    const gate = d.held('A1');
    await d.start(a);
    await gate.entered;
    await d.inject({ method: 'POST', url: `/api/projects/${a}/run/pause` });
    expect(d.statusOf(a).state).toBe('paused');

    const locked = await d.start('alias');
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.message).toBe(
      `Repository ${rootA} is held by the queue run of project "repo-a" (${a})`,
    );
    await d.inject({ method: 'POST', url: `/api/projects/${a}/run/resume` });
    gate.release();
  }, 30_000);

  it('refuses a start once the daemon is stopping', async () => {
    const { rootA, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const a = await d.register(rootA);
    await d.stage(a, 'A1');
    const stopping = d.daemon.stop();
    const refused = await d.api.runManager!.start(a).then(
      () => null,
      (error: unknown) => error as { message: string; statusCode: number },
    );
    await stopping;
    daemons.splice(daemons.indexOf(d.daemon), 1);
    expect(refused).toMatchObject({ message: 'The daemon is stopping', statusCode: 503 });
    expect(d.api.runManager!.coordinatorFor(a).getStatus().state).toBe('idle');
  }, 30_000);

  it("pushes a project's recorded finalize commit from a coordinator made after start-up", async () => {
    const { rootA, rootB, dbPath } = await world();
    const remote = path.join(directory!, 'origin-a.git');
    git(directory!, ['init', '-q', '--bare', '-b', 'main', remote]);
    git(rootA, ['remote', 'add', 'origin', remote]);
    git(rootA, ['push', '-q', '-u', 'origin', 'main']);
    // A finalize commit an earlier daemon made and recorded, but did not push.
    await fs.writeFile(path.join(rootA, 'finalized.txt'), 'task change\n');
    git(rootA, ['add', '.']);
    git(rootA, ['commit', '-q', '-m', 'task: finalize earlier task']);
    const pending = git(rootA, ['rev-parse', 'HEAD']).toString().trim();

    const first = await daemonFor(dbPath);
    const db = first.api.db!.getDatabase();
    new SettingsStore(db).setMaxRunningProjects(2);
    const a = await first.register(rootA);
    const b = await first.register(rootB);
    await first.stage(a, 'A1');
    const runs = new DrainRunStore(db);
    runs.saveFinalizeProgress(rootA, {
      taskFilePath: path.join(rootA, 'docs', 'tasks', 'earlier.html'),
      taskCommitSha: pending,
      taskPushed: false,
    });
    // B's halted run comes back first and takes the coordinator made at start-up.
    runs.save({
      id: 'b-run',
      projectId: b,
      repositoryPath: rootB,
      state: 'halted',
      taskId: 'B1',
      phase: 'refine',
      completedTasks: 0,
      message: 'halted',
      halt: { reason: 'STATUS_UNCHANGED', message: 'halted', taskId: 'B1' },
      skipped: [],
      resolutions: [],
    });
    await first.daemon.stop();
    daemons.splice(daemons.indexOf(first.daemon), 1);

    const second = await daemonFor(dbPath);
    expect(second.statusOf(b).state).toBe('halted');
    const started = await second.start(a);
    expect(started.statusCode, started.body).toBe(202);
    await second.api.runManager!.coordinatorFor(a).waitForCompletion();
    expect(second.statusOf(a)).toMatchObject({ state: 'completed', completedTasks: 1 });
    // The recorded commit reached origin before the run's own work.
    expect(git(remote, ['merge-base', '--is-ancestor', pending, 'main']).toString()).toBe('');
  }, 30_000);

  it('refuses a start over the limit when another run began while its checks waited on Git', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    const gate = d.held('A1');
    // B's look-up of its git root waits until A's run has begun.
    let rootLookedUp!: () => void;
    const lookingUp = new Promise<void>((resolve) => (rootLookedUp = resolve));
    let releaseRoot!: () => void;
    const rootReleased = new Promise<void>((resolve) => (releaseRoot = resolve));
    const manager = new RunManager({
      db: d.api.db!,
      createCoordinator: () =>
        new DrainCoordinator({
          db: d.api.db!,
          multiplexer: d.api.multiplexer,
          ...d.coordinatorOptions,
        }),
      repositoryRoot: async (directory) => {
        if (directory === rootB) {
          rootLookedUp();
          await rootReleased;
        }
        return fs.realpath(directory);
      },
    });

    // A passes the manager's checks and is inside its own start (its Git preflight) when B begins:
    // B's checks then wait on Git while A's run begins.
    const startingA = manager.start(a);
    const coordinatorA = manager.coordinatorFor(a);
    while (!(coordinatorA.isRunning && coordinatorA.getStatus().state === 'idle')) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const startingB = manager.start(b).then(
      () => null,
      (error: unknown) => error as { message: string; statusCode: number },
    );
    await lookingUp;
    await startingA;
    await gate.entered;
    expect(manager.coordinatorFor(a).getStatus()).toMatchObject({ state: 'running' });
    releaseRoot();

    expect(await startingB).toMatchObject({
      statusCode: 409,
      message: `A queue run is already active for project "repo-a" (${a})`,
    });
    expect(manager.coordinatorFor(b).getStatus().state).toBe('idle');
    gate.release();
    await manager.coordinatorFor(a).waitForCompletion();
    await manager.shutdown();
  }, 30_000);

  it('refuses a start whose checks were still waiting on Git when the daemon began to stop', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath);
    new SettingsStore(d.api.db!.getDatabase()).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(b, 'B1');
    let rootLookedUp!: () => void;
    const lookingUp = new Promise<void>((resolve) => (rootLookedUp = resolve));
    let releaseRoot!: () => void;
    const rootReleased = new Promise<void>((resolve) => (releaseRoot = resolve));
    const manager = new RunManager({
      db: d.api.db!,
      createCoordinator: () =>
        new DrainCoordinator({
          db: d.api.db!,
          multiplexer: d.api.multiplexer,
          ...d.coordinatorOptions,
        }),
      repositoryRoot: async (directory) => {
        if (directory === rootB) {
          rootLookedUp();
          await rootReleased;
        }
        return fs.realpath(directory);
      },
    });
    // A holds the coordinator made with the manager, so B gets a brand-new one.
    const coordinatorA = manager.coordinatorFor(a);

    const startingB = manager.start(b).then(
      () => null,
      (error: unknown) => error as { message: string; statusCode: number },
    );
    await lookingUp;
    const coordinatorB = manager.coordinatorFor(b);
    expect(coordinatorB).not.toBe(coordinatorA);
    const stopping = manager.shutdown();
    releaseRoot();

    expect(await startingB).toMatchObject({ statusCode: 503, message: 'The daemon is stopping' });
    await stopping;
    expect(coordinatorB.getStatus().state).toBe('idle');
    // Its coordinator was stopped with the others: it refuses a start of its own too.
    await expect(coordinatorB.start(b)).rejects.toMatchObject({ statusCode: 503 });
  }, 30_000);

  /**
   * A run manager on the daemon's database whose coordinators wait, for the named projects, at
   * the top of their own start (before its Git preflight) until the test opens them.
   */
  function heldManager(
    d: Awaited<ReturnType<typeof daemonFor>>,
    heldStarts: Map<string, Promise<void>>,
    repositoryRoot?: (directory: string) => Promise<string | null>,
  ) {
    const entered = new Map<string, () => void>();
    const enteredStarts = new Map<string, Promise<void>>();
    for (const projectId of heldStarts.keys()) {
      enteredStarts.set(projectId, new Promise<void>((resolve) => entered.set(projectId, resolve)));
    }
    class HeldCoordinator extends DrainCoordinator {
      override async start(projectId: string) {
        const held = heldStarts.get(projectId);
        if (held) {
          entered.get(projectId)!();
          await held;
        }
        return super.start(projectId);
      }
    }
    const manager = new RunManager({
      db: d.api.db!,
      createCoordinator: () =>
        new HeldCoordinator({
          db: d.api.db!,
          multiplexer: d.api.multiplexer,
          ...d.coordinatorOptions,
        }),
      ...(repositoryRoot ? { repositoryRoot } : {}),
    });
    return { manager, enteredStarts };
  }

  const outcome = (start: Promise<unknown>) =>
    start.then(
      () => null,
      (error: unknown) => error as { message: string; statusCode: number },
    );

  it("refuses a second project's start while the first is still inside its coordinator's start", async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    let openA!: () => void;
    const { manager, enteredStarts } = heldManager(
      d,
      new Map([[a, new Promise<void>((resolve) => (openA = resolve))]]),
    );

    // A has passed the manager's checks and waits where its Git preflight would run.
    const startingA = manager.start(a);
    await enteredStarts.get(a);
    expect(manager.coordinatorFor(a).getStatus().state).toBe('idle');

    expect(await outcome(manager.start(b))).toMatchObject({
      statusCode: 409,
      message: `A queue run is already active for project "repo-a" (${a})`,
    });
    expect(manager.coordinatorFor(b).getStatus().state).toBe('idle');

    openA();
    await startingA;
    await manager.coordinatorFor(a).waitForCompletion();
    expect(manager.coordinatorFor(a).getStatus().state).toBe('completed');
    await manager.shutdown();
  }, 30_000);

  it('lets the earlier of two close starts run and refuses the later, naming the earlier', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    // Both look-ups wait. A arrives first; its checks then finish while B is still in flight, and
    // B's finish after A has taken the only slot.
    const gates = new Map<
      string,
      { looking: Promise<void>; seen: () => void; release: () => void; released: Promise<void> }
    >();
    for (const root of [rootA, rootB]) {
      let seen!: () => void;
      let release!: () => void;
      const looking = new Promise<void>((resolve) => (seen = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      gates.set(root, { looking, seen, release, released });
    }
    const { manager } = heldManager(d, new Map(), async (directory) => {
      const gate = gates.get(directory);
      if (gate) {
        gate.seen();
        await gate.released;
      }
      return fs.realpath(directory);
    });

    const startingA = outcome(manager.start(a));
    await gates.get(rootA)!.looking;
    const startingB = outcome(manager.start(b));
    await gates.get(rootB)!.looking;
    gates.get(rootA)!.release();
    expect(await startingA).toBeNull();
    gates.get(rootB)!.release();
    expect(await startingB).toMatchObject({
      statusCode: 409,
      message: `A queue run is already active for project "repo-a" (${a})`,
    });
    await manager.coordinatorFor(a).waitForCompletion();
    expect(manager.coordinatorFor(a).getStatus().state).toBe('completed');
    expect(manager.coordinatorFor(b).getStatus().state).toBe('idle');
    await manager.shutdown();
  }, 30_000);

  it('refuses a start for a third project once the daemon has begun to stop around a running one', async () => {
    const { rootA, rootB, dbPath } = await world();
    const d = await daemonFor(dbPath);
    new SettingsStore(d.api.db!.getDatabase()).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    const gate = d.held('A1');
    await d.start(a);
    await gate.entered;

    const stopping = d.daemon.stop();
    const refused = await outcome(d.api.runManager!.start(b));
    gate.release();
    await stopping;
    daemons.splice(daemons.indexOf(d.daemon), 1);
    expect(refused).toMatchObject({ statusCode: 503, message: 'The daemon is stopping' });
  }, 30_000);
});
