import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CostLedgerStore } from '../src/db/costLedger.js';
import { createDaemonServer, type DaemonServerInstance } from '../src/server/index.js';
import { defaultFingerprint } from '../src/supervisor/compatibility.js';

/**
 * Release gate (#M6.4·3): one report through the whole lifecycle with everything the daemon ships
 * — HTTP API, WebSocket terminal, default coordinator, default adapters, the review gate, cost
 * ledger, finalize and push — against a disposable repository and a local bare remote. The only
 * double is the harness executable (test/helpers/fakeHarnessCli.mjs, installed as claude and codex).
 */

const REPORT = 'task-e2e-gate.html';
const FAKE_CLI = path.resolve(import.meta.dirname, 'helpers', 'fakeHarnessCli.mjs');

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 15_000) => {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

interface Frame {
  type: string;
  taskId?: string;
  chunk?: string;
  data?: { phase?: string; harness?: string; newDiskBadge?: string; reason?: string };
}

describe('release gate: a disposable end-to-end drain', () => {
  let directory: string;
  let savedPath: string | undefined;
  const daemons: DaemonServerInstance[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    for (const daemon of daemons.splice(0)) {
      await daemon.drainCoordinator?.waitForCompletion();
      await daemon.stop();
    }
    // Restored only once every daemon is stopped, so no harness can spawn under the real PATH.
    if (savedPath !== undefined) process.env.PATH = savedPath;
    savedPath = undefined;
    delete process.env.BAYMAX_E2E_CONTROL;
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** A repository with one Open report, a bare origin, fake CLIs and a scripted harness. */
  async function world(control: { reviews: number[]; block?: string }) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-gate-')));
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
      `<a class="task" href="${REPORT}"><span class="tid">E2E·1</span><span class="badge tstatus">Open</span></a>`,
    );
    await fs.writeFile(
      path.join(taskDir, REPORT),
      '<html><body><div class="eyebrow">Issue · Task</div><h1>Release gate report</h1>' +
        '<div class="meta-row"><span><b>ID</b> — #E2E·1</span><span><b>Status</b> <span class="badge">Open</span></span></div>' +
        '<h2>Summary</h2><p>Prove the lifecycle.</p></body></html>',
    );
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

  async function daemon(dbPath: string) {
    const instance = createDaemonServer({ dbPath, port: 0 });
    daemons.push(instance);
    await instance.start();
    return instance;
  }

  async function terminal(instance: DaemonServerInstance) {
    const socket = new WebSocket(`ws://127.0.0.1:${instance.config.port}/ws/terminal`);
    sockets.push(socket);
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as Frame));
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return frames;
  }

  async function stage(instance: DaemonServerInstance, root: string) {
    const registered = await instance.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { path: root },
    });
    expect(registered.statusCode).toBe(201);
    const projectId = registered.json().data.id as string;
    const staged = await instance.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: [{ id: 'E2E·1', href: REPORT, milestoneId: 'e2e', milestoneTitle: 'E2E' }],
      },
    });
    expect(staged.statusCode).toBe(201);
    return projectId;
  }

  const start = (instance: DaemonServerInstance, projectId: string) =>
    instance.app.inject({ method: 'POST', url: '/api/queue/start', payload: { projectId } });
  const execution = async (instance: DaemonServerInstance) =>
    (await instance.app.inject({ method: 'GET', url: '/api/queue/execution' })).json().data as {
      state: string;
      haltReason: string | null;
      message: string | null;
    };
  const settled = async (instance: DaemonServerInstance) => {
    await waitFor(async () => !['running', 'idle'].includes((await execution(instance)).state));
    return execution(instance);
  };
  const statusOf = async (file: string) =>
    (await fs.readFile(file, 'utf8')).match(
      /<b>Status<\/b>\s*<span class="badge[^"]*">([^<]*)</,
    )![1];
  const calls = async (controlDir: string) =>
    (await fs.readFile(path.join(controlDir, 'calls.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);

  it('takes a queued report to Done and onto origin, through a failed review and a rework round', async () => {
    const { root, remote, controlDir, dbPath } = await world({ reviews: [70, 95] });
    const instance = await daemon(dbPath);
    const frames = await terminal(instance);
    const projectId = await stage(instance, root);
    const initialOrigin = git(remote, ['rev-parse', 'main']);

    expect((await start(instance, projectId)).statusCode).toBe(202);
    const run = await settled(instance);
    expect(run).toMatchObject({ state: 'completed', haltReason: null });

    // Disk transitions, as the coordinator read them back from the report after each phase.
    const transitions = frames
      .filter((frame) => frame.type === 'task:stage_complete')
      .map((frame) => frame.data?.newDiskBadge);
    expect(transitions).toEqual(['Ready', 'In Review', 'In progress', 'In Review', 'QA', 'Done']);
    const started = frames.filter((frame) => frame.type === 'task:stage_start');
    expect(started.map((frame) => [frame.data?.phase, frame.data?.harness])).toEqual([
      ['refine', 'claude'],
      ['implement', 'codex'],
      ['review', 'codex'],
      ['rework', 'claude'],
      ['review', 'codex'],
      ['finalize', 'finalize'],
    ]);
    // Terminal: each phase's harness output reached the WebSocket client.
    const output = frames
      .filter((frame) => frame.type === 'task:stdout')
      .map((frame) => frame.chunk)
      .join('');
    for (const phase of ['refine', 'implement', 'review', 'rework']) {
      expect(output).toContain(`] ${phase} ${REPORT}`);
    }

    // The default adapters built the real command lines of the default (Triple-Check) preset.
    const invoked = await calls(controlDir);
    expect(invoked[0]).toEqual([
      'claude',
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      `/refine-report ${path.join(root, 'docs', 'tasks', REPORT)}`,
    ]);
    expect(invoked[1].slice(0, 5)).toEqual(['codex', 'exec', '--model', 'gpt-6.1-sol', '-c']);

    // Cost: one attributed row per harness execution, with the tokens each CLI printed.
    const rows = new CostLedgerStore(instance.app.db!.getDatabase()).getByProject(projectId);
    expect(
      rows
        .map((row) => [row.phase, row.harness, row.inputTokens, row.outputTokens])
        .sort((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(
      [
        ['refine', 'claude', 1000, 500],
        ['implement', 'codex', 1200, 300],
        ['review', 'codex', 1200, 300],
        ['rework', 'claude', 1000, 500],
        ['review', 'codex', 1200, 300],
      ].sort((a, b) => String(a).localeCompare(String(b))),
    );
    expect(new Set(rows.map((row) => row.id)).size).toBe(5);

    // Final Git state: clean tree, local main published, report Done on origin.
    expect(git(root, ['status', '--porcelain'])).toBe('');
    expect(git(root, ['rev-parse', 'main'])).toBe(git(remote, ['rev-parse', 'main']));
    expect(git(remote, ['rev-parse', 'main'])).not.toBe(initialOrigin);
    const published = git(remote, ['show', `main:docs/tasks/${REPORT}`]);
    expect(published).toMatch(/<b>Status<\/b> <span class="badge[^"]*">Done</);
    expect(published).toContain('confidence 70');
    expect(published).toContain('confidence 95 — promoted to QA');
    expect(git(remote, ['show', 'main:src/feature.txt'])).toBe(
      'implemented by codex\nreworked by claude',
    );
    expect(git(remote, ['show', 'main:docs/tasks/index.html'])).toContain('Done');
  }, 60_000);

  it('recovers a run cut off by a daemon stop: halted after restart, then retried to Done', async () => {
    const { root, remote, controlDir, dbPath } = await world({ reviews: [95], block: 'implement' });
    const first = await daemon(dbPath);
    const projectId = await stage(first, root);
    expect((await start(first, projectId)).statusCode).toBe(202);
    await waitFor(() => existsSync(path.join(controlDir, 'blocked-implement')));

    // A stop mid-phase kills the harness and leaves the repository untouched.
    await first.stop();
    daemons.splice(daemons.indexOf(first), 1);
    expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Ready');

    const second = await daemon(dbPath);
    const frames = await terminal(second);
    expect(await execution(second)).toMatchObject({
      state: 'halted',
      haltReason: 'DAEMON_STOPPED',
    });
    const halt = (await second.app.inject({ method: 'GET', url: '/api/queue/halt-status' })).json()
      .data;
    expect(JSON.stringify(halt)).toContain('DAEMON_STOPPED');

    await fs.writeFile(path.join(controlDir, 'control.json'), JSON.stringify({ reviews: [95] }));
    const retried = await second.app.inject({
      method: 'POST',
      url: '/api/queue/resolve',
      payload: { action: 'retry', taskId: 'E2E·1' },
    });
    expect(retried.statusCode).toBe(200);
    await waitFor(async () => (await execution(second)).state === 'completed');

    expect(
      frames
        .filter((frame) => frame.type === 'task:stage_complete')
        .map((frame) => frame.data?.newDiskBadge),
    ).toEqual(['In Review', 'QA', 'Done']);
    expect(git(root, ['status', '--porcelain'])).toBe('');
    expect(git(remote, ['show', `main:docs/tasks/${REPORT}`])).toMatch(/">Done</);
    // The killed implement still cost something: it has its own ledger row.
    const phases = new CostLedgerStore(second.app.db!.getDatabase())
      .getByProject(projectId)
      .map((row) => row.phase)
      .sort();
    expect(phases).toEqual(['implement', 'implement', 'refine', 'review']);
  }, 60_000);

  it('halts at the rework cap with nothing committed or pushed and the bundle on disk', async () => {
    const { root, remote, dbPath } = await world({ reviews: [70, 60, 50] });
    const instance = await daemon(dbPath);
    const frames = await terminal(instance);
    const projectId = await stage(instance, root);
    const head = git(root, ['rev-parse', 'HEAD']);
    const origin = git(remote, ['rev-parse', 'main']);

    expect((await start(instance, projectId)).statusCode).toBe(202);
    const run = await settled(instance);
    expect(run).toMatchObject({ state: 'halted', haltReason: 'REWORK_CAP_EXCEEDED' });
    // The halt frame travels over the socket, so it can land just after the run reads as halted.
    await waitFor(() =>
      frames.some((frame) => frame.type === 'task:halted' || frame.type === 'task:halt'),
    );

    const reportFile = path.join(root, 'docs', 'tasks', REPORT);
    expect(await statusOf(reportFile)).toBe('In progress');
    expect(await fs.readFile(reportFile, 'utf8')).toMatch(
      /confidence 50[\s\S]*confidence 60[\s\S]*confidence 70/,
    );
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(remote, ['rev-parse', 'main'])).toBe(origin);
    expect(git(root, ['status', '--porcelain'])).toContain('src/');
    expect(
      frames.filter((frame) => frame.type === 'task:stage_start').map((f) => f.data?.phase),
    ).toEqual(['refine', 'implement', 'review', 'rework', 'review', 'rework', 'review']);
  }, 60_000);
});
