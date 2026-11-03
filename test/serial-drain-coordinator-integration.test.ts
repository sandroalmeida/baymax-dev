import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { PipelineStore } from '../src/db/pipelines.js';
import { QueueStore } from '../src/db/queue.js';
import { ExecutionStore } from '../src/db/executions.js';
import { DrainRunStore } from '../src/db/drainRuns.js';
import type { HomeLabProbeOptions } from '../src/supervisor/types.js';
import { ProjectStore } from '../src/db/projects.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { readStatusBadge } from '../src/orchestrator/stateMachine.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}</body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';

describe('serial drain coordinator API', () => {
  let directory: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  let coordinator: DrainCoordinator | undefined;

  afterEach(async () => {
    await coordinator?.waitForCompletion();
    await daemon?.stop();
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
    return { root, tasks };
  }

  async function setup(
    failPhase?: string,
    foreignPhase?: string,
    sharedDocPhase?: string,
    swapPhase?: string,
    registrationPhase?: string,
    renamePhase?: string,
    writeupSymlinkPhase?: string,
    declaredPhase?: string,
    commitPhase?: string,
    homeLabProbe?: HomeLabProbeOptions,
  ) {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-drain-'));
    const first = await repository('first', ['A1', 'A2']);
    const second = await repository('second', ['B1']);
    if (renamePhase) {
      await fs.writeFile(path.join(first.root, 'foreign.txt'), '<html>foreign source</html>');
      git(first.root, ['add', '.']);
      git(first.root, ['commit', '-q', '-m', 'tracked foreign file']);
    }
    const db = createDatabaseManager({ dbPath: path.join(directory, 'baymax.db') });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    const events: string[] = [];
    let concurrent = 0;
    let maximumConcurrent = 0;
    coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      homeLabProbe,
      adapterFactory: (phase): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        async execute(prompt, cwd) {
          const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
          expect(cwd).toBe(await fs.realpath(first.root));
          events.push(`${id}:${phase}`);
          concurrent += 1;
          maximumConcurrent = Math.max(maximumConcurrent, concurrent);
          await new Promise((resolve) => setTimeout(resolve, 15));
          concurrent -= 1;
          if (phase === foreignPhase) {
            await fs.writeFile(path.join(first.root, 'foreign.txt'), 'outside active task bundle');
          }
          if (phase === sharedDocPhase) {
            await fs.writeFile(
              path.join(first.tasks, 'index.html'),
              `<html>Unclaimed edit by ${id}</html>`,
            );
          }
          if (phase === failPhase) {
            return { exitCode: 1, stdout: '', stderr: 'harness failed', durationMs: 15 };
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
          if (phase === swapPhase) {
            await fs.rm(first.tasks, { recursive: true });
            await fs.symlink(second.tasks, first.tasks, 'dir');
            git(first.root, ['add', '-A']);
            git(first.root, ['commit', '-q', '-m', 'replace task directory']);
          }
          if (phase === renamePhase) {
            const writeups = path.join(first.root, 'docs', 'pr-writeups');
            await fs.mkdir(writeups, { recursive: true });
            await fs.rename(
              path.join(first.root, 'foreign.txt'),
              path.join(writeups, `${id}-pr-writeup.html`),
            );
            git(first.root, ['add', '-A']);
          }
          if (phase === declaredPhase) {
            const writeups = path.join(first.root, 'docs', 'pr-writeups');
            await fs.mkdir(writeups, { recursive: true });
            await fs.writeFile(
              path.join(writeups, `${id}-pr-writeup.html`),
              '<h3><span class="file">.gitignore</span></h3>',
            );
            await fs.writeFile(path.join(first.root, '.gitignore'), `${id}.log\n`);
          }
          if (phase === writeupSymlinkPhase) {
            const writeups = path.join(first.root, 'docs', 'pr-writeups');
            const external = path.join(second.root, 'external-writeup.html');
            await fs.mkdir(writeups, { recursive: true });
            await fs.writeFile(external, '<html>content from another repository</html>');
            await fs.symlink(external, path.join(writeups, `${id}-pr-writeup.html`));
          }
          if (phase === commitPhase) {
            await fs.writeFile(path.join(first.root, 'committed.txt'), 'committed by a harness');
            git(first.root, ['add', 'committed.txt']);
            git(first.root, ['commit', '-q', '-m', 'unexpected harness commit']);
          }
          if (phase === registrationPhase) {
            const projects = new ProjectStore(db.getDatabase());
            const registered = projects.listProjects().find((project) => project.path === cwd);
            expect(registered).toBeDefined();
            projects.removeProject(registered!.id);
          }
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 15 };
        },
      }),
      async finalize(taskFile, cwd) {
        expect(cwd).toBe(await fs.realpath(first.root));
        const id = path.basename(taskFile, '.html');
        events.push(`${id}:finalize`);
        await fs.writeFile(taskFile, report(id, 'Done'));
        git(first.root, ['add', '.']);
        git(first.root, ['commit', '-q', '-m', `finalize ${id}`]);
      },
    });
    daemon = createDaemonServer({
      db,
      dbPath: path.join(directory, 'baymax.db'),
      port: 0,
      multiplexer,
      haltSupervisor,
      drainCoordinator: coordinator,
    });
    await daemon.start();
    const register = async (root: string) => {
      const response = await daemon!.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: root },
      });
      expect(response.statusCode).toBe(201);
      return response.json().data.id as string;
    };
    const firstId = await register(first.root);
    const secondId = await register(second.root);
    const stage = async (projectId: string, id: string) => {
      const response = await daemon!.app.inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: [{ id, href: `${id}.html`, milestoneId: 'm1', milestoneTitle: 'M1' }],
        },
      });
      expect(response.statusCode).toBe(201);
    };
    await stage(firstId, 'A1');
    await stage(firstId, 'A2');
    await stage(secondId, 'B1');
    return {
      db,
      first,
      second,
      firstId,
      secondId,
      events,
      maximumConcurrent: () => maximumConcurrent,
    };
  }

  it.each(['refine', 'implement', 'review', 'rework'] as const)(
    'checks unavailable %s local models before a new task starts',
    async (phase) => {
      const { db, first, firstId, events } = await setup(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { fetchFn: async () => new Response(JSON.stringify({ data: [{ id: 'replacement' }] })) },
      );
      const stage = { harness: 'codex', model: 'gpt', skill: 'refine-report' };
      const pipeline = new PipelineStore(db.getDatabase()).createPipeline({
        name: 'Local preflight',
        refine: stage,
        implement: { ...stage, skill: 'implement-report' },
        review: { ...stage, skill: 'review-report' },
        rework: { ...stage, skill: 'address-report-review' },
        [phase]: {
          harness: 'homelab',
          model: 'missing-model',
          skill: phase === 'rework' ? 'address-report-review' : `${phase}-report`,
          parameters: { server: 'llm-server', endpointUrl: 'http://llm-server:8080/v1' },
        },
      });
      const queue = new QueueStore(db.getDatabase());
      const item = queue.list(firstId)[0]!;
      queue.assignPipeline(firstId, item.queueId, pipeline.id);
      await coordinator!.start(firstId);
      const result = await coordinator!.waitForCompletion();
      expect(result.state).toBe('halted');
      expect(result.message).toContain(`${phase} model "missing-model" is no longer advertised`);
      expect(events).toEqual([]);
      expect(queue.list(firstId)[0]!.pipelineSnapshot).toBeUndefined();
      expect(await fs.readFile(path.join(first.tasks, 'A1.html'), 'utf8')).toContain(
        '>Open</span>',
      );
    },
  );

  it('runs one task phase at a time and keeps the registered repository fixed', async () => {
    const { firstId, secondId, events, maximumConcurrent } = await setup();
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    expect(
      (
        await daemon!.app.inject({
          method: 'POST',
          url: `/api/projects/${firstId}/run/start`,
        })
      ).statusCode,
    ).toBe(409);
    // Selecting another project is allowed during the run (M10.2·3); the run keeps its own.
    expect(
      (await daemon!.app.inject({ method: 'POST', url: `/api/projects/${secondId}/activate` }))
        .statusCode,
    ).toBe(200);
    expect(
      (await daemon!.app.inject({ method: 'DELETE', url: `/api/queue?projectId=${firstId}` }))
        .statusCode,
    ).toBe(409);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('completed');
    expect(final.completedTasks).toBe(2);
    expect(maximumConcurrent()).toBe(1);
    expect(events).toEqual([
      'A1:refine',
      'A1:implement',
      'A1:review',
      'A1:finalize',
      'A2:refine',
      'A2:implement',
      'A2:review',
      'A2:finalize',
    ]);
    const status = await daemon!.app.inject({ method: 'GET', url: `/api/projects/${firstId}/run` });
    expect(status.json().data.state).toBe('completed');
    const other = await daemon!.app.inject({
      method: 'GET',
      url: `/api/queue?projectId=${secondId}`,
    });
    expect(other.json().data.items[0].status).toBe('Open');
  }, 15_000);

  it('rejects unsafe starts before harness work and halts on failure before the next task', async () => {
    const { first, firstId, events } = await setup('implement');
    expect(
      (
        await daemon!.app.inject({
          method: 'POST',
          url: '/api/projects/missing/run/start',
        })
      ).statusCode,
    ).toBe(404);
    git(first.root, ['checkout', '-q', '-b', 'feature']);
    expect(
      (
        await daemon!.app.inject({
          method: 'POST',
          url: `/api/projects/${firstId}/run/start`,
        })
      ).statusCode,
    ).toBe(409);
    git(first.root, ['checkout', '-q', 'main']);
    await fs.writeFile(path.join(first.root, 'foreign.txt'), 'uncommitted');
    expect(
      (
        await daemon!.app.inject({
          method: 'POST',
          url: `/api/projects/${firstId}/run/start`,
        })
      ).statusCode,
    ).toBe(409);
    expect(events).toEqual([]);
    await fs.unlink(path.join(first.root, 'foreign.txt'));
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(events).toEqual(['A1:refine', 'A1:implement']);
    expect(daemon!.haltSupervisor!.isHalted).toBe(true);
  }, 15_000);

  it('skips reports already Done and dispatches the first unfinished item', async () => {
    const { first, firstId, events } = await setup();
    await fs.writeFile(path.join(first.tasks, 'A1.html'), report('A1', 'Done'));
    git(first.root, ['add', '.']);
    git(first.root, ['commit', '-q', '-m', 'complete A1']);
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('completed');
    expect(final.completedTasks).toBe(1);
    expect(events[0]).toBe('A2:refine');
    expect(events.some((event) => event.startsWith('A1:'))).toBe(false);
  }, 15_000);

  it('rejects a task directory symlinked to a different repository', async () => {
    const { first, second, firstId, events } = await setup();
    await fs.rm(first.tasks, { recursive: true });
    await fs.symlink(second.tasks, first.tasks, 'dir');
    git(first.root, ['add', '-A']);
    git(first.root, ['commit', '-q', '-m', 'link external tasks']);
    const stage = await daemon!.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId: firstId,
        tasks: [{ id: 'B1', href: 'B1.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
      },
    });
    expect(stage.statusCode).toBe(400);
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(409);
    expect(start.json().error.message).toContain('Task directory escapes');
    expect(events).toEqual([]);
  }, 15_000);

  it("keeps a file a harness phase writes in its task's bundle, declared or not", async () => {
    const { first, firstId, events } = await setup(undefined, 'refine');
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('completed');
    expect(events).toEqual([
      'A1:refine',
      'A1:implement',
      'A1:review',
      'A1:finalize',
      'A2:refine',
      'A2:implement',
      'A2:review',
      'A2:finalize',
    ]);
    expect(git(first.root, ['log', '--format=%s', '-1', '--', 'foreign.txt']).toString()).toBe(
      'finalize A1\n',
    );
  }, 15_000);

  it("keeps a shared document each task's own phase edits in that task's bundle", async () => {
    const { first, firstId } = await setup(undefined, undefined, 'refine');
    await coordinator!.start(firstId);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('completed');
    expect(git(first.root, ['log', '--format=%s', '--', 'docs/tasks/index.html']).toString()).toBe(
      'finalize A2\nfinalize A1\ninitial\n',
    );
  }, 15_000);

  it("refuses a retry when a file changed outside the task's phases", async () => {
    const { db, first, firstId } = await setup('refine');
    await coordinator!.start(firstId);
    expect((await coordinator!.waitForCompletion()).state).toBe('halted');
    // Written while the run is halted: no phase of the task made it.
    await fs.writeFile(path.join(first.root, 'outside.txt'), 'written by hand');

    const retried = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/resolve`,
      payload: { action: 'retry' },
    });
    expect(retried.statusCode).toBe(409);
    expect(retried.json().error.message).toContain(
      'Foreign working-tree changes outside the active task bundle: outside.txt. Commit and push these files',
    );
    // Recorded for the failed refine: nothing, so nothing of it is mistaken for the task's own.
    const queueId = new QueueStore(db.getDatabase()).list(firstId)[0]!.queueId;
    expect([
      ...new ExecutionStore(db.getDatabase()).changedFilesOfQueueItem(queueId).keys(),
    ]).toEqual([]);
  }, 15_000);

  it('halts before another phase when the task directory changes to an external symlink', async () => {
    const { firstId, second, events } = await setup(undefined, undefined, undefined, 'refine');
    await fs.writeFile(path.join(second.tasks, 'A1.html'), report('A1', 'Ready'));
    git(second.root, ['add', '.']);
    git(second.root, ['commit', '-q', '-m', 'external task']);
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(final.message).toContain('Task directory escapes');
    expect(events).toEqual(['A1:refine']);
    expect(daemon!.haltSupervisor!.currentHalt?.reason).toBe('FOREIGN_GIT_CONFLICT');
  }, 15_000);

  it('halts before another phase when the selected project is removed from the registry', async () => {
    const { firstId, events } = await setup(undefined, undefined, undefined, undefined, 'refine');
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(final.message).toContain('registration changed');
    expect(events).toEqual(['A1:refine']);
    expect(daemon!.haltSupervisor!.currentHalt?.reason).toBe('FOREIGN_GIT_CONFLICT');
  }, 15_000);

  it("keeps a tracked file a phase renames away in its task's bundle", async () => {
    const { first, firstId, events } = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'refine',
    );
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    // The phase's own rename is part of its task: A1 goes on and finalizes it. (A2's refine then
    // fails in the fake, which has no foreign.txt left to rename.)
    expect(final.message).not.toContain('Foreign working-tree changes');
    expect(events.slice(0, 4)).toEqual(['A1:refine', 'A1:implement', 'A1:review', 'A1:finalize']);
    expect(git(first.root, ['log', '--format=%s', '-1', '--', 'foreign.txt']).toString()).toBe(
      'finalize A1\n',
    );
  }, 15_000);

  it('halts before finalization when the companion writeup is a symlink outside the repository', async () => {
    const { firstId, events } = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'review',
    );
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(final.message).toContain('Task document containment failed');
    expect(events).toEqual(['A1:refine', 'A1:implement', 'A1:review']);
    expect(daemon!.haltSupervisor!.currentHalt?.reason).toBe('FOREIGN_GIT_CONFLICT');
  }, 15_000);

  it('halts before the default finalize path pushes when the catalog is symlinked outside the repository', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-drain-'));
    const remote = path.join(directory, 'remote.git');
    const external = path.join(directory, 'external-catalog.html');
    await fs.mkdir(remote);
    git(remote, ['init', '-q', '--bare', '-b', 'main']);
    const root = path.join(directory, 'repo');
    const tasks = path.join(root, 'docs', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(external, '<html>catalog content from outside the repository</html>');
    await fs.symlink(external, path.join(tasks, 'index.html'));
    await fs.writeFile(path.join(tasks, 'A1.html'), report('A1', 'In Review'));
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-q', 'origin', 'main']);

    const db = createDatabaseManager({ dbPath: path.join(directory, 'baymax.db') });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    coordinator = new DrainCoordinator({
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
            '<div class="meta-row"><span><b>Status</b> <span class="badge">Approved · QA</span></span></div>',
          );
          await fs.writeFile(taskFile, report('A1', 'QA', PASSING_REVIEW));
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        },
      }),
    });
    daemon = createDaemonServer({
      db,
      dbPath: path.join(directory, 'baymax.db'),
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
    const staged = await daemon.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: [{ id: 'A1', href: 'A1.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
      },
    });
    expect(staged.statusCode).toBe(201);

    const start = await daemon.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(final.message).toContain('Task document containment failed');
    expect(daemon.haltSupervisor!.currentHalt?.reason).toBe('FOREIGN_GIT_CONFLICT');
    expect((await fs.lstat(path.join(tasks, 'index.html'))).isSymbolicLink()).toBe(true);
    const published = git(remote, ['ls-tree', 'main', 'docs/tasks/index.html']).toString();
    expect(published.startsWith('120000')).toBe(true);
    const messages = git(remote, ['log', '--format=%s', 'main']).toString().trim().split('\n');
    expect(messages).toEqual(['initial']);
  }, 15_000);

  it('accepts a declared change to a file without an extension', async () => {
    const { firstId, events } = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'implement',
    );
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.message).not.toContain('Foreign working-tree changes');
    expect(final.state).toBe('completed');
    expect(events).toContain('A1:finalize');
    expect(events).toContain('A2:finalize');
  }, 15_000);

  describe('review confidence gate before finalize', () => {
    const startAt = async (content: string) => {
      const { first, firstId, events } = await setup();
      await fs.writeFile(path.join(first.tasks, 'A1.html'), content);
      git(first.root, ['commit', '-qam', 'A1 reviewed']);
      const head = git(first.root, ['rev-parse', 'HEAD']).toString();
      const start = await daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${firstId}/run/start`,
      });
      expect(start.statusCode).toBe(202);
      const final = await coordinator!.waitForCompletion();
      return { final, events, head, first };
    };

    it.each([
      ['no review verdict', report('A1', 'QA'), 'MISSING_CONFIDENCE_SCORE'],
      [
        'an &mdash;-spelled failing review above an older pass',
        report(
          'A1',
          'QA',
          '<div class="callout callout--bad"><b>Review 2026-09-28 &mdash; confidence 80</b></div>' +
            PASSING_REVIEW,
        ),
        'REVIEW_GATE_FAILED',
      ],
      [
        'an out-of-range score',
        report(
          'A1',
          'QA',
          '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 999 — promoted to QA</b></div>',
        ),
        'INVALID_CONFIDENCE_SCORE',
      ],
      [
        'a high score that does not promote to QA',
        report('A1', 'QA', '<div class="callout"><b>Review 2026-09-28 — confidence 95</b></div>'),
        'REVIEW_GATE_FAILED',
      ],
      [
        'a latest review below 90',
        report(
          'A1',
          'QA',
          '<div class="callout callout--bad"><b>Review 2026-09-28 — confidence 85</b></div>' +
            PASSING_REVIEW,
        ),
        'REVIEW_GATE_FAILED',
      ],
    ])(
      'halts a QA report with %s before finalize and any Git mutation',
      async (_label, content, reason) => {
        const { final, events, head, first } = await startAt(content);
        expect(final.state).toBe('halted');
        expect(daemon!.haltSupervisor!.currentHalt?.reason).toBe(reason);
        expect(events).toEqual([]);
        expect(git(first.root, ['rev-parse', 'HEAD']).toString()).toBe(head);
      },
      15_000,
    );

    it('finalizes a QA report whose newest review passes', async () => {
      const content = report(
        'A1',
        'QA',
        PASSING_REVIEW +
          '<div class="callout callout--bad"><b>Review 2026-09-27 — confidence 70</b></div>',
      );
      const { events } = await startAt(content);
      expect(events[0]).toBe('A1:finalize');
    }, 15_000);

    it('halts at the rework cap after three failed review rounds', async () => {
      const failed = [70, 75, 80]
        .map(
          (n) =>
            `<div class="callout callout--bad"><b>Review 2026-09-28 — confidence ${n}</b></div>`,
        )
        .join('');
      const { final, events } = await startAt(report('A1', 'In progress', failed));
      expect(final.state).toBe('halted');
      expect(daemon!.haltSupervisor!.currentHalt?.reason).toBe('REWORK_CAP_EXCEEDED');
      expect(events).toEqual([]);
    }, 15_000);
  });
  it('halts before the next phase when a harness commits during refine', async () => {
    const { first, firstId, events } = await setup(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'refine',
    );
    const start = await daemon!.app.inject({
      method: 'POST',
      url: `/api/projects/${firstId}/run/start`,
    });
    expect(start.statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();
    expect(final.state).toBe('halted');
    expect(final.message).toContain('HEAD moved outside the active task');
    expect(daemon!.haltSupervisor!.currentHalt?.reason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
    expect(events).toEqual(['A1:refine']);
    const subjects = git(first.root, ['log', '--format=%s', 'main']).toString().trim();
    expect(subjects.split('\n')[0]).toBe('unexpected harness commit');
  }, 15_000);

  describe('finalize publishing against origin', () => {
    const hook = async (file: string, body: string) => {
      await fs.writeFile(file, `#!/bin/sh\n${body}\n`);
      await fs.chmod(file, 0o755);
    };

    async function publishing(reviewHook?: (root: string, remote: string) => void) {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-drain-'));
      const flag = path.join(directory, 'fail.flag');
      const remote = path.join(directory, 'remote.git');
      await fs.mkdir(remote);
      git(remote, ['init', '-q', '--bare', '-b', 'main']);
      const root = path.join(directory, 'repo');
      const tasks = path.join(root, 'docs', 'tasks');
      await fs.mkdir(tasks, { recursive: true });
      await fs.writeFile(
        path.join(tasks, 'index.html'),
        '<a class="task" href="A1.html"><span class="tid">A1</span><span class="badge tstatus">Ready</span></a>',
      );
      await fs.writeFile(path.join(tasks, 'A1.html'), report('A1', 'In Review'));
      git(root, ['init', '-q', '-b', 'main']);
      // The coordinator's own commits use the repository identity, not the test env.
      git(root, ['config', 'user.name', 'Test']);
      git(root, ['config', 'user.email', 'test@example.com']);
      git(root, ['add', '.']);
      git(root, ['commit', '-q', '-m', 'initial']);
      git(root, ['remote', 'add', 'origin', remote]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);

      const db = createDatabaseManager({ dbPath: path.join(directory, 'baymax.db') });
      const multiplexer = new TerminalMultiplexer();
      const haltSupervisor = new HaltSupervisor({ multiplexer });
      coordinator = new DrainCoordinator({
        db,
        multiplexer,
        haltSupervisor,
        adapterFactory: (): HarnessAdapter => ({
          kind: 'codex',
          name: 'test reviewer',
          async execute(prompt, cwd, options) {
            // As every real adapter does: the execution row starts, so the review's verdict and
            // fingerprint are recorded and finalize compares the tree with them.
            options?.onInvocation?.({ command: 'codex', args: ['exec', prompt], cwd, env: {} });
            const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
            const id = path.basename(taskFile, '.html');
            const writeups = path.join(root, 'docs', 'pr-writeups');
            await fs.mkdir(writeups, { recursive: true });
            await fs.writeFile(
              path.join(writeups, `${id}-pr-writeup.html`),
              '<div class="meta-row"><span><b>Status</b> <span class="badge">Approved · QA</span></span></div>' +
                '<h3><span class="file">src.txt</span></h3>',
            );
            await fs.writeFile(path.join(root, 'src.txt'), `${id} change\n`);
            await fs.writeFile(taskFile, report(id, 'QA', PASSING_REVIEW));
            reviewHook?.(root, remote);
            return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
          },
        }),
      });
      daemon = createDaemonServer({
        db,
        dbPath: path.join(directory, 'baymax.db'),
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
      const staged = await daemon.app.inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: [{ id: 'A1', href: 'A1.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
        },
      });
      expect(staged.statusCode).toBe(201);
      // A halted run resumes through the operator's retry; anything else starts a new run.
      const start = async () => {
        const halted = coordinator!.getStatus().state === 'halted';
        const response = await daemon!.app.inject(
          halted
            ? {
                method: 'POST',
                url: `/api/projects/${projectId}/run/resolve`,
                payload: { action: 'retry' },
              }
            : { method: 'POST', url: `/api/projects/${projectId}/run/start` },
        );
        return { response, final: await coordinator!.waitForCompletion() };
      };
      const subjects = (repo: string) =>
        git(repo, ['log', '--format=%s', 'main']).toString().trim().split('\n');
      return { root, remote, tasks, flag, start, subjects, haltSupervisor, projectId };
    }

    it('pushes the existing task commit on the next run after a push failure', async () => {
      const { root, remote, flag, start, subjects, haltSupervisor } = await publishing();
      await hook(path.join(remote, 'hooks', 'pre-receive'), `[ -f "${flag}" ] && exit 1\nexit 0`);
      await fs.writeFile(flag, '');

      const failed = await start();
      expect(failed.response.statusCode).toBe(202);
      expect(failed.final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('GIT_PUSH_FAILED');
      expect(failed.final.message).toContain('unpushed commit(s)');
      expect(subjects(remote)).toEqual(['initial']);
      const taskCommit = git(root, ['rev-parse', 'HEAD']).toString().trim();
      expect(subjects(root)).toEqual(['task: Task A1', 'initial']);

      await fs.rm(flag);
      const resumed = await start();
      expect(resumed.response.statusCode).toBe(200);
      expect(resumed.final.state).toBe('completed');
      const published = subjects(remote);
      expect(published.filter((subject) => subject.startsWith('task:'))).toEqual(['task: Task A1']);
      expect(published[0]).toMatch(/^docs\(tasks\): mark .* as done$/);
      expect(git(remote, ['rev-parse', 'main~1']).toString().trim()).toBe(taskCommit);
    }, 30_000);

    const setGitTimeouts = (projectId: string, payload: Record<string, number | null>) =>
      daemon!.app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/git-timeouts`,
        payload,
      });

    it('halts once on a slow pre-push hook, and a longer project limit lets the retry push', async () => {
      const { root, remote, start, subjects, haltSupervisor, projectId } = await publishing();
      const runs = path.join(directory!, 'pre-push-runs');
      await hook(
        path.join(root, '.git', 'hooks', 'pre-push'),
        `echo run >> "${runs}"\necho Ran 41 tests OK >&2\nsleep 2`,
      );
      expect((await setGitTimeouts(projectId, { pushTimeoutMs: 1_000 })).statusCode).toBe(200);

      const failed = await start();
      expect(failed.final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('GIT_PUSH_FAILED');
      expect(failed.final.message).toContain('git push timed out after 1 second');
      expect(failed.final.message).toContain('unpushed commit(s)');
      expect(failed.final.message).not.toContain('Ran 41 tests');
      expect((await fs.readFile(runs, 'utf8')).trim().split('\n')).toHaveLength(1);
      expect(subjects(remote)).toEqual(['initial']);

      expect((await setGitTimeouts(projectId, { pushTimeoutMs: 20_000 })).statusCode).toBe(200);
      const resumed = await start();
      expect(resumed.final.state).toBe('completed');
      expect(subjects(remote).filter((subject) => subject.startsWith('task:'))).toEqual([
        'task: Task A1',
      ]);
    }, 30_000);

    it('applies the project commit limit to the finalize commit', async () => {
      const { root, start, subjects, haltSupervisor, projectId } = await publishing();
      await hook(path.join(root, '.git', 'hooks', 'pre-commit'), 'sleep 2');
      await setGitTimeouts(projectId, { commitTimeoutMs: 1_000 });

      const failed = await start();
      expect(failed.final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('GIT_COMMIT_FAILED');
      expect(failed.final.message).toContain('git commit timed out after 1 second');
      expect(subjects(root)).toEqual(['initial']);

      await setGitTimeouts(projectId, { commitTimeoutMs: 20_000 });
      expect((await start()).final.state).toBe('completed');
    }, 30_000);

    const pushFromSecondClone = (remote: string) => {
      const clone = path.join(directory!, 'second-clone');
      execFileSync('git', ['clone', '-q', remote, clone]);
      git(clone, ['commit', '-q', '--allow-empty', '-m', 'pushed elsewhere']);
      git(clone, ['push', '-q', 'origin', 'main']);
    };

    it('finishes the Done step after the failed task push was pushed by hand', async () => {
      const { root, remote, flag, start, subjects } = await publishing();
      await hook(path.join(remote, 'hooks', 'pre-receive'), `[ -f "${flag}" ] && exit 1\nexit 0`);
      await fs.writeFile(flag, '');
      expect((await start()).final.state).toBe('halted');
      const taskCommit = git(root, ['rev-parse', 'HEAD']).toString().trim();

      await fs.rm(flag);
      git(root, ['push', '-q', 'origin', 'main']);
      const resumed = await start();
      expect(resumed.response.statusCode).toBe(200);
      expect(resumed.final.state).toBe('completed');
      const published = subjects(remote);
      expect(published.filter((subject) => subject.startsWith('task:'))).toHaveLength(1);
      expect(published[0]).toMatch(/^docs\(tasks\): mark .* as done$/);
      expect(git(remote, ['rev-parse', 'main~1']).toString().trim()).toBe(taskCommit);
    }, 30_000);

    it('clears a record whose commit was removed by hand and names it once', async () => {
      const { root, remote, flag, start } = await publishing();
      await hook(path.join(remote, 'hooks', 'pre-receive'), `[ -f "${flag}" ] && exit 1\nexit 0`);
      await fs.writeFile(flag, '');
      expect((await start()).final.state).toBe('halted');
      const taskCommit = git(root, ['rev-parse', '--short', 'HEAD']).toString().trim();

      git(root, ['reset', '-q', '--hard', 'origin/main']);
      const refused = await start();
      expect(refused.response.statusCode).toBe(409);
      expect(refused.response.json().error.message).toContain(
        `Recorded finalize commit ${taskCommit}`,
      );
      const next = await start();
      expect(next.response.statusCode).toBe(200);
    }, 30_000);

    it('refuses to start while local main is behind origin/main', async () => {
      const { remote, start } = await publishing();
      pushFromSecondClone(remote);
      const { response } = await start();
      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toContain('1 commit(s) behind origin/main');
    }, 15_000);

    it('halts finalize before committing when origin/main moved during review', async () => {
      const { root, start, subjects, haltSupervisor } = await publishing((_root, remote) =>
        pushFromSecondClone(remote),
      );
      const { final } = await start();
      expect(final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('REMOTE_DIVERGED');
      expect(subjects(root)).toEqual(['initial']);
    }, 15_000);

    it('refuses to push when an extra commit lands after the task commit', async () => {
      const { root, remote, flag, start, subjects, haltSupervisor } = await publishing();
      await hook(
        path.join(root, '.git', 'hooks', 'post-commit'),
        `if [ -f "${flag}" ]; then rm "${flag}"; git commit -q --allow-empty -m 'extra after task'; fi`,
      );
      await fs.writeFile(flag, '');
      const { final } = await start();
      expect(final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
      expect(final.message).toContain('Refusing to push');
      expect(subjects(remote)).toEqual(['initial']);
      expect(subjects(root).slice(0, 2)).toEqual(['extra after task', 'task: Task A1']);
    }, 15_000);

    it('refuses to start while local main is ahead of origin/main', async () => {
      const { root, remote, start, subjects } = await publishing();
      git(root, ['commit', '-q', '--allow-empty', '-m', 'local only']);
      const sha = git(root, ['rev-parse', '--short', 'HEAD']).toString().trim();
      const { response } = await start();
      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toContain(`unpushed commit(s) ${sha}`);
      expect(subjects(remote)).toEqual(['initial']);
    }, 15_000);

    it('halts before any push when a commit appears during review', async () => {
      const { remote, start, subjects, haltSupervisor } = await publishing((root) => {
        git(root, ['commit', '-q', '--allow-empty', '-m', 'commit during review']);
      });
      const { response, final } = await start();
      expect(response.statusCode).toBe(202);
      expect(final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
      expect(subjects(remote)).toEqual(['initial']);
    }, 15_000);

    it('resumes a recorded task commit without comparing again, though a bundle file changed during the halt (M9.2·2)', async () => {
      const { root, remote, tasks, flag, start, subjects, haltSupervisor } = await publishing();
      await hook(path.join(remote, 'hooks', 'pre-receive'), `[ -f "${flag}" ] && exit 1\nexit 0`);
      await fs.writeFile(flag, '');
      expect((await start()).final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('GIT_PUSH_FAILED');
      // During the halt a file of the task's own bundle changes, so the tree is not clean.
      await fs.appendFile(
        path.join(root, 'docs', 'pr-writeups', 'A1-pr-writeup.html'),
        '<p>note</p>',
      );

      await fs.rm(flag);
      const resumed = await start();
      // The recorded task commit is published, and the change after it is the bundle check's to
      // refuse, not a reviewed change that differs: the report stays QA.
      expect(subjects(remote)).toContain('task: Task A1');
      expect(haltSupervisor.currentHalt?.reason).toBe('FOREIGN_GIT_CONFLICT');
      expect(resumed.final.message).not.toContain('not the change that passed');
      expect(
        /<b>Status<\/b> <span class="badge[^"]*">([^<]*)/.exec(
          await fs.readFile(path.join(tasks, 'A1.html'), 'utf8'),
        )![1],
      ).toBe('QA');
    }, 30_000);

    it('leaves a task commit made without a record to finalize, which finds nothing to commit (M9.2·2)', async () => {
      const { root, remote, flag, start, projectId } = await publishing();
      await hook(path.join(remote, 'hooks', 'pre-receive'), `[ -f "${flag}" ] && exit 1\nexit 0`);
      await fs.writeFile(flag, '');
      expect((await start()).final.state).toBe('halted');
      // The task commit reaches origin by hand, and the run is abandoned with no record of it:
      // the state a stop during a long commit hook leaves.
      await fs.rm(flag);
      git(root, ['push', '-q', 'origin', 'main']);
      const aborted = await daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'abort' },
      });
      expect(aborted.statusCode).toBe(200);
      const internals = coordinator as unknown as {
        setFinalizeProgress(repositoryPath: string, progress: null): void;
      };
      internals.setFinalizeProgress(root, null);
      internals.setFinalizeProgress(await fs.realpath(root), null);

      const again = await start();
      // Finalize's own halt, as before the comparison existed, and the published report untouched.
      expect(again.final).toMatchObject({ state: 'halted', haltReason: 'NOTHING_TO_COMMIT' });
      expect(git(root, ['status', '--porcelain']).toString()).toBe('');
    }, 30_000);

    it('keeps the report in QA when the Done commit fails and retries only the Done step', async () => {
      const { root, remote, tasks, flag, start, subjects, haltSupervisor } = await publishing();
      await hook(
        path.join(root, '.git', 'hooks', 'commit-msg'),
        `[ -f "${flag}" ] && grep -q '^docs(tasks)' "$1" && exit 1\nexit 0`,
      );
      await fs.writeFile(flag, '');

      const failed = await start();
      expect(failed.final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('GIT_COMMIT_FAILED');
      expect(failed.final.message).toContain('Done edits restored');
      expect(await fs.readFile(path.join(tasks, 'A1.html'), 'utf8')).toContain('>QA<');
      expect(git(root, ['status', '--porcelain']).toString()).toBe('');
      expect(subjects(remote)).toEqual(['task: Task A1', 'initial']);

      await fs.rm(flag);
      const resumed = await start();
      expect(resumed.response.statusCode).toBe(200);
      expect(resumed.final.state).toBe('completed');
      const published = subjects(remote);
      expect(published[0]).toMatch(/^docs\(tasks\): mark .* as done$/);
      expect(published.filter((subject) => subject.startsWith('task:'))).toHaveLength(1);
    }, 30_000);

    describe('a finalize record whose task commit is published', () => {
      // A task commit on origin/main, a Done step that failed, and the record that leaves.
      const doneStepFailed = async () => {
        const context = await publishing();
        await hook(
          path.join(context.root, '.git', 'hooks', 'commit-msg'),
          `[ -f "${context.flag}" ] && grep -q '^docs(tasks)' "$1" && exit 1\nexit 0`,
        );
        await fs.writeFile(context.flag, '');
        expect((await context.start()).final.state).toBe('halted');
        expect(context.haltSupervisor.currentHalt?.reason).toBe('GIT_COMMIT_FAILED');
        expect(context.subjects(context.remote)).toEqual(['task: Task A1', 'initial']);
        await fs.rm(context.flag);
        return context;
      };

      const records = () =>
        new DrainRunStore(daemon!.db.getDatabase())
          .listFinalizeProgress()
          .map((row) => row.progress);

      const markDoneByHand = async (root: string, tasks: string) => {
        await fs.writeFile(path.join(tasks, 'A1.html'), report('A1', 'Done', PASSING_REVIEW));
        git(root, ['add', '.']);
        git(root, ['commit', '-q', '-m', 'mark A1 done by hand']);
      };

      // A second task in the queue, published, so it can reach finalize behind A1's record.
      const stageSecondTask = async (root: string, tasks: string, projectId: string) => {
        await fs.writeFile(path.join(tasks, 'A2.html'), report('A2', 'In Review'));
        await fs.appendFile(
          path.join(tasks, 'index.html'),
          '<a class="task" href="A2.html"><span class="tid">A2</span><span class="badge tstatus">Ready</span></a>',
        );
        git(root, ['add', '.']);
        git(root, ['commit', '-q', '-m', 'add A2']);
        git(root, ['push', '-q', 'origin', 'main']);
        const staged = await daemon!.app.inject({
          method: 'POST',
          url: '/api/queue/stage',
          payload: {
            projectId,
            tasks: [{ id: 'A2', href: 'A2.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
          },
        });
        expect(staged.statusCode).toBe(201);
      };

      it('is cleared when the report is already Done at HEAD, so the next task finalizes', async () => {
        const { root, remote, tasks, start, subjects, projectId } = await doneStepFailed();
        expect(records()).toHaveLength(1);

        await markDoneByHand(root, tasks);
        git(root, ['push', '-q', 'origin', 'main']);
        await stageSecondTask(root, tasks, projectId);
        const resumed = await start();

        expect(resumed.response.statusCode).toBe(200);
        expect(resumed.final.state).toBe('completed');
        expect(records()).toEqual([]);
        const published = subjects(remote);
        expect(published).toContain('task: Task A2');
        // A1 is not published a second time, and its Done step is not repeated.
        expect(published.filter((subject) => subject === 'task: Task A1')).toHaveLength(1);
        expect(published.filter((subject) => subject === 'mark A1 done by hand')).toHaveLength(1);
        expect(published.filter((subject) => subject.startsWith('docs(tasks)'))).toHaveLength(1);
      }, 30_000);

      it('is cleared when a task commit recorded as unpushed and its Done both went by hand', async () => {
        const { root, remote, tasks, flag, start, subjects } = await publishing();
        await hook(path.join(remote, 'hooks', 'pre-receive'), `[ -f "${flag}" ] && exit 1\nexit 0`);
        await fs.writeFile(flag, '');
        expect((await start()).final.state).toBe('halted');
        expect(records()).toMatchObject([{ taskPushed: false }]);

        await fs.rm(flag);
        await markDoneByHand(root, tasks);
        git(root, ['push', '-q', 'origin', 'main']);
        const resumed = await start();

        expect(resumed.response.statusCode).toBe(200);
        expect(resumed.final.state).toBe('completed');
        expect(records()).toEqual([]);
        expect(subjects(remote).filter((subject) => subject.startsWith('docs(tasks)'))).toEqual([]);
      }, 30_000);

      it('is kept while the report is Done only in the working tree, and the Done step is retried', async () => {
        const { root, remote, tasks, start, subjects } = await doneStepFailed();
        const reportFile = path.join(tasks, 'A1.html');
        const internals = coordinator as unknown as {
          reconcileFinalizeProgress(repositoryPath: string): Promise<void>;
        };

        const committed = await fs.readFile(reportFile, 'utf8');
        expect(readStatusBadge(committed)).toBe('QA');
        await internals.reconcileFinalizeProgress(await fs.realpath(root));
        expect(records()).toHaveLength(1);

        await fs.writeFile(reportFile, report('A1', 'Done', PASSING_REVIEW));
        await internals.reconcileFinalizeProgress(await fs.realpath(root));
        expect(records()).toHaveLength(1);
        await fs.writeFile(reportFile, committed);

        const resumed = await start();
        expect(resumed.response.statusCode).toBe(200);
        expect(resumed.final.state).toBe('completed');
        expect(records()).toEqual([]);
        const published = subjects(remote);
        expect(published[0]).toMatch(/^docs\(tasks\): mark .* as done$/);
        expect(published.filter((subject) => subject.startsWith('task:'))).toHaveLength(1);
      }, 30_000);

      it('still halts another task at finalize while the report is not Done', async () => {
        const { root, remote, tasks, subjects, haltSupervisor, projectId } = await doneStepFailed();
        await stageSecondTask(root, tasks, projectId);
        const skipped = await daemon!.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/run/resolve`,
          payload: { action: 'skip' },
        });
        expect(skipped.statusCode).toBe(200);

        const final = await coordinator!.waitForCompletion();
        expect(final.state).toBe('halted');
        expect(haltSupervisor.currentHalt?.reason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
        expect(final.message).toContain('Unfinished finalize commits belong to another task');
        expect(final.message).toContain('A1.html');
        expect(records()).toHaveLength(1);
        expect(subjects(remote)).not.toContain('task: Task A2');
      }, 30_000);

      it('does not let a Done commit made by hand but not pushed through', async () => {
        const { root, remote, tasks, start, subjects } = await doneStepFailed();
        await markDoneByHand(root, tasks);
        const sha = git(root, ['rev-parse', '--short', 'HEAD']).toString().trim();

        const refused = await start();

        expect(refused.response.statusCode).toBe(409);
        expect(refused.response.json().error.message).toContain(`unpushed commit(s) ${sha}`);
        expect(subjects(remote)).not.toContain('mark A1 done by hand');
      }, 30_000);
    });

    it('pushes a Done commit whose push failed on the next run', async () => {
      const { root, remote, tasks, flag, start, subjects, haltSupervisor } = await publishing();
      await hook(
        path.join(remote, 'hooks', 'pre-receive'),
        `while read old new ref; do\n  if [ -f "${flag}" ] && git log -1 --format=%s "$new" | grep -q '^docs(tasks)'; then exit 1; fi\ndone\nexit 0`,
      );
      await fs.writeFile(flag, '');

      const failed = await start();
      expect(failed.final.state).toBe('halted');
      expect(haltSupervisor.currentHalt?.reason).toBe('GIT_PUSH_FAILED');
      expect(await fs.readFile(path.join(tasks, 'A1.html'), 'utf8')).toContain('>Done<');
      expect(subjects(remote)).toEqual(['task: Task A1', 'initial']);

      await fs.rm(flag);
      const resumed = await start();
      expect(resumed.response.statusCode).toBe(200);
      expect(resumed.final.state).toBe('completed');
      expect(subjects(remote)[0]).toMatch(/^docs\(tasks\): mark .* as done$/);
      expect(git(root, ['rev-parse', 'HEAD']).toString()).toBe(
        git(remote, ['rev-parse', 'main']).toString(),
      );
    }, 30_000);
  });
});
