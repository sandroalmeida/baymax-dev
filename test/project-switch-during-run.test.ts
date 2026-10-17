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

describe('the project selection during a queue run (M10.2·3)', () => {
  let directory: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  let coordinator: DrainCoordinator | undefined;
  let release: (() => void) | undefined;

  afterEach(async () => {
    release?.();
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

  async function repository(name: string, ids: string[]) {
    const root = path.join(directory!, name);
    const tasks = path.join(root, 'docs', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(path.join(tasks, 'index.html'), '<html>Catalog</html>');
    for (const id of ids) await fs.writeFile(path.join(tasks, `${id}.html`), report(id, 'Open'));
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    return root;
  }

  /** Two registered projects; the first one's refine waits until the test releases it. */
  async function setup() {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-switch-')));
    const first = await repository('first', ['A1', 'A2']);
    const second = await repository('second', ['B1', 'B2', 'B3']);
    const dbPath = path.join(directory, 'baymax.db');
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    const cwds: string[] = [];
    let entered!: () => void;
    const refining = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      adapterFactory: (phase): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        async execute(prompt, cwd) {
          const taskFile = prompt.slice(prompt.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
          cwds.push(`${id}:${phase}:${cwd}`);
          if (phase === 'refine' && id === 'A1') {
            entered();
            await gate;
          }
          const next =
            ({ refine: 'Ready', implement: 'In Review', review: 'QA' } as Record<string, string>)[
              phase
            ] ?? 'QA';
          await fs.writeFile(taskFile, report(id, next, next === 'QA' ? PASSING_REVIEW : ''));
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        },
      }),
      async finalize(taskFile, cwd) {
        const id = path.basename(taskFile, '.html');
        cwds.push(`${id}:finalize:${cwd}`);
        await fs.writeFile(taskFile, report(id, 'Done'));
        git(cwd, ['add', '.']);
        git(cwd, ['commit', '-q', '-m', `finalize ${id}`]);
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
    const inject = daemon.app.inject.bind(daemon.app);
    const register = async (root: string) =>
      (await inject({ method: 'POST', url: '/api/projects', payload: { path: root } })).json().data
        .id as string;
    const firstId = await register(first);
    const secondId = await register(second);
    const stage = async (projectId: string, ids: string[]) =>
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
    expect((await stage(firstId, ['A1', 'A2'])).statusCode).toBe(201);
    expect((await stage(secondId, ['B1'])).statusCode).toBe(201);
    const queue = async (projectId: string) =>
      (await inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })).json().data
        .items as Array<{ queueId: string; id: string; assignedPipeline?: string }>;
    return { first, second, firstId, secondId, cwds, refining, inject, stage, queue };
  }

  it('lets the owner select another project and edit its queue while the run goes on', async () => {
    const { first, firstId, secondId, cwds, refining, inject, stage, queue } = await setup();
    expect(
      (await inject({ method: 'POST', url: '/api/queue/start', payload: { projectId: firstId } }))
        .statusCode,
    ).toBe(202);
    await refining;
    const before = (await inject({ method: 'GET', url: '/api/queue/execution' })).json().data;
    expect(before).toMatchObject({ state: 'running', projectId: firstId, taskId: 'A1' });

    const activated = await inject({ method: 'POST', url: `/api/projects/${secondId}/activate` });
    expect(activated.statusCode).toBe(200);
    expect(activated.json().data).toMatchObject({ id: secondId, isActive: true });
    const after = (await inject({ method: 'GET', url: '/api/queue/execution' })).json().data;
    expect(after).toMatchObject({
      state: 'running',
      projectId: firstId,
      runId: before.runId,
      taskId: 'A1',
      phase: before.phase,
    });

    // Every queue write on the other project succeeds, named or through the active project.
    expect((await stage(secondId, ['B2', 'B3'])).statusCode).toBe(201);
    const staged = await queue(secondId);
    expect(staged.map((item) => item.id)).toEqual(['B1', 'B2', 'B3']);
    const reordered = await inject({
      method: 'PUT',
      url: '/api/queue/reorder',
      payload: { projectId: secondId, queueIds: [...staged].reverse().map((item) => item.queueId) },
    });
    expect(reordered.statusCode).toBe(200);
    expect((await queue(secondId)).map((item) => item.id)).toEqual(['B3', 'B2', 'B1']);
    const pipeline = await inject({
      method: 'PUT',
      url: `/api/queue/${staged[0]!.queueId}/pipeline`,
      payload: { projectId: secondId, pipelineId: staged[0]!.assignedPipeline },
    });
    expect(pipeline.statusCode).toBe(200);
    const removed = await inject({
      method: 'DELETE',
      url: `/api/queue/${staged[1]!.queueId}?projectId=${secondId}`,
    });
    expect(removed.statusCode).toBe(200);
    expect((await queue(secondId)).map((item) => item.id)).toEqual(['B3', 'B1']);
    // No project named: the write is for the active project, which is not the running one.
    expect((await inject({ method: 'DELETE', url: '/api/queue' })).statusCode).toBe(200);
    expect(await queue(secondId)).toEqual([]);

    release!();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');
    // The run stayed in its own repository from start to finish.
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds.every((entry) => entry.endsWith(`:${first}`))).toBe(true);
    expect((await queue(firstId)).map((item) => item.id)).toEqual(['A1', 'A2']);
  }, 20_000);

  it('keeps the running task in place and refuses a second start, naming the run', async () => {
    const { firstId, secondId, refining, inject, queue } = await setup();
    expect(
      (await inject({ method: 'POST', url: '/api/queue/start', payload: { projectId: firstId } }))
        .statusCode,
    ).toBe(202);
    await refining;
    const running = await queue(firstId);

    // The running queue holds only the task the run is on (A1) in place (M10.2·5); the clear and
    // every write that would move, drop or re-pipeline A1 is refused.
    const active = running[0]!.queueId;
    const refusals: Array<[Awaited<ReturnType<typeof inject>>, string]> = [
      [
        await inject({
          method: 'PUT',
          url: '/api/queue/reorder',
          payload: { projectId: firstId, queueIds: [...running].reverse().map((i) => i.queueId) },
        }),
        'Cannot move the task the run is working on',
      ],
      [
        await inject({
          method: 'PUT',
          url: `/api/queue/${active}/pipeline`,
          payload: { projectId: ` ${firstId} `, pipelineId: 'any' },
        }),
        'Cannot change the pipeline of the task the run is working on',
      ],
      [
        await inject({ method: 'DELETE', url: `/api/queue/${active}?projectId=${firstId}` }),
        'Cannot remove the task the run is working on',
      ],
      [
        await inject({ method: 'DELETE', url: `/api/queue?projectId=${firstId}` }),
        'Cannot clear the queue while it runs',
      ],
      // No project named while the running project is the active one.
      [
        await inject({ method: 'DELETE', url: '/api/queue' }),
        'Cannot clear the queue while it runs',
      ],
      // A DELETE takes its project from the query; a JSON body naming another project, or one
      // that does not exist, must not lead the guard to a different project than the handler.
      [
        await inject({
          method: 'DELETE',
          url: `/api/queue/${active}?projectId=${firstId}`,
          payload: { projectId: secondId },
        }),
        'Cannot remove the task the run is working on',
      ],
      [
        await inject({ method: 'DELETE', url: '/api/queue', payload: { projectId: secondId } }),
        'Cannot clear the queue while it runs',
      ],
      [
        await inject({
          method: 'DELETE',
          url: `/api/queue?projectId=${firstId}`,
          payload: { projectId: 'no-such-project' },
        }),
        'Cannot clear the queue while it runs',
      ],
    ];
    for (const [refused, message] of refusals) {
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toBe(message);
    }
    expect((await queue(firstId)).map((item) => item.id)).toEqual(['A1', 'A2']);

    const secondStart = await inject({
      method: 'POST',
      url: '/api/queue/start',
      payload: { projectId: secondId },
    });
    expect(secondStart.statusCode).toBe(409);
    expect(secondStart.json().error.message).toBe(
      `A queue run is already active for project "first" (${firstId})`,
    );
    expect((await queue(secondId)).map((item) => item.id)).toEqual(['B1']);

    // The run ends inside the test, not in afterEach, whose hook limit is shorter than a run.
    release!();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');
  }, 20_000);
});
