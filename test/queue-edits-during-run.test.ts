import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}</body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';
const NEXT: Record<string, string> = { refine: 'Ready', implement: 'In Review', review: 'QA' };

describe('editing the running queue (M10.2·5)', () => {
  let directory: string | undefined;
  const daemons: Array<ReturnType<typeof createDaemonServer>> = [];
  const coordinators: DrainCoordinator[] = [];
  const gates: Array<() => void> = [];

  afterEach(async () => {
    for (const open of gates.splice(0)) open();
    for (const coordinator of coordinators.splice(0)) await coordinator.waitForCompletion();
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

  /** A repository with four reports, of which the test stages only some at first. */
  async function repository() {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-edits-')));
    const root = path.join(directory, 'repo');
    const tasks = path.join(root, 'docs', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(path.join(tasks, 'index.html'), '<html>Catalog</html>');
    for (const id of ['A1', 'A2', 'A3', 'A4']) {
      await fs.writeFile(path.join(tasks, `${id}.html`), report(id, 'Open'));
    }
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    return { root, dbPath: path.join(directory, 'baymax.db') };
  }

  /**
   * A daemon on the repository's database. `holdAt` names a task whose refine waits until the
   * test opens it; `refining` resolves once that refine has begun.
   */
  async function daemonFor(root: string, dbPath: string, events: string[], holdAt?: string) {
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    let entered!: () => void;
    const refining = new Promise<void>((resolve) => (entered = resolve));
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    gates.push(open);
    const coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      adapterFactory: (phase): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        async execute(prompt) {
          const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
          events.push(`${id}:${phase}`);
          if (phase === 'refine' && id === holdAt) {
            entered();
            await gate;
          }
          const next = NEXT[phase] ?? 'QA';
          await fs.writeFile(taskFile, report(id, next, next === 'QA' ? PASSING_REVIEW : ''));
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        },
      }),
      async finalize(taskFile) {
        const id = path.basename(taskFile, '.html');
        events.push(`${id}:finalize`);
        await fs.writeFile(taskFile, report(id, 'Done'));
        git(root, ['add', '.']);
        git(root, ['commit', '-q', '-m', `finalize ${id}`]);
      },
    });
    coordinators.push(coordinator);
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
    const inject = daemon.app.inject.bind(daemon.app);
    return { daemon, coordinator, inject, refining, release: open };
  }

  async function registered(inject: Awaited<ReturnType<typeof daemonFor>>['inject'], root: string) {
    const response = await inject({
      method: 'POST',
      url: '/api/projects',
      payload: { path: root },
    });
    return response.json().data.id as string;
  }

  const stageOn =
    (inject: Awaited<ReturnType<typeof daemonFor>>['inject'], projectId: string) =>
    (ids: string[]) =>
      inject({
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

  const queueOf =
    (inject: Awaited<ReturnType<typeof daemonFor>>['inject'], projectId: string) => async () =>
      (await inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })).json().data
        .items as Array<{ queueId: string; id: string }>;

  /** The order the run started each task in. */
  const started = (events: string[]) =>
    events.filter((event) => event.endsWith(':refine')).map((event) => event.split(':')[0]);

  it('runs tasks added during the run, in queue order, and skips one removed', async () => {
    const { root, dbPath } = await repository();
    const events: string[] = [];
    const { coordinator, inject, refining, release } = await daemonFor(root, dbPath, events, 'A1');
    const projectId = await registered(inject, root);
    const stage = stageOn(inject, projectId);
    const queue = queueOf(inject, projectId);
    expect((await stage(['A1', 'A2'])).statusCode).toBe(201);
    expect(
      (await inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` })).statusCode,
    ).toBe(202);
    await refining;

    // While A1 runs: add A3 and A4, put A4 before A2 (A1 stays first), remove A3.
    expect((await stage(['A3', 'A4'])).statusCode).toBe(201);
    const [a1, a2, a3, a4] = await queue();
    const reordered = await inject({
      method: 'PUT',
      url: '/api/queue/reorder',
      payload: { projectId, queueIds: [a1!.queueId, a4!.queueId, a2!.queueId, a3!.queueId] },
    });
    expect(reordered.statusCode).toBe(200);
    const removed = await inject({
      method: 'DELETE',
      url: `/api/queue/${a3!.queueId}?projectId=${projectId}`,
    });
    expect(removed.statusCode).toBe(200);
    expect((await queue()).map((item) => item.id)).toEqual(['A1', 'A4', 'A2']);

    release();
    const final = await coordinator.waitForCompletion();
    expect(final).toMatchObject({ state: 'completed', completedTasks: 3 });
    expect(started(events)).toEqual(['A1', 'A4', 'A2']);
    expect(events.some((event) => event.startsWith('A3:'))).toBe(false);
  }, 30_000);

  it('holds the task the run is on in place, and lets the waiting ones move around it', async () => {
    const { root, dbPath } = await repository();
    const events: string[] = [];
    const { coordinator, inject, refining, release } = await daemonFor(root, dbPath, events, 'A1');
    const projectId = await registered(inject, root);
    const queue = queueOf(inject, projectId);
    expect((await stageOn(inject, projectId)(['A1', 'A2', 'A3'])).statusCode).toBe(201);
    await inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
    await refining;
    const [a1, a2, a3] = await queue();

    const moved = await inject({
      method: 'PUT',
      url: '/api/queue/reorder',
      payload: { projectId, queueIds: [a2!.queueId, a1!.queueId, a3!.queueId] },
    });
    expect(moved.statusCode).toBe(409);
    expect(moved.json().error.message).toBe('Cannot move the task the run is working on');
    const dropped = await inject({
      method: 'DELETE',
      url: `/api/queue/${a1!.queueId}?projectId=${projectId}`,
    });
    expect(dropped.statusCode).toBe(409);
    expect(dropped.json().error.message).toBe('Cannot remove the task the run is working on');
    const repiped = await inject({
      method: 'PUT',
      url: `/api/queue/${a1!.queueId}/pipeline`,
      payload: { projectId, pipelineId: 'any' },
    });
    expect(repiped.statusCode).toBe(409);
    expect(repiped.json().error.message).toBe(
      'Cannot change the pipeline of the task the run is working on',
    );
    expect((await queue()).map((item) => item.id)).toEqual(['A1', 'A2', 'A3']);

    // The waiting tasks swap behind A1.
    const swapped = await inject({
      method: 'PUT',
      url: '/api/queue/reorder',
      payload: { projectId, queueIds: [a1!.queueId, a3!.queueId, a2!.queueId] },
    });
    expect(swapped.statusCode).toBe(200);

    release();
    expect((await coordinator.waitForCompletion()).state).toBe('completed');
    expect(started(events)).toEqual(['A1', 'A3', 'A2']);
  }, 30_000);

  it('goes on after a restart with the queue as it is then', async () => {
    const { root, dbPath } = await repository();
    const events: string[] = [];
    const first = await daemonFor(root, dbPath, events, 'A1');
    const projectId = await registered(first.inject, root);
    expect((await stageOn(first.inject, projectId)(['A1', 'A2'])).statusCode).toBe(201);
    await first.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
    await first.refining;
    // The daemon stops mid-phase; the run comes back halted as DAEMON_STOPPED.
    const stopping = first.daemon.stop();
    first.release();
    await stopping;

    const second = await daemonFor(root, dbPath, events);
    const status = (
      await second.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })
    ).json().data;
    expect(status).toMatchObject({ state: 'halted', projectId, taskId: 'A1' });
    // While halted, the owner adds A3 ahead of A2 and removes A2.
    const queue = queueOf(second.inject, projectId);
    expect((await stageOn(second.inject, projectId)(['A3'])).statusCode).toBe(201);
    const [a1, a2, a3] = await queue();
    await second.inject({
      method: 'PUT',
      url: '/api/queue/reorder',
      payload: { projectId, queueIds: [a1!.queueId, a3!.queueId, a2!.queueId] },
    });
    await second.inject({
      method: 'DELETE',
      url: `/api/queue/${a2!.queueId}?projectId=${projectId}`,
    });

    const before = events.length;
    const retried = await second.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'retry' },
    });
    expect(retried.statusCode).toBe(200);
    expect((await second.coordinator.waitForCompletion()).state).toBe('completed');
    expect(started(events.slice(before))).toEqual(['A3']);
    expect(events.slice(before).some((event) => event.startsWith('A2:'))).toBe(false);
    expect(events.slice(before)).toContain('A1:finalize');
  }, 30_000);
});
