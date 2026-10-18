import { setWritingModes } from './helpers/writingModes.js';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CostLedgerStore } from '../src/db/costLedger.js';
import { HarnessModelStore } from '../src/db/harnessModels.js';
import { PipelineStore } from '../src/db/pipelines.js';
import { createDaemonServer, type DaemonServerInstance } from '../src/server/index.js';
import { defaultFingerprint } from '../src/supervisor/compatibility.js';

/**
 * Pipeline edits during a live drain (#M7.4·1): the real daemon drains three reports while the
 * test edits and archives pipelines mid-run, through the HTTP API. A started task keeps the
 * pipeline it snapshotted; a task that starts later gets the edit; archiving a pipeline removes its
 * waiting task. As in the release gate (#M6.4·3), the only double is the harness executable.
 */

const FAKE_CLI = path.resolve(import.meta.dirname, 'helpers', 'fakeHarnessCli.mjs');
const TASKS = ['E2E·1', 'E2E·2', 'E2E·3'];
const fileOf = (id: string) => `task-e2e-${id.slice(-1)}.html`;

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 30_000) => {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

interface Frame {
  type: string;
  taskId?: string;
  data?: { phase?: string; harness?: string; model?: string };
}

describe('pipeline edits during a live drain', () => {
  let directory: string;
  let savedPath: string | undefined;
  let instance: DaemonServerInstance | undefined;
  let socket: WebSocket | undefined;

  afterEach(async () => {
    socket?.terminate();
    // stop() ends the run, killing a harness the test left blocked; waiting for the run first
    // would hang if an assertion failed inside the edit window.
    await instance?.stop();
    socket = undefined;
    instance = undefined;
    if (savedPath !== undefined) process.env.PATH = savedPath;
    savedPath = undefined;
    delete process.env.BAYMAX_E2E_CONTROL;
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** Three Open reports, a bare origin, fake CLIs on a test-only PATH and a scripted harness. */
  async function world(control: { reviews: number[]; block?: string }) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-edits-')));
    const root = path.join(directory, 'repo');
    const remote = path.join(directory, 'origin.git');
    const bin = path.join(directory, 'bin');
    const controlDir = path.join(directory, 'control');
    const taskDir = path.join(root, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    await fs.mkdir(bin);
    await fs.mkdir(controlDir);
    await fs.writeFile(
      path.join(taskDir, 'index.html'),
      TASKS.map(
        (id) =>
          `<a class="task" href="${fileOf(id)}"><span class="tid">${id}</span><span class="badge tstatus">Open</span></a>`,
      ).join('\n'),
    );
    for (const id of TASKS) {
      await fs.writeFile(
        path.join(taskDir, fileOf(id)),
        `<html><body><div class="eyebrow">Issue · Task</div><h1>Report ${id}</h1>` +
          `<div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">Open</span></span></div>` +
          '<h2>Summary</h2><p>Prove pipeline edits.</p></body></html>',
      );
    }
    git(directory, ['init', '-q', '--bare', '-b', 'main', remote]);
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.name', 'Gate']);
    git(root, ['config', 'user.email', 'gate@example.invalid']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-q', '-u', 'origin', 'main']);
    for (const cli of ['claude', 'codex']) {
      await fs.writeFile(
        path.join(bin, cli),
        `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" ${cli} "$@"\n`,
        { mode: 0o755 },
      );
    }
    const controlPath = path.join(controlDir, 'control.json');
    await fs.writeFile(controlPath, JSON.stringify(control));
    process.env.BAYMAX_E2E_CONTROL = controlPath;
    savedPath ??= process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    // Never a real remote, never an installed agent CLI.
    expect(git(root, ['remote', 'get-url', 'origin'])).toBe(remote);
    for (const cli of ['claude', 'codex']) {
      expect(await defaultFingerprint(cli)).toMatch(new RegExp(`^${bin}/${cli}\\0`));
    }
    return { root, remote, controlDir, dbPath: path.join(directory, 'baymax.db') };
  }

  it('keeps a started task on its snapshot, gives the next task the edit, and drops archived waiting tasks', async () => {
    // Reviews in order: T1 fails (70) then passes (95); T3 passes. The first review blocks.
    const { root, remote, controlDir, dbPath } = await world({
      reviews: [70, 95, 95],
      block: 'review',
    });
    instance = createDaemonServer({
      dbPath,
      port: 0,
      // Align and the start check use the test's own folders, never the real home.
      skillAlignment: {
        homeDir: path.join(directory, 'agents-home'),
        backupDir: path.join(directory, 'skill-backups'),
      },
    });
    await instance.start();
    const api = instance.app;
    // As the owner does before a first run: every stage gets a mode it can write in.
    setWritingModes(api.db!.getDatabase());
    // The owner aligns before a start: a run starts only on skills installed as they are stored.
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
    const db = instance.db.getDatabase();

    socket = new WebSocket(`ws://127.0.0.1:${instance.config.port}/ws/terminal`);
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as Frame));
    await new Promise((resolve, reject) => {
      socket!.once('open', resolve);
      socket!.once('error', reject);
    });

    // P: the seeded default (Triple-Check). Q: a clone of it.
    const pipelines = new PipelineStore(db);
    const p = pipelines.getDefaultPipeline()!;
    expect(p.review).toMatchObject({ harness: 'codex', model: 'gpt-6.1-sol' });
    expect(p.maxReviewRounds).toBe(3);
    const q = pipelines.clonePipeline(p.id, 'Q');

    const registered = await api.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { path: root },
    });
    const projectId = registered.json().data.id as string;
    const staged = await api.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: TASKS.map((id, index) => ({
          id,
          href: fileOf(id),
          milestoneId: 'e2e',
          milestoneTitle: 'E2E',
          pipelineId: index === 1 ? q.id : p.id,
        })),
      },
    });
    expect(staged.statusCode).toBe(201);
    const initialOrigin = git(remote, ['rev-parse', 'main']);

    expect(
      (await api.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` }))
        .statusCode,
    ).toBe(202);

    // T1 is in its first review: it has started, so it runs on its snapshot from here on.
    await waitFor(() => existsSync(path.join(controlDir, 'blocked-review')));
    new HarnessModelStore(db).register('codex', 'gpt-5.5');
    const edited = await api.inject({
      method: 'PUT',
      url: `/api/pipelines/${p.id}`,
      payload: { review: { model: 'gpt-5.5' }, maxReviewRounds: 1 },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    const archived = await api.inject({
      method: 'POST',
      url: `/api/pipelines/${q.id}/archive`,
      payload: {},
    });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json().data.removedTasks).toBe(1);
    await fs.writeFile(path.join(controlDir, 'release'), '');

    await waitFor(
      async () =>
        !['running', 'idle'].includes(
          (await api.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })).json().data
            .state,
        ),
    );
    const run = (await api.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })).json()
      .data;
    expect(run).toMatchObject({ state: 'completed', haltReason: null });

    // Stage events: T1 reviewed twice on gpt-6.1-sol (one failed round, under its limit of 3),
    // T2 never ran, T3 reviewed on gpt-5.5.
    const reviews = frames
      .filter((frame) => frame.type === 'task:stage_start' && frame.data?.phase === 'review')
      .map((frame) => [frame.taskId, frame.data?.model]);
    expect(reviews).toEqual([
      ['E2E·1', 'gpt-6.1-sol'],
      ['E2E·1', 'gpt-6.1-sol'],
      ['E2E·3', 'gpt-5.5'],
    ]);
    expect(frames.filter((frame) => frame.taskId === 'E2E·2')).toEqual([]);
    expect(
      frames
        .filter((frame) => frame.type === 'task:stage_start' && frame.taskId === 'E2E·1')
        .map((frame) => frame.data?.phase),
    ).toEqual(['refine', 'implement', 'review', 'rework', 'review', 'finalize']);

    // CLI command lines: the model each review was actually run with, per report.
    const invoked = (await fs.readFile(path.join(controlDir, 'calls.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    const reviewCalls = invoked
      .filter((args) => args.at(-1)!.startsWith('/review-report '))
      // The slash command is the prompt's first line; the outcome instruction follows it.
      .map((args) => [
        path.basename(args.at(-1)!.split('\n')[0]!),
        args[args.indexOf('--model') + 1],
      ]);
    expect(reviewCalls).toEqual([
      [fileOf('E2E·1'), 'gpt-6.1-sol'],
      [fileOf('E2E·1'), 'gpt-6.1-sol'],
      [fileOf('E2E·3'), 'gpt-5.5'],
    ]);
    expect(invoked.some((args) => args.at(-1)!.includes(fileOf('E2E·2')))).toBe(false);

    // Cost ledger: one review row per execution, attributed to the model it ran on.
    const ledger = new CostLedgerStore(db)
      .getByProject(projectId)
      .filter((row) => row.phase === 'review')
      .map((row) => [path.basename(row.taskFile), row.model])
      .sort((a, b) => String(a).localeCompare(String(b)));
    expect(ledger).toEqual([
      [fileOf('E2E·1'), 'gpt-6.1-sol'],
      [fileOf('E2E·1'), 'gpt-6.1-sol'],
      [fileOf('E2E·3'), 'gpt-5.5'],
    ]);

    // Queue: T2 is gone; T1 kept the pipeline as it was, T3 snapshotted the edited one.
    const items = (
      await api.inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })
    ).json().data.items as {
      id: string;
      pipelineSnapshot?: { maxReviewRounds: number; review: { model: string } };
    }[];
    expect(items.map((item) => item.id)).toEqual(['E2E·1', 'E2E·3']);
    expect(
      items.map((item) => [
        item.pipelineSnapshot?.maxReviewRounds,
        item.pipelineSnapshot?.review.model,
      ]),
    ).toEqual([
      [3, 'gpt-6.1-sol'],
      [1, 'gpt-5.5'],
    ]);

    // Disk and origin: T1 and T3 Done and pushed, T2 untouched.
    const published = (id: string) => git(remote, ['show', `main:docs/tasks/${fileOf(id)}`]);
    expect(published('E2E·1')).toMatch(/<b>Status<\/b> <span class="badge[^"]*">Done</);
    expect(published('E2E·1')).toContain('confidence 70');
    expect(published('E2E·3')).toMatch(/<b>Status<\/b> <span class="badge[^"]*">Done</);
    expect(published('E2E·2')).toMatch(/<b>Status<\/b> <span class="badge">Open</);
    expect(git(root, ['status', '--porcelain'])).toBe('');
    expect(git(root, ['rev-parse', 'main'])).toBe(git(remote, ['rev-parse', 'main']));
    expect(git(remote, ['log', '--format=%s', `${initialOrigin}..main`])).not.toBe('');
  }, 90_000);
});
