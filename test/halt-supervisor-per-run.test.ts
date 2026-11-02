import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}</body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';
const NEXT: Record<string, string> = { refine: 'Ready', implement: 'In Review', review: 'QA' };

describe('a halt supervisor for each run (M10.3·2)', () => {
  let directory: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  const coordinators: DrainCoordinator[] = [];

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.waitForCompletion();
    await daemon?.stop();
    daemon = undefined;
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

  /** A coordinator on test adapters; `fails` makes every phase exit 1. */
  function coordinatorFor(
    db: ReturnType<typeof createDatabaseManager>,
    multiplexer: TerminalMultiplexer,
    fails: boolean,
  ) {
    const coordinator = new DrainCoordinator({
      db,
      multiplexer,
      adapterFactory: (phase): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        async execute(prompt) {
          if (fails) return { exitCode: 1, stdout: '', stderr: 'harness failed', durationMs: 1 };
          const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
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
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  it('lets one run start and finish while another is halted, and resolves each on its own', async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-halts-')));
    const rootA = await repository('repo-a', 'A1');
    const rootB = await repository('repo-b', 'B1');
    const dbPath = path.join(directory, 'baymax.db');
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    // Neither coordinator is given a halt supervisor: each makes its own.
    const runA = coordinatorFor(db, multiplexer, true);
    const runB = coordinatorFor(db, multiplexer, false);
    expect(runA.haltSupervisor).not.toBe(runB.haltSupervisor);
    daemon = createDaemonServer({ db, dbPath, port: 0, multiplexer, drainCoordinator: runA });
    await daemon.start();
    // The daemon's halt supervisor is its coordinator's.
    expect(daemon.app.haltSupervisor).toBe(runA.haltSupervisor);

    const inject = daemon.app.inject.bind(daemon.app);
    const register = async (root: string) =>
      (await inject({ method: 'POST', url: '/api/projects', payload: { path: root } })).json().data
        .id as string;
    const projectA = await register(rootA);
    const projectB = await register(rootB);
    for (const [projectId, id] of [
      [projectA, 'A1'],
      [projectB, 'B1'],
    ] as const) {
      const staged = await inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: [{ id, href: `${id}.html`, milestoneId: 'm1', milestoneTitle: 'M1' }],
        },
      });
      expect(staged.statusCode).toBe(201);
    }

    // A halts on its first phase.
    await runA.start(projectA);
    expect(await runA.waitForCompletion()).toMatchObject({ state: 'halted', projectId: projectA });
    expect(runA.haltSupervisor.isHalted).toBe(true);
    expect(runB.haltSupervisor.isHalted).toBe(false);

    // B starts and runs to Done while A stays halted.
    await runB.start(projectB);
    expect(await runB.waitForCompletion()).toMatchObject({
      state: 'completed',
      projectId: projectB,
      completedTasks: 1,
    });
    expect(runB.haltSupervisor.haltHistory).toEqual([]);
    expect(runA.getStatus().state).toBe('halted');

    // Each project's halt status is its own run's: A's run is the daemon's and is halted; B's run
    // is not the daemon's, so B has no run there. Resolving A leaves B's supervisor and run alone.
    const statusA = await inject({ method: 'GET', url: `/api/projects/${projectA}/run/halt` });
    expect(statusA.statusCode).toBe(200);
    expect(statusA.json().data).toMatchObject({ isHalted: true, projectId: projectA });
    const statusB = await inject({ method: 'GET', url: `/api/projects/${projectB}/run/halt` });
    expect(statusB.statusCode).toBe(404);
    expect(statusB.json().error.message).toMatch(/has no queue run$/);
    const refusedB = await inject({
      method: 'POST',
      url: `/api/projects/${projectB}/run/resolve`,
      payload: { action: 'abort' },
    });
    expect(refusedB.statusCode).toBe(409);
    expect(runB.getStatus()).toMatchObject({ state: 'completed', projectId: projectB });
    const aborted = await inject({
      method: 'POST',
      url: `/api/projects/${projectA}/run/resolve`,
      payload: { action: 'abort' },
    });
    expect(aborted.statusCode).toBe(200);
    expect(runA.haltSupervisor.isHalted).toBe(false);
    expect(runA.getStatus().state).toBe('aborted');
    expect(runB.haltSupervisor.isHalted).toBe(false);
    expect(runB.haltSupervisor.haltHistory).toEqual([]);
    expect(runB.getStatus()).toMatchObject({ state: 'completed', projectId: projectB });
  }, 30_000);
});
