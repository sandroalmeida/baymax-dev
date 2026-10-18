import { setWritingModes } from './helpers/writingModes.js';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDaemonServer, type DaemonServerInstance } from '../src/server/index.js';
import { defaultFingerprint } from '../src/supervisor/compatibility.js';

/**
 * Planning another project during a live drain (#M10.2·6), the owner's own scenario: four tasks
 * start on project A; the owner selects B and stages two of its tasks, adds a fifth task to A's
 * running queue, sees a halt of A's run while B is selected, and comes back to A to find the run
 * intact. As in #M7.4·1, the real daemon runs it and the only double is the harness executable.
 */

const FAKE_CLI = path.resolve(import.meta.dirname, 'helpers', 'fakeHarnessCli.mjs');
const A_TASKS = ['A·1', 'A·2', 'A·3', 'A·4', 'A·5'];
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

interface Frame {
  type: string;
  taskId?: string;
  projectId?: string;
  runId?: string;
  data?: { phase?: string };
}

describe('planning another project during a live drain', () => {
  let directory: string;
  let savedPath: string | undefined;
  let instance: DaemonServerInstance | undefined;
  let socket: WebSocket | undefined;

  afterEach(async () => {
    socket?.terminate();
    await instance?.stop();
    socket = undefined;
    instance = undefined;
    if (savedPath !== undefined) process.env.PATH = savedPath;
    savedPath = undefined;
    delete process.env.BAYMAX_E2E_CONTROL;
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** A repository of Open reports with a catalog; with a bare origin when `remote` is given. */
  async function repository(name: string, ids: string[], remote?: string) {
    const root = path.join(directory, name);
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
          '<h2>Summary</h2><p>Prove planning during a live drain.</p></body></html>',
      );
    }
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.name', 'Gate']);
    git(root, ['config', 'user.email', 'gate@example.invalid']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    if (remote) {
      git(directory, ['init', '-q', '--bare', '-b', 'main', remote]);
      git(root, ['remote', 'add', 'origin', remote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);
    }
    return root;
  }

  it("runs A's five tasks to Done while B is planned, and reports A's halt while B is selected", async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-planning-')));
    const remote = path.join(directory, 'origin-a.git');
    const rootA = await repository('repo-a', A_TASKS, remote);
    const rootB = await repository('repo-b', B_TASKS);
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
    // Every review passes; A·1's first review waits for the test.
    const REVIEWS = [95, 95, 95, 95, 95];
    await control({ reviews: REVIEWS, block: 'review' });
    process.env.BAYMAX_E2E_CONTROL = controlPath;
    savedPath ??= process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    // Never a real remote, never an installed agent CLI.
    expect(git(rootA, ['remote', 'get-url', 'origin'])).toBe(remote);
    for (const cli of ['claude', 'codex']) {
      expect(await defaultFingerprint(cli)).toMatch(new RegExp(`^${bin}/${cli}\\0`));
    }

    instance = createDaemonServer({
      dbPath: path.join(directory, 'baymax.db'),
      port: 0,
      skillAlignment: {
        homeDir: path.join(directory, 'agents-home'),
        backupDir: path.join(directory, 'skill-backups'),
      },
    });
    await instance.start();
    const api = instance.app;
    setWritingModes(api.db!.getDatabase());
    const stored = (await api.inject({ method: 'GET', url: '/api/skills' })).json().data;
    expect(
      (
        await api.inject({
          method: 'POST',
          url: '/api/skill-alignment/apply',
          payload: {
            agents: ['claude', 'codex'],
            keys: (stored as Array<{ key: string }>).map((skill) => skill.key),
          },
        })
      ).statusCode,
    ).toBe(200);

    socket = new WebSocket(`ws://127.0.0.1:${instance.config.port}/ws/terminal`);
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as Frame));
    await new Promise((resolve, reject) => {
      socket!.once('open', resolve);
      socket!.once('error', reject);
    });

    const register = async (root: string) =>
      (await api.inject({ method: 'POST', url: '/api/projects', payload: { path: root } })).json()
        .data.id as string;
    const projectA = await register(rootA);
    const projectB = await register(rootB);
    const stage = (projectId: string, ids: string[]) =>
      api.inject({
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
    const activate = (projectId: string) =>
      api.inject({ method: 'POST', url: `/api/projects/${projectId}/activate` });
    const execution = async () =>
      (await api.inject({ method: 'GET', url: `/api/projects/${projectA}/run` })).json().data as {
        state: string;
        projectId: string | null;
        runId: string | null;
        taskId: string | null;
      };
    const queueOf = async (projectId: string) =>
      (
        (await api.inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })).json().data
          .items as Array<{ id: string }>
      ).map((item) => item.id);

    // Four tasks on A, and the run starts with A selected.
    expect((await activate(projectA)).statusCode).toBe(200);
    expect((await stage(projectA, A_TASKS.slice(0, 4))).statusCode).toBe(201);
    const initialOrigin = git(remote, ['rev-parse', 'main']);
    expect(
      (
        await api.inject({
          method: 'POST',
          url: `/api/projects/${projectA}/run/start`,
        })
      ).statusCode,
    ).toBe(202);
    await waitFor(() => existsSync(path.join(controlDir, 'blocked-review')));
    const { runId } = await execution();
    expect(runId).toEqual(expect.any(String));
    // The run status names A throughout, whichever project is selected.
    const seen: Array<{ state: string; projectId: string | null; runId: string | null }> = [];
    const watch = async () => {
      const status = await execution();
      seen.push({ state: status.state, projectId: status.projectId, runId: status.runId });
      return status;
    };

    // The owner selects B and stages two of its tasks, then adds a fifth task to A.
    expect((await activate(projectB)).statusCode).toBe(200);
    expect(await watch()).toMatchObject({ state: 'running', projectId: projectA, runId });
    expect((await stage(projectB, B_TASKS)).statusCode).toBe(201);
    expect((await stage(projectA, ['A·5'])).statusCode).toBe(201);
    expect(await queueOf(projectA)).toEqual(A_TASKS);

    // From A·2 on, refine leaves its report as it was: the run halts on A·2 while B is selected.
    await control({ reviews: REVIEWS, outcomes: { refine: { keepBadge: true } } });
    await fs.writeFile(path.join(controlDir, 'release'), '');
    await waitFor(async () => (await watch()).state === 'halted');
    expect(await watch()).toMatchObject({
      state: 'halted',
      projectId: projectA,
      runId,
      taskId: 'A·2',
    });
    const haltStatus = (
      await api.inject({ method: 'GET', url: `/api/projects/${projectA}/run/halt` })
    ).json().data;
    expect(haltStatus).toMatchObject({ isHalted: true, projectId: projectA, runId });
    expect(haltStatus.currentHalt).toMatchObject({
      reason: 'STATUS_UNCHANGED',
      taskId: 'A·2',
      projectId: projectA,
      runId,
    });
    // The frame comes over the socket; the status above may read halted before it arrives.
    await waitFor(() => frames.some((frame) => frame.type === 'task:halt'));
    expect(frames.find((frame) => frame.type === 'task:halt')).toMatchObject({
      taskId: 'A·2',
      projectId: projectA,
      runId,
    });
    // B is still the selected project.
    const projects = (await api.inject({ method: 'GET', url: '/api/projects' })).json().data;
    expect(projects.activeProjectId).toBe(projectB);

    // The owner retries from B; the rest of A's run goes on.
    await control({ reviews: REVIEWS });
    expect(
      (
        await api.inject({
          method: 'POST',
          url: `/api/projects/${projectA}/run/resolve`,
          payload: { action: 'retry', taskId: 'A·2' },
        })
      ).statusCode,
    ).toBe(200);
    await waitFor(async () => !['running', 'paused'].includes((await watch()).state), 120_000);
    expect(await watch()).toMatchObject({ state: 'completed', projectId: projectA, runId });
    expect(
      seen.filter((status) => status.projectId !== projectA || status.runId !== runId),
    ).toEqual([]);

    // The owner comes back to A.
    expect((await activate(projectA)).statusCode).toBe(200);
    expect(await execution()).toMatchObject({ state: 'completed', projectId: projectA, runId });

    // A's five tasks reached Done on its origin, in queue order.
    const finalized = frames
      .filter((frame) => frame.type === 'task:stage_start' && frame.data?.phase === 'finalize')
      .map((frame) => frame.taskId);
    expect(finalized).toEqual(A_TASKS);
    for (const id of A_TASKS) {
      expect(git(remote, ['show', `main:docs/tasks/${fileOf(id)}`])).toMatch(
        /<b>Status<\/b> <span class="badge[^"]*">Done</,
      );
    }
    expect(git(rootA, ['status', '--porcelain'])).toBe('');
    expect(git(rootA, ['rev-parse', 'main'])).toBe(git(remote, ['rev-parse', 'main']));
    expect(git(remote, ['log', '--format=%s', `${initialOrigin}..main`])).not.toBe('');
    // Every frame of the run named A and the run.
    expect(
      frames.filter(
        (frame) =>
          frame.type.startsWith('task:') && (frame.projectId !== projectA || frame.runId !== runId),
      ),
    ).toEqual([]);

    // B's queue holds its two tasks, in order, and nothing of B ran or changed.
    expect(await queueOf(projectB)).toEqual(B_TASKS);
    // A run copies its pipeline onto an item when it first works on it; none of B's has one.
    const itemsB = (
      await api.inject({ method: 'GET', url: `/api/queue?projectId=${projectB}` })
    ).json().data.items as Array<{ id: string; pipelineSnapshot?: unknown }>;
    expect(itemsB.filter((item) => item.pipelineSnapshot !== undefined)).toEqual([]);
    expect(frames.some((frame) => frame.taskId?.startsWith('B'))).toBe(false);
    expect(git(rootB, ['status', '--porcelain'])).toBe('');
    for (const id of B_TASKS) {
      expect(await fs.readFile(path.join(rootB, 'docs', 'tasks', fileOf(id)), 'utf8')).toMatch(
        /<b>Status<\/b> <span class="badge">Open</,
      );
    }
  }, 180_000);
});
