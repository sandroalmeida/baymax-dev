import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PipelineStore } from '../src/db/pipelines.js';
import { QueueStore } from '../src/db/queue.js';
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

describe('agent capacity shared across concurrent runs (M10.3·5)', () => {
  let directory: string | undefined;
  const daemons: Array<ReturnType<typeof createDaemonServer>> = [];
  const releases: Array<() => void> = [];

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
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

  /**
   * Two projects, A1 and B1, on one daemon whose phases run on test harnesses. A task's refine
   * waits while it is held; a task in `fail` fails its refine with that text. Every phase is
   * recorded as it starts and ends, with the most that ran at once.
   */
  async function world(options: { homeLab: boolean; fail?: Record<string, string> }) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-capacity-')));
    const rootA = await repository('repo-a', 'A1');
    const rootB = await repository('repo-b', 'B1');
    const events: string[] = [];
    let running = 0;
    let mostAtOnce = 0;
    const gates = new Map<string, { entered: () => void; released: Promise<void> }>();
    const coordinatorOptions: Partial<DrainCoordinatorOptions> = {
      skillAlignment: null,
      adapterFactory: (phase): HarnessAdapter => ({
        kind: 'opencode',
        name: 'test harness',
        async execute(prompt) {
          const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
          events.push(`${id}:${phase}:start`);
          running += 1;
          mostAtOnce = Math.max(mostAtOnce, running);
          try {
            const failure = options.fail?.[id];
            if (failure && phase === 'refine') {
              return { exitCode: 1, stdout: '', stderr: failure, durationMs: 1 };
            }
            const gate = gates.get(id);
            if (phase === 'refine' && gate) {
              gate.entered();
              await gate.released;
            }
            const next = NEXT[phase] ?? 'QA';
            await fs.writeFile(taskFile, report(id, next, next === 'QA' ? PASSING_REVIEW : ''));
            return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
          } finally {
            running -= 1;
            events.push(`${id}:${phase}:end`);
          }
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
      dbPath: path.join(directory, 'baymax.db'),
      port: 0,
      skillAlignment: {
        homeDir: path.join(directory, 'agents-home'),
        backupDir: path.join(directory, 'skill-backups'),
      },
      coordinatorOptions,
    });
    daemons.push(daemon);
    await daemon.start();
    const api = daemon.app;
    const db = api.db!.getDatabase();
    new SettingsStore(db).setMaxRunningProjects(2);
    const register = async (root: string) =>
      (await api.inject({ method: 'POST', url: '/api/projects', payload: { path: root } })).json()
        .data.id as string;
    const a = await register(rootA);
    const b = await register(rootB);
    // Every stage of both projects' pipeline on the same home-lab server.
    const stage = (skill: string) =>
      options.homeLab
        ? {
            harness: 'homelab',
            model: 'local-model',
            skill,
            parameters: { server: 'llm-server', endpointUrl: 'http://llm-server:8080/v1' },
          }
        : { harness: 'codex', model: 'gpt', skill };
    const pipeline = new PipelineStore(db).createPipeline({
      name: 'Shared server',
      refine: stage('refine-report'),
      implement: stage('implement-report'),
      review: stage('review-report'),
      rework: stage('address-report-review'),
    });
    const queue = new QueueStore(db);
    for (const [projectId, id] of [
      [a, 'A1'],
      [b, 'B1'],
    ] as const) {
      const staged = await api.inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: [{ id, href: `${id}.html`, milestoneId: 'm1', milestoneTitle: 'M1' }],
        },
      });
      expect(staged.statusCode, staged.body).toBe(201);
      queue.assignPipeline(projectId, queue.list(projectId)[0]!.queueId, pipeline.id);
    }
    const hold = (id: string) => {
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      gates.set(id, { entered, released });
      releases.push(release);
      return { entered: enteredPromise, release };
    };
    const start = async (projectId: string) => {
      const response = await api.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(response.statusCode, response.body).toBe(202);
    };
    const run = async (projectId: string) =>
      (await api.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })).json().data as {
        state: string;
        waitingFor?: string | null;
        haltReason?: string | null;
        message: string | null;
        completedTasks: number;
      };
    const until = async (read: () => Promise<boolean> | boolean) => {
      for (let attempt = 0; attempt < 500 && !(await read()); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await read()).toBe(true);
    };
    const done = (projectId: string) => api.runManager!.runOf(projectId)!.waitForCompletion();
    return {
      api,
      a,
      b,
      events,
      mostAtOnce: () => mostAtOnce,
      hold,
      start,
      run,
      until,
      done,
    };
  }

  it('makes the second phase on a one-phase server wait, and says so in its run status', async () => {
    const w = await world({ homeLab: true });
    const gate = w.hold('A1');
    await w.start(w.a);
    await gate.entered;
    await w.start(w.b);

    // B's refine waits for A's slot: its run status names the server, and it has not started.
    await w.until(async () => Boolean((await w.run(w.b)).waitingFor));
    const waiting = await w.run(w.b);
    expect(waiting.state).toBe('running');
    expect(waiting.waitingFor).toBe(
      'Waiting for a free slot on home-lab server "llm-server" (1 of 1 in use)',
    );
    expect(w.events).not.toContain('B1:refine:start');
    expect((await w.run(w.a)).waitingFor).toBeNull();

    gate.release();
    await Promise.all([w.done(w.a), w.done(w.b)]);
    expect((await w.run(w.a)).state).toBe('completed');
    expect((await w.run(w.b)).state).toBe('completed');
    expect((await w.run(w.b)).waitingFor).toBeNull();
    // B's refine began only after A's ended, and no two home-lab phases ever overlapped.
    expect(w.events.indexOf('B1:refine:start')).toBeGreaterThan(w.events.indexOf('A1:refine:end'));
    expect(w.mostAtOnce()).toBe(1);
  }, 30_000);

  it('runs two phases at once on a server set to two', async () => {
    const w = await world({ homeLab: true });
    const saved = await w.api.inject({
      method: 'PUT',
      url: '/api/homelab/servers/llm-server',
      payload: { name: 'llm-server', url: 'http://llm-server:8080/v1', maxConcurrentPhases: 2 },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().data.maxConcurrentPhases).toBe(2);
    const gateA = w.hold('A1');
    const gateB = w.hold('B1');
    await w.start(w.a);
    await w.start(w.b);
    await Promise.all([gateA.entered, gateB.entered]);
    expect(w.mostAtOnce()).toBe(2);
    expect((await w.run(w.b)).waitingFor).toBeNull();
    gateA.release();
    gateB.release();
    await Promise.all([w.done(w.a), w.done(w.b)]);
    expect((await w.run(w.a)).state).toBe('completed');
    expect((await w.run(w.b)).state).toBe('completed');
  }, 30_000);

  it('ends the wait of a run that is aborted, and its phase never starts', async () => {
    const w = await world({ homeLab: true });
    const gate = w.hold('A1');
    await w.start(w.a);
    await gate.entered;
    await w.start(w.b);
    await w.until(async () => Boolean((await w.run(w.b)).waitingFor));

    const aborted = await w.api.inject({
      method: 'POST',
      url: `/api/projects/${w.b}/run/resolve`,
      payload: { action: 'abort', note: 'not waiting' },
    });
    expect(aborted.statusCode, aborted.body).toBe(200);
    expect((await w.run(w.b)).state).toBe('aborted');
    expect((await w.run(w.b)).waitingFor).toBeNull();
    expect(w.events).not.toContain('B1:refine:start');

    gate.release();
    await w.done(w.a);
    expect((await w.run(w.a)).state).toBe('completed');
    expect(w.events).not.toContain('B1:refine:start');
  }, 30_000);

  it('halts only the run whose account reached a usage limit, naming the limit', async () => {
    const w = await world({
      homeLab: false,
      fail: { B1: 'Claude AI usage limit reached. Your limit will reset at 3pm.' },
    });
    const gate = w.hold('A1');
    await w.start(w.a);
    await gate.entered;
    await w.start(w.b);
    await w.until(async () => (await w.run(w.b)).state === 'halted');

    const halted = await w.run(w.b);
    expect(halted.haltReason).toBe('USAGE_LIMIT_REACHED');
    expect(halted.message).toBe(
      'The codex account reached a usage limit: Claude AI usage limit reached. Your limit will reset at 3pm.',
    );
    const halt = (
      await w.api.inject({ method: 'GET', url: `/api/projects/${w.b}/run/halt` })
    ).json().data;
    expect(halt.currentHalt).toMatchObject({ reason: 'USAGE_LIMIT_REACHED', taskId: 'B1' });
    // A's run goes on.
    expect((await w.run(w.a)).state).toBe('running');

    gate.release();
    await w.done(w.a);
    expect((await w.run(w.a)).state).toBe('completed');
    expect((await w.run(w.b)).state).toBe('halted');
  }, 30_000);
});
