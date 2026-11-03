import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  HarnessModelStore,
  PipelineStore,
  QueueStore,
} from '../src/db/index.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { DrainStateMachine } from '../src/orchestrator/stateMachine.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import type { HarnessCompatibilityChecker } from '../src/supervisor/compatibility.js';
import type { HarnessAdapter, HarnessExecutionResult } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}<h2>Summary</h2><p>Body</p></body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-30 — confidence 95 — promoted to QA</b></div>';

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

type Daemon = ReturnType<typeof createDaemonServer>;
type Harness = (context: {
  phase: string;
  id: string;
  taskFile: string;
  prompt: string;
}) => Promise<HarnessExecutionResult | void>;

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

describe('pipeline snapshot per task (M7.1·2)', () => {
  let directory: string | undefined;
  const daemons: Daemon[] = [];

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
      await daemon.drainCoordinator?.waitForCompletion();
      await daemon.stop();
    }
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function repository(tasks: Record<string, string>) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-snapshot-')));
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
    return { root, dbPath: path.join(directory, 'baymax.db') };
  }

  /** Records `<task>:<phase>:<model>` for every harness run, so the model each phase used shows. */
  async function daemonFor(
    dbPath: string,
    root: string,
    harness: Harness,
    events: string[],
    compatibility?: HarnessCompatibilityChecker,
  ) {
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    // The `phase:model` of every task:stage_start frame, as the cockpit receives it.
    const stageStarts: string[] = [];
    const broadcast = multiplexer.broadcast.bind(multiplexer);
    multiplexer.broadcast = ((frame: Parameters<typeof broadcast>[0]) => {
      if (frame.type === 'task:stage_start') {
        const data = frame.data as { phase: string; model?: string };
        stageStarts.push(`${data.phase}:${data.model}`);
      }
      return broadcast(frame);
    }) as typeof multiplexer.broadcast;
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    const coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      ...(compatibility ? { compatibility } : {}),
      adapterFactory: (phase, stage): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        async execute(prompt) {
          const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
          const id = path.basename(taskFile, '.html');
          events.push(`${id}:${phase}:${stage.model}`);
          const result = await harness({ phase, id, taskFile, prompt });
          if (result) return result;
          await advance(phase, id, taskFile, root);
          return OK;
        },
      }),
      async finalize(taskFile) {
        const id = path.basename(taskFile, '.html');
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
    return { daemon, coordinator, stageStarts };
  }

  async function registerAndStage(daemon: Daemon, root: string, ids: string[]) {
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

  const defaultPipeline = (daemon: Daemon) =>
    new PipelineStore(daemon.db.getDatabase()).getDefaultPipeline()!;
  const editReviewModel = (daemon: Daemon, pipelineId: string, model: string) => {
    // The catalog rule: a stage may only name a model the catalog knows.
    const pipeline = new PipelineStore(daemon.db.getDatabase()).getPipeline(pipelineId)!;
    new HarnessModelStore(daemon.db.getDatabase()).ensureRegistered(pipeline.review.harness, model);
    return daemon.app.inject({
      method: 'PUT',
      url: `/api/pipelines/${pipelineId}`,
      payload: { review: { model } },
    });
  };
  const startQueue = (daemon: Daemon, projectId: string) =>
    daemon.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
  const reviewLedgerModels = (daemon: Daemon) =>
    (
      daemon.db
        .getDatabase()
        .prepare("SELECT model FROM cost_ledger WHERE phase = 'review' ORDER BY recorded_at, rowid")
        .all() as { model: string }[]
    ).map((row) => row.model);
  const retry = (daemon: Daemon, projectId: string, taskId: string) =>
    daemon.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'retry', taskId },
    });

  it('keeps a running task on its snapshot while the next task picks up the edit', async () => {
    const { root, dbPath } = await repository({
      A1: report('A1', 'Open'),
      A2: report('A2', 'Open'),
    });
    const events: string[] = [];
    let edit: Promise<number> | undefined;
    let pipelineId = '';
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id }) => {
        if (id === 'A1' && phase === 'implement') {
          edit = editReviewModel(daemons[0]!, pipelineId, 'review-v2').then((r) => r.statusCode);
          await edit;
        }
      },
      events,
    );
    const original = defaultPipeline(daemon);
    pipelineId = original.id;
    const projectId = await registerAndStage(daemon, root, ['A1', 'A2']);

    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('completed');

    expect(await edit).toBe(200);
    expect(events).toContain(`A1:review:${original.review.model}`);
    expect(events).not.toContain('A1:review:review-v2');
    expect(events).toContain('A2:review:review-v2');
    const ledger = daemon.db
      .getDatabase()
      .prepare("SELECT task_file, model FROM cost_ledger WHERE phase = 'review' ORDER BY task_file")
      .all() as { task_file: string; model: string }[];
    expect(ledger).toEqual([
      { task_file: 'docs/tasks/A1.html', model: original.review.model },
      { task_file: 'docs/tasks/A2.html', model: 'review-v2' },
    ]);
    const [a1, a2] = new QueueStore(daemon.db.getDatabase()).list(projectId);
    expect(a1?.pipelineSnapshot?.review.model).toBe(original.review.model);
    expect(a2?.pipelineSnapshot?.review.model).toBe('review-v2');
  }, 20_000);

  it('runs and preflights a started task on its snapshot, and an unstarted one on the live pipeline', async () => {
    const { root, dbPath } = await repository({
      A1: report('A1', 'Open'),
      A2: report('A2', 'Open'),
    });
    const events: string[] = [];
    const checked: string[] = [];
    const compatibility = {
      async checkPipelines(pipelines: { review: { model: string } }[]) {
        checked.push(...pipelines.map((pipeline) => pipeline.review.model));
        return [];
      },
    } as unknown as HarnessCompatibilityChecker;
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async () => {},
      events,
      compatibility,
    );
    const live = defaultPipeline(daemon);
    const projectId = await registerAndStage(daemon, root, ['A1', 'A2']);
    // A1 already started on an earlier version of the pipeline.
    const queue = new QueueStore(daemon.db.getDatabase());
    const [a1] = queue.list(projectId);
    queue.snapshotPipeline(a1!.queueId, {
      ...live,
      review: { ...live.review, model: 'review-v1' },
    });

    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('completed');

    expect(checked.sort()).toEqual([live.review.model, 'review-v1'].sort());
    expect(events).toContain('A1:review:review-v1');
    expect(events).toContain(`A2:review:${live.review.model}`);
  }, 20_000);

  it('resumes a halted task on its snapshot after an edit, across a daemon restart', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    let failReview = true;
    const failFirstReview: Harness = async ({ phase }) => {
      if (phase === 'review' && failReview) {
        failReview = false;
        return FAILED;
      }
    };
    const first = await daemonFor(dbPath, root, failFirstReview, events);
    const original = defaultPipeline(first.daemon);
    const projectId = await registerAndStage(first.daemon, root, ['A1']);
    expect((await startQueue(first.daemon, projectId)).statusCode).toBe(202);
    expect((await first.coordinator.waitForCompletion()).state).toBe('halted');

    expect((await editReviewModel(first.daemon, original.id, 'review-v2')).statusCode).toBe(200);
    await first.daemon.stop();
    daemons.splice(0);

    const second = await daemonFor(dbPath, root, failFirstReview, events);
    expect((await retry(second.daemon, projectId, 'A1')).statusCode).toBe(200);
    expect((await second.coordinator.waitForCompletion()).state).toBe('completed');

    expect(events).toEqual([
      `A1:implement:${original.implement.model}`,
      `A1:review:${original.review.model}`,
      `A1:review:${original.review.model}`,
    ]);
    expect(second.stageStarts.filter((start) => start.startsWith('review:'))).toEqual([
      `review:${original.review.model}`,
    ]);
    expect(reviewLedgerModels(second.daemon)).toEqual([
      original.review.model,
      original.review.model,
    ]);
  }, 20_000);

  it('resumes a halted task on its snapshot after an edit in the same daemon', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    let failReview = true;
    const { daemon, coordinator, stageStarts } = await daemonFor(
      dbPath,
      root,
      async ({ phase }) => {
        if (phase === 'review' && failReview) {
          failReview = false;
          return FAILED;
        }
      },
      events,
    );
    const original = defaultPipeline(daemon);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');

    expect((await editReviewModel(daemon, original.id, 'review-v2')).statusCode).toBe(200);
    expect((await retry(daemon, projectId, 'A1')).statusCode).toBe(200);
    expect((await coordinator.waitForCompletion()).state).toBe('completed');

    expect(events.at(-1)).toBe(`A1:review:${original.review.model}`);
    expect(stageStarts.filter((start) => start.startsWith('review:'))).toEqual([
      `review:${original.review.model}`,
      `review:${original.review.model}`,
    ]);
    expect(reviewLedgerModels(daemon)).toEqual([original.review.model, original.review.model]);
  }, 20_000);

  it('drops the snapshot when the task is reassigned to another pipeline', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    let failReview = true;
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase }) => {
        if (phase === 'review' && failReview) {
          failReview = false;
          return FAILED;
        }
      },
      events,
    );
    const original = defaultPipeline(daemon);
    const projectId = await registerAndStage(daemon, root, ['A1']);
    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');

    const cloned = await daemon.app.inject({
      method: 'POST',
      url: `/api/pipelines/${original.id}/clone`,
      payload: { name: 'Other reviewer' },
    });
    const otherId = cloned.json().data.id as string;
    expect((await editReviewModel(daemon, otherId, 'review-other')).statusCode).toBe(200);
    const queue = new QueueStore(daemon.db.getDatabase());
    const [item] = queue.list(projectId);
    expect(item?.pipelineSnapshot).toBeDefined();
    const reassigned = await daemon.app.inject({
      method: 'PUT',
      url: `/api/queue/${item!.queueId}/pipeline`,
      payload: { projectId, pipelineId: otherId },
    });
    expect(reassigned.statusCode).toBe(200);
    expect(queue.list(projectId)[0]?.pipelineSnapshot).toBeUndefined();

    expect((await retry(daemon, projectId, 'A1')).statusCode).toBe(200);
    expect((await coordinator.waitForCompletion()).state).toBe('completed');

    expect(events.at(-1)).toBe('A1:review:review-other');
    expect(queue.list(projectId)[0]?.pipelineSnapshot?.id).toBe(otherId);
  }, 20_000);

  /** Every review fails (a new failed round on top); every rework returns the report to review. */
  const failingReviews: Harness = async ({ phase, id, taskFile }) => {
    if (phase !== 'review' && phase !== 'rework') return;
    const previous = await fs.readFile(taskFile, 'utf8');
    const rounds = (previous.match(/callout--bad/g) ?? []).length;
    const callouts = Array.from(
      { length: phase === 'review' ? rounds + 1 : rounds },
      () => '<div class="callout callout--bad"><b>Review 2026-09-30 — confidence 70</b></div>',
    ).join('');
    await fs.writeFile(
      taskFile,
      report(id, phase === 'review' ? 'In progress' : 'In Review', callouts),
    );
    return OK;
  };
  const setRounds = (daemon: Daemon, pipelineId: string, maxReviewRounds: number) =>
    daemon.app.inject({
      method: 'PUT',
      url: `/api/pipelines/${pipelineId}`,
      payload: { maxReviewRounds },
    });
  const phases = (events: string[]) =>
    events.map((event) => event.split(':').slice(0, 2).join(':'));

  it('review round limit 1: halts after the first failed review with no rework', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(dbPath, root, failingReviews, events);
    expect((await setRounds(daemon, defaultPipeline(daemon).id, 1)).statusCode).toBe(200);
    const projectId = await registerAndStage(daemon, root, ['A1']);

    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');

    expect(phases(events)).toEqual(['A1:implement', 'A1:review']);
    const halt = daemon.haltSupervisor!.currentHalt!;
    expect(halt.reason).toBe('REWORK_CAP_EXCEEDED');
    expect(halt.message).toContain('(1/1 failed review rounds)');
    expect(halt).toMatchObject({ failedRounds: 1, maxReworkRounds: 1 });
    const status = await daemon.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/run/halt`,
    });
    expect(status.json().data.currentHalt).toMatchObject({ failedRounds: 1, maxReworkRounds: 1 });

    // Raising the live pipeline does not reach the capped task: a retry halts again, now on the
    // coordinator's own decision, with the snapshot's counts.
    expect((await setRounds(daemon, defaultPipeline(daemon).id, 7)).statusCode).toBe(200);
    expect((await retry(daemon, projectId, 'A1')).statusCode).toBe(200);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');
    expect(phases(events)).toEqual(['A1:implement', 'A1:review']);
    expect(daemon.haltSupervisor!.currentHalt).toMatchObject({
      reason: 'REWORK_CAP_EXCEEDED',
      failedRounds: 1,
      maxReworkRounds: 1,
    });
  }, 20_000);

  it('review round limit 5: reworks past the old limit of 3 and halts on the 5th failed review, even when lowered mid-rework', async () => {
    const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
    const events: string[] = [];
    let lowered: number | undefined;
    let pipelineId = '';
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async (context) => {
        // The task started with 5; lowering the pipeline to 1 now must not change its limit.
        if (context.phase === 'rework' && lowered === undefined) {
          lowered = (await setRounds(daemons[0]!, pipelineId, 1)).statusCode;
        }
        return failingReviews(context);
      },
      events,
    );
    pipelineId = defaultPipeline(daemon).id;
    expect((await setRounds(daemon, pipelineId, 5)).statusCode).toBe(200);
    const projectId = await registerAndStage(daemon, root, ['A1']);

    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    expect((await coordinator.waitForCompletion()).state).toBe('halted');

    expect(lowered).toBe(200);
    expect(phases(events)).toEqual([
      'A1:implement',
      'A1:review',
      'A1:rework',
      'A1:review',
      'A1:rework',
      'A1:review',
      'A1:rework',
      'A1:review',
      'A1:rework',
      'A1:review',
    ]);
    const halt = daemon.haltSupervisor!.currentHalt!;
    expect(halt.reason).toBe('REWORK_CAP_EXCEEDED');
    expect(halt.message).toContain('(5/5 failed review rounds)');
    expect(halt).toMatchObject({ failedRounds: 5, maxReworkRounds: 5 });
  }, 30_000);

  describe('one more round at the review round limit', () => {
    const resolve = (daemon: Daemon, projectId: string, payload: object) =>
      daemon.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload,
      });

    it('reworks and reviews once more per grant, as often as granted, without touching the pipeline', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
      const events: string[] = [];
      const reworkPrompts: string[] = [];
      let passNextReview = false;
      const { daemon, coordinator } = await daemonFor(
        dbPath,
        root,
        async (context) => {
          if (context.phase === 'rework') reworkPrompts.push(context.prompt);
          if (context.phase === 'review' && passNextReview) return;
          return failingReviews(context);
        },
        events,
      );
      const pipeline = defaultPipeline(daemon);
      expect((await setRounds(daemon, pipeline.id, 1)).statusCode).toBe(200);
      const projectId = await registerAndStage(daemon, root, ['A1']);
      expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
      expect((await coordinator.waitForCompletion()).state).toBe('halted');
      expect(daemon.haltSupervisor!.currentHalt).toMatchObject({
        reason: 'REWORK_CAP_EXCEEDED',
        failedRounds: 1,
        maxReworkRounds: 1,
      });

      // The first grant: one rework with the note, one review, which fails and halts at 2/2.
      const granted = await resolve(daemon, projectId, {
        action: 'extra_round',
        taskId: 'A1',
        note: 'Fix the stale responses first',
      });
      expect(granted.statusCode, granted.body).toBe(200);
      expect((await coordinator.waitForCompletion()).state).toBe('halted');
      expect(phases(events)).toEqual(['A1:implement', 'A1:review', 'A1:rework', 'A1:review']);
      expect(reworkPrompts).toHaveLength(1);
      expect(reworkPrompts[0]).toContain('Fix the stale responses first');
      expect(daemon.haltSupervisor!.currentHalt).toMatchObject({
        reason: 'REWORK_CAP_EXCEEDED',
        failedRounds: 2,
        maxReworkRounds: 2,
      });

      // Granted again, and this time the review passes: the task finishes.
      passNextReview = true;
      expect((await resolve(daemon, projectId, { action: 'extra_round' })).statusCode).toBe(200);
      expect((await coordinator.waitForCompletion()).state).toBe('completed');
      expect(phases(events).slice(4)).toEqual(['A1:rework', 'A1:review']);
      // A note is for the round it was given with only.
      expect(reworkPrompts[1]).not.toContain('Fix the stale responses first');

      const queue = new QueueStore(daemon.db.getDatabase());
      const [item] = queue.list(projectId);
      expect(queue.extraReviewRounds(item!.queueId)).toBe(2);
      expect(item!.pipelineSnapshot?.maxReviewRounds).toBe(1);
      expect(defaultPipeline(daemon).maxReviewRounds).toBe(1);
    }, 30_000);

    it('keeps a grant across a daemon restart and grants enough when the report shows more rounds', async () => {
      // Three failed rounds in the report against a limit of 3, then a restart before the grant.
      const threeFailed = Array.from(
        { length: 3 },
        () => '<div class="callout callout--bad"><b>Review 2026-09-30 — confidence 70</b></div>',
      ).join('');
      const { root, dbPath } = await repository({
        A1: report('A1', 'In progress', threeFailed),
      });
      const events: string[] = [];
      const first = await daemonFor(dbPath, root, failingReviews, events);
      const projectId = await registerAndStage(first.daemon, root, ['A1']);
      expect((await startQueue(first.daemon, projectId)).statusCode).toBe(202);
      expect((await first.coordinator.waitForCompletion()).state).toBe('halted');
      expect(first.daemon.haltSupervisor!.currentHalt).toMatchObject({
        reason: 'REWORK_CAP_EXCEEDED',
        failedRounds: 3,
        maxReworkRounds: 3,
      });
      expect(events).toEqual([]);
      await first.daemon.stop();
      daemons.splice(0);

      const second = await daemonFor(dbPath, root, failingReviews, events);
      expect((await resolve(second.daemon, projectId, { action: 'extra_round' })).statusCode).toBe(
        200,
      );
      expect((await second.coordinator.waitForCompletion()).state).toBe('halted');
      expect(phases(events)).toEqual(['A1:rework', 'A1:review']);
      expect(second.daemon.haltSupervisor!.currentHalt).toMatchObject({
        reason: 'REWORK_CAP_EXCEEDED',
        failedRounds: 4,
        maxReworkRounds: 4,
      });
    }, 30_000);

    it('is refused for any other halt, and the halt stays', async () => {
      const { root, dbPath } = await repository({ A1: report('A1', 'Ready') });
      const events: string[] = [];
      const { daemon, coordinator } = await daemonFor(
        dbPath,
        root,
        async ({ phase }) => (phase === 'review' ? FAILED : undefined),
        events,
      );
      const projectId = await registerAndStage(daemon, root, ['A1']);
      expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
      expect((await coordinator.waitForCompletion()).state).toBe('halted');
      const halt = daemon.haltSupervisor!.currentHalt!;
      expect(halt.reason).not.toBe('REWORK_CAP_EXCEEDED');

      const refused = await resolve(daemon, projectId, { action: 'extra_round' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toContain('REWORK_CAP_EXCEEDED');
      expect(daemon.haltSupervisor!.currentHalt).toMatchObject({ reason: halt.reason });
      const [item] = new QueueStore(daemon.db.getDatabase()).list(projectId);
      expect(new QueueStore(daemon.db.getDatabase()).extraReviewRounds(item!.queueId)).toBe(0);
    }, 20_000);
  });

  it('archiving a pipeline mid-run removes its waiting task and the drain carries on (M7.3·2)', async () => {
    const { root, dbPath } = await repository({
      A1: report('A1', 'Open'),
      A2: report('A2', 'Open'),
    });
    const events: string[] = [];
    let archived: { statusCode: number; removedTasks?: number } | undefined;
    let pipelineId = '';
    const { daemon, coordinator } = await daemonFor(
      dbPath,
      root,
      async ({ phase, id }) => {
        if (id === 'A1' && phase === 'implement' && !archived) {
          const res = await daemons[0]!.app.inject({
            method: 'POST',
            url: `/api/pipelines/${pipelineId}/archive`,
            payload: {},
          });
          archived = { statusCode: res.statusCode, removedTasks: res.json().data?.removedTasks };
        }
      },
      events,
    );
    const clone = await daemon.app.inject({
      method: 'POST',
      url: `/api/pipelines/${defaultPipeline(daemon).id}/clone`,
      payload: { name: 'Disposable' },
    });
    pipelineId = clone.json().data.id as string;
    const projectId = await registerAndStage(daemon, root, ['A1', 'A2']);
    for (const item of new QueueStore(daemon.db.getDatabase()).list(projectId)) {
      const res = await daemon.app.inject({
        method: 'PUT',
        url: `/api/queue/${item.queueId}/pipeline`,
        payload: { projectId, pipelineId },
      });
      expect(res.statusCode).toBe(200);
    }

    expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
    const final = await coordinator.waitForCompletion();

    expect(archived).toEqual({ statusCode: 200, removedTasks: 1 });
    expect(final.state).toBe('completed');
    expect(final.completedTasks).toBe(1);
    expect(events.some((event) => event.startsWith('A2:'))).toBe(false);
    expect(new QueueStore(daemon.db.getDatabase()).list(projectId).map((item) => item.id)).toEqual([
      'A1',
    ]);
  }, 20_000);

  it('skips a task removed while the run awaits its pre-checks (M7.3·2, review round 1)', async () => {
    const { root, dbPath } = await repository({
      A1: report('A1', 'Open'),
      A2: report('A2', 'Open'),
    });
    const events: string[] = [];
    const { daemon, coordinator } = await daemonFor(dbPath, root, async () => {}, events);
    const projectId = await registerAndStage(daemon, root, ['A1', 'A2']);
    const queue = new QueueStore(daemon.db.getDatabase());
    const a2 = queue.list(projectId).find((item) => item.id === 'A2')!;
    // Remove A2 inside the run's own await of A2's "already done?" check, once A1 is Done:
    // the narrowest window between loading the item and taking its pipeline copy.
    const evaluate = DrainStateMachine.prototype.evaluateFile;
    let removed = false;
    const spy = vi
      .spyOn(DrainStateMachine.prototype, 'evaluateFile')
      .mockImplementation(async function (this: DrainStateMachine, file: string) {
        const decision = await evaluate.call(this, file);
        const a1Done = (
          await fs.readFile(path.join(root, 'docs', 'tasks', 'A1.html'), 'utf8')
        ).includes('>Done<');
        if (!removed && file.endsWith('A2.html') && a1Done) {
          queue.remove(projectId, a2.queueId);
          removed = true;
        }
        return decision;
      });
    try {
      expect((await startQueue(daemon, projectId)).statusCode).toBe(202);
      const final = await coordinator.waitForCompletion();
      expect(removed).toBe(true);
      expect(final.state).toBe('completed');
      expect(events.some((event) => event.startsWith('A2:'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  }, 20_000);
});

describe('migration 008: queue pipeline snapshot', () => {
  it('leaves existing queue items without a snapshot', () => {
    const dbManager: DatabaseManager = createDatabaseManager({ dbPath: ':memory:' });
    try {
      const db = dbManager.getDatabase();
      const upTo007 = DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 7);
      new MigrationRunner(db, upTo007).runPendingMigrations();
      db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('proj', 'd', '/d');
      db.prepare(
        `INSERT INTO pipelines (
          id, name, refine_harness, refine_model, implement_harness, implement_model,
          review_harness, review_model, rework_harness, rework_model
        ) VALUES ('p', 'P', 'claude', 'm', 'codex', 'm', 'codex', 'm', 'claude', 'm')`,
      ).run();
      db.prepare(
        `INSERT INTO queue_items (
          id, project_id, task_file, task_id, title, milestone_id, milestone_title,
          priority_order, pipeline_id
        ) VALUES ('q1', 'proj', 'docs/tasks/a.html', '#1', 'A', 'M1', 'M1', 1, 'p')`,
      ).run();

      new MigrationRunner(db, DEFAULT_MIGRATIONS).runPendingMigrations();

      const [item] = new QueueStore(db).list('proj');
      expect(item?.assignedPipeline).toBe('p');
      expect(item?.pipelineSnapshot).toBeUndefined();
      expect(item?.pipelineSnapshotAt).toBeUndefined();
    } finally {
      dbManager.close();
    }
  });
});
