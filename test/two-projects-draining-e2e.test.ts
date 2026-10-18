import { setWritingModes } from './helpers/writingModes.js';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonServer, type DaemonServerInstance } from '../src/server/index.js';
import { defaultFingerprint } from '../src/supervisor/compatibility.js';

/**
 * Two projects draining at once (#M10.3·8), the proof of Increment 2: at a limit of 2, A and B
 * run together; B halts and A goes on to Done; the daemon restarts while A runs and both runs come
 * back; each finishes once resolved. At the default limit of 1 a second start is refused, as in
 * #M10.2·6. As in #M7.4·1 and #M10.2·6, the real daemon runs it and the only double is the
 * harness executable, scripted per report (`byReport`) since both runs share it.
 */

const FAKE_CLI = path.resolve(import.meta.dirname, 'helpers', 'fakeHarnessCli.mjs');
const A_TASKS = ['A·1', 'A·2'];
const B_TASKS = ['B·1', 'B·2'];
const fileOf = (id: string) => `task-${id[0]!.toLowerCase()}-${id.slice(-1)}.html`;

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 60_000) => {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

interface RunStatus {
  state: string;
  projectId: string | null;
  taskId: string | null;
  completedTasks: number;
  haltReason: string | null;
}

describe('two projects draining at once', () => {
  let directory: string;
  let savedPath: string | undefined;
  let instance: DaemonServerInstance | undefined;

  afterEach(async () => {
    await instance?.stop();
    instance = undefined;
    if (savedPath !== undefined) process.env.PATH = savedPath;
    savedPath = undefined;
    delete process.env.BAYMAX_E2E_CONTROL;
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** A repository of Open reports with a catalog, pushed to its own bare origin. */
  async function repository(name: string, ids: string[]) {
    const root = path.join(directory, name);
    const remote = path.join(directory, `${name}-origin.git`);
    const taskDir = path.join(root, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(
      path.join(taskDir, 'index.html'),
      ids
        .map(
          (id) =>
            `<a class="task" href="${fileOf(id)}"><span class="tid">${id}</span><span class="badge tstatus">Open</span></a>`,
        )
        .join('\n'),
    );
    for (const id of ids) {
      await fs.writeFile(
        path.join(taskDir, fileOf(id)),
        `<html><body><div class="eyebrow">Issue · Task</div><h1>Report ${id}</h1>` +
          `<div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">Open</span></span></div>` +
          '<h2>Summary</h2><p>Prove two projects draining at once.</p></body></html>',
      );
    }
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.name', 'Gate']);
    git(root, ['config', 'user.email', 'gate@example.invalid']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    git(directory, ['init', '-q', '--bare', '-b', 'main', remote]);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-q', '-u', 'origin', 'main']);
    return { root, remote };
  }

  /** True when the report is Done on the repository's origin. */
  const doneOnOrigin = (remote: string, id: string) =>
    git(remote, ['show', `main:docs/tasks/${fileOf(id)}`]).includes('>Done<');

  /**
   * Two repositories, the fake CLIs as the only `claude`/`codex` on PATH, and a way to start a
   * daemon on one database, with every stored skill aligned for both agents.
   */
  async function world() {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-two-runs-')));
    const a = await repository('repo-a', A_TASKS);
    const b = await repository('repo-b', B_TASKS);
    const bin = path.join(directory, 'bin');
    const controlDir = path.join(directory, 'control');
    await fs.mkdir(bin);
    await fs.mkdir(controlDir);
    for (const cli of ['claude', 'codex']) {
      await fs.writeFile(
        path.join(bin, cli),
        `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" ${cli} "$@"\n`,
        { mode: 0o755 },
      );
    }
    const controlPath = path.join(controlDir, 'control.json');
    const control = (value: object) => fs.writeFile(controlPath, JSON.stringify(value));
    process.env.BAYMAX_E2E_CONTROL = controlPath;
    savedPath ??= process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    // Never a real remote, never an installed agent CLI.
    for (const cli of ['claude', 'codex']) {
      expect(await defaultFingerprint(cli)).toMatch(new RegExp(`^${bin}/${cli}\\0`));
    }
    const dbPath = path.join(directory, 'baymax.db');
    const startDaemon = async () => {
      instance = createDaemonServer({
        dbPath,
        port: 0,
        skillAlignment: {
          homeDir: path.join(directory, 'agents-home'),
          backupDir: path.join(directory, 'skill-backups'),
        },
      });
      await instance.start();
      return instance.app;
    };
    const api = await startDaemon();
    setWritingModes(api.db!.getDatabase());
    const stored = (await api.inject({ method: 'GET', url: '/api/skills' })).json().data;
    const aligned = await api.inject({
      method: 'POST',
      url: '/api/skill-alignment/apply',
      payload: {
        agents: ['claude', 'codex'],
        keys: (stored as Array<{ key: string }>).map((skill) => skill.key),
      },
    });
    expect(aligned.statusCode).toBe(200);
    const register = async (root: string) =>
      (await api.inject({ method: 'POST', url: '/api/projects', payload: { path: root } })).json()
        .data.id as string;
    const projectA = await register(a.root);
    const projectB = await register(b.root);
    for (const [projectId, ids] of [
      [projectA, A_TASKS],
      [projectB, B_TASKS],
    ] as const) {
      const staged = await api.inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: ids.map((id) => ({
            id,
            href: fileOf(id),
            milestoneId: 'e2e',
            milestoneTitle: 'E2E',
          })),
        },
      });
      expect(staged.statusCode, staged.body).toBe(201);
    }
    return { a, b, projectA, projectB, controlDir, control, startDaemon };
  }

  const app = () => instance!.app;
  const runOf = async (projectId: string) =>
    (await app().inject({ method: 'GET', url: `/api/projects/${projectId}/run` })).json()
      .data as RunStatus;
  const start = (projectId: string) =>
    app().inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
  const resolve = (projectId: string, action: string) =>
    app().inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action },
    });

  it('runs two projects at once: one halts, the other finishes, both survive a restart', async () => {
    const w = await world();
    // B·1's refine leaves its report as it was, so B halts; A·2's implement waits for the test.
    await w.control({
      reviews: [],
      byReport: {
        [fileOf('B·1')]: { outcomes: { refine: { keepBadge: true } } },
        [fileOf('A·2')]: { block: 'implement' },
      },
    });
    const limit = await app().inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { maxRunningProjects: 2 },
    });
    expect(limit.statusCode).toBe(200);
    expect((await start(w.projectA)).statusCode).toBe(202);
    expect((await start(w.projectB)).statusCode).toBe(202);

    // B halts on its first task; A goes on, with A·1 Done on its origin, while B stays halted.
    await waitFor(async () => (await runOf(w.projectB)).state === 'halted');
    expect(await runOf(w.projectB)).toMatchObject({
      taskId: 'B·1',
      haltReason: 'STATUS_UNCHANGED',
    });
    await waitFor(() => existsSync(path.join(w.controlDir, `blocked-implement-${fileOf('A·2')}`)));
    expect(doneOnOrigin(w.a.remote, 'A·1')).toBe(true);
    expect(await runOf(w.projectA)).toMatchObject({ state: 'running', taskId: 'A·2' });
    expect((await runOf(w.projectB)).state).toBe('halted');

    // The daemon stops while A runs. A new daemon on the same database brings both runs back.
    await instance!.stop();
    instance = undefined;
    await w.startDaemon();
    const runs = (await app().inject({ method: 'GET', url: '/api/runs' })).json().data as Array<{
      run: RunStatus;
      halt: { reason: string; taskId?: string } | null;
    }>;
    const restored = new Map(runs.map((entry) => [entry.run.projectId, entry]));
    expect(restored.get(w.projectA)).toMatchObject({
      run: { state: 'halted', taskId: 'A·2' },
      halt: { reason: 'DAEMON_STOPPED' },
    });
    expect(restored.get(w.projectB)).toMatchObject({
      run: { state: 'halted', taskId: 'B·1' },
      halt: { reason: 'STATUS_UNCHANGED', taskId: 'B·1' },
    });

    // A goes on from where it stopped and finishes; every A report is Done on A's origin while B
    // is still halted.
    await fs.writeFile(path.join(w.controlDir, `release-${fileOf('A·2')}`), '');
    const retriedA = await resolve(w.projectA, 'retry');
    expect(retriedA.statusCode, retriedA.body).toBe(200);
    await waitFor(async () => (await runOf(w.projectA)).state === 'completed');
    expect((await runOf(w.projectA)).completedTasks).toBe(2);
    for (const id of A_TASKS) expect(doneOnOrigin(w.a.remote, id)).toBe(true);
    expect((await runOf(w.projectB)).state).toBe('halted');
    for (const id of B_TASKS) expect(doneOnOrigin(w.b.remote, id)).toBe(false);

    // B's halt resolved: B finishes, both its reports Done on its origin.
    await w.control({ reviews: [] });
    const retriedB = await resolve(w.projectB, 'retry');
    expect(retriedB.statusCode, retriedB.body).toBe(200);
    await waitFor(async () => (await runOf(w.projectB)).state === 'completed');
    expect((await runOf(w.projectB)).completedTasks).toBe(2);
    for (const id of B_TASKS) expect(doneOnOrigin(w.b.remote, id)).toBe(true);
  }, 120_000);

  it('refuses a second project at the default limit of 1, naming the running one', async () => {
    const w = await world();
    await w.control({ reviews: [], byReport: { [fileOf('A·1')]: { block: 'implement' } } });
    expect((await start(w.projectA)).statusCode).toBe(202);
    await waitFor(() => existsSync(path.join(w.controlDir, `blocked-implement-${fileOf('A·1')}`)));

    const refused = await start(w.projectB);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe(
      `A queue run is already active for project "repo-a" (${w.projectA})`,
    );
    expect((await runOf(w.projectA)).state).toBe('running');

    await fs.writeFile(path.join(w.controlDir, `release-${fileOf('A·1')}`), '');
    await waitFor(async () => (await runOf(w.projectA)).state === 'completed');
    for (const id of A_TASKS) expect(doneOnOrigin(w.a.remote, id)).toBe(true);
  }, 120_000);
});
