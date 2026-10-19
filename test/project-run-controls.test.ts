import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../src/db/settings.js';
import type { DrainCoordinatorOptions } from '../src/orchestrator/drainCoordinator.js';
import { createDaemonServer } from '../src/server/index.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}</body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';
const NEXT: Record<string, string> = { refine: 'Ready', implement: 'In Review', review: 'QA' };

describe('run controls addressed by project (M10.3·4)', () => {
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
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-run-controls-')));
    const rootA = await repository('repo-a', 'A1');
    const rootB = await repository('repo-b', 'B1');
    return { rootA, rootB, dbPath: path.join(directory, 'baymax.db') };
  }

  /** Waits until a project's run reaches a state. */
  async function until(read: () => string, state: string) {
    for (let attempt = 0; attempt < 400 && read() !== state; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(read()).toBe(state);
  }

  it('acts only on the run of the project each control names, with two runs under way', async () => {
    const { rootA, rootB, dbPath } = await world();
    // B's task fails its first phase, so B halts while A is still inside its refine.
    const d = await daemonFor(dbPath, ['B1']);
    new SettingsStore(d.api.db!.getDatabase()).setMaxRunningProjects(2);
    const a = await d.register(rootA);
    const b = await d.register(rootB);
    await d.stage(a, 'A1');
    await d.stage(b, 'B1');
    const gateA = d.held('A1');
    expect((await d.start(a)).statusCode).toBe(202);
    expect((await d.start(b)).statusCode).toBe(202);
    await gateA.entered;
    await until(() => d.statusOf(b).state, 'halted');
    const get = async (url: string) => {
      const response = await d.inject({ method: 'GET', url });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data;
    };
    const post = (url: string, payload?: object) =>
      d.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });

    // Status and halt: each project's own.
    expect(await get(`/api/projects/${a}/run`)).toMatchObject({ state: 'running', projectId: a });
    expect(await get(`/api/projects/${b}/run`)).toMatchObject({ state: 'halted', projectId: b });
    expect(await get(`/api/projects/${a}/run/halt`)).toMatchObject({
      isHalted: false,
      currentHalt: null,
      haltCount: 0,
    });
    expect(await get(`/api/projects/${b}/run/halt`)).toMatchObject({
      isHalted: true,
      projectId: b,
      currentHalt: { taskId: 'B1', projectId: b },
      haltCount: 1,
    });

    // The list holds both, each with its own halt.
    const runs = (await get('/api/runs')) as Array<{
      run: { projectId: string; state: string };
      halt: { projectId?: string } | null;
    }>;
    expect(runs.map((entry) => [entry.run.projectId, entry.run.state]).sort()).toEqual(
      [
        [a, 'running'],
        [b, 'halted'],
      ].sort(),
    );
    expect(runs.find((entry) => entry.run.projectId === a)!.halt).toBeNull();
    expect(runs.find((entry) => entry.run.projectId === b)!.halt).toMatchObject({ projectId: b });

    // Pause and resume: A's run moves, B's halt stays.
    const paused = await post(`/api/projects/${a}/run/pause`);
    expect(paused.statusCode, paused.body).toBe(200);
    expect(paused.json().data).toMatchObject({ state: 'paused', projectId: a });
    expect(d.statusOf(b).state).toBe('halted');
    // B is halted, not running: its own run refuses, and A's is untouched.
    expect((await post(`/api/projects/${b}/run/pause`)).statusCode).toBe(409);
    expect((await post(`/api/projects/${b}/run/resume`)).statusCode).toBe(409);
    expect(d.statusOf(a).state).toBe('paused');
    const resumed = await post(`/api/projects/${a}/run/resume`);
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(d.statusOf(a).state).toBe('running');
    expect(d.statusOf(b).state).toBe('halted');

    // Resolve: A has no halt to resolve; B's abort ends B's run alone.
    expect((await post(`/api/projects/${a}/run/resolve`, { action: 'retry' })).statusCode).toBe(
      409,
    );
    expect(d.statusOf(b).state).toBe('halted');
    const aborted = await post(`/api/projects/${b}/run/resolve`, {
      action: 'abort',
      note: 'B is aborted',
    });
    expect(aborted.statusCode, aborted.body).toBe(200);
    expect(aborted.json().data.run).toMatchObject({ state: 'aborted', projectId: b });
    expect(d.statusOf(a).state).toBe('running');
    expect(await get(`/api/projects/${b}/run/halt`)).toMatchObject({ isHalted: false });

    gateA.release();
    await d.api.runManager!.runOf(a)!.waitForCompletion();
    expect(await get(`/api/projects/${a}/run`)).toMatchObject({
      state: 'completed',
      completedTasks: 1,
    });
    expect(await get(`/api/projects/${b}/run`)).toMatchObject({ state: 'aborted' });
  }, 30_000);

  it('refuses a control for a project with no run, or no such project, and makes no coordinator', async () => {
    const { rootA, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const a = await d.register(rootA);
    const before = d.api.runManager!.coordinators.length;

    const noRun = `Project "repo-a" (${a}) has no queue run`;
    for (const [method, url, statusCode] of [
      ['GET', `/api/projects/${a}/run`, 404],
      ['GET', `/api/projects/${a}/run/halt`, 404],
      ['POST', `/api/projects/${a}/run/pause`, 409],
      ['POST', `/api/projects/${a}/run/resume`, 409],
      ['POST', `/api/projects/${a}/run/resolve`, 409],
    ] as const) {
      const response = await d.inject({
        method,
        url,
        ...(url.endsWith('resolve') ? { payload: { action: 'retry' } } : {}),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(statusCode);
      expect(response.json().error.message).toBe(noRun);
    }
    for (const action of [
      'run',
      'run/halt',
      'run/pause',
      'run/resume',
      'run/resolve',
      'run/start',
    ]) {
      const response = await d.inject({
        method: action === 'run' || action === 'run/halt' ? 'GET' : 'POST',
        url: `/api/projects/missing/${action}`,
        ...(action === 'run/resolve' ? { payload: { action: 'retry' } } : {}),
      });
      expect(response.statusCode, action).toBe(404);
      expect(response.json().error.message).toBe('Unknown project ID: missing');
    }
    expect(d.api.runManager!.coordinators.length).toBe(before);
    expect(d.api.runManager!.runOf(a)).toBeNull();
    expect((await d.inject({ method: 'GET', url: '/api/runs' })).json().data).toEqual([]);
  }, 30_000);

  it('no longer serves the project-free run routes', async () => {
    const { rootA, dbPath } = await world();
    const d = await daemonFor(dbPath);
    const a = await d.register(rootA);
    for (const [method, url] of [
      ['GET', '/api/queue/execution'],
      ['GET', '/api/queue/halt-status'],
      ['POST', '/api/queue/start'],
      ['POST', '/api/queue/pause'],
      ['POST', '/api/queue/resume'],
      ['POST', '/api/queue/resolve'],
    ] as const) {
      const response = await d.inject({
        method,
        url,
        ...(method === 'POST' ? { payload: { projectId: a, action: 'retry' } } : {}),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
  }, 30_000);
});
