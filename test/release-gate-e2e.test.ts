import { setWritingModes } from './helpers/writingModes.js';
import { PipelineStore } from '../src/db/pipelines.js';
import { ExecutionStore } from '../src/db/executions.js';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { CostLedgerStore } from '../src/db/costLedger.js';
import { DrainRunStore } from '../src/db/drainRuns.js';
import { getAgentsHomeDir, getDefaultBaymaxDir, getSkillBackupsDir } from '../src/db/paths.js';
import { buildClarificationMessage } from '../src/orchestrator/clarification.js';
import { OPERATOR_NOTE_LABEL } from '../src/orchestrator/phases/operatorNote.js';
import { withUnattendedRun } from '../src/orchestrator/phases/unattendedRun.js';
import {
  OUTCOME_INSTRUCTION,
  REVIEW_OUTCOME_INSTRUCTION,
  OUTCOME_REPORT_SCHEMA,
  OUTCOME_SCHEMA_FILE,
} from '../src/orchestrator/outcomeReport.js';
import { createDaemonServer, type DaemonServerInstance } from '../src/server/index.js';
import type { ServerOptions } from '../src/server/types.js';
import { defaultFingerprint } from '../src/supervisor/compatibility.js';

/**
 * Release gate (#M6.4·3): one report through the whole lifecycle with everything the daemon ships
 * — HTTP API, WebSocket terminal, default coordinator, default adapters, the review gate, cost
 * ledger, finalize and push — against a disposable repository and a local bare remote. The only
 * double is the harness executable (test/helpers/fakeHarnessCli.mjs, installed as claude and codex).
 */

const REPORT = 'task-e2e-gate.html';
const FAKE_CLI = path.resolve(import.meta.dirname, 'helpers', 'fakeHarnessCli.mjs');
// Where subscription phases load the aligned skills from: the suite's own Baymax data directory.
const PHASE_PLUGIN_DIR = path.join(process.env.BAYMAX_HOME!, 'claude-phase-plugin');
// The home this process was started with, read before any test moves HOME.
const REAL_HOME = os.homedir();
const TEMPORARY = [os.tmpdir(), await fs.realpath(os.tmpdir())];
const inside = (parent: string, place: string) => {
  const relative = path.relative(parent, path.resolve(place));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};
/** Under the real home, the temporary folder left out for a machine that keeps it there. */
const underRealHome = (place: string) =>
  inside(REAL_HOME, place) && !TEMPORARY.some((temporary) => inside(temporary, place));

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
    vi.unstubAllEnvs();
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** A repository with one Open report, a bare origin, fake CLIs and a scripted harness. */
  async function world(control: {
    reviews: number[];
    failedHeading?: string | string[];
    block?: string;
    replies?: Record<string, unknown>[];
    resumeHelpWithout?: string;
    /** Skills a test stores beside the built-ins, each with the phase whose effects it has. */
    skills?: Record<string, string>;
    outcomes?: Record<
      string,
      {
        report?: unknown;
        keepBadge?: boolean;
        commit?: boolean;
        push?: boolean;
        writes?: Record<string, string>;
        badge?: string;
        clarify?: string[];
        exitAfter?: number;
        reportedCostUsd?: number;
      }
    >;
  }) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-gate-')));
    const root = path.join(directory, 'repo');
    const remote = path.join(directory, 'origin.git');
    const bin = path.join(directory, 'bin');
    const controlDir = path.join(directory, 'control');
    const taskDir = path.join(root, 'docs', 'tasks');
    // The daemon, and every process it starts, find `~` inside the test's own folder.
    const home = path.join(directory, 'home');
    await fs.mkdir(home);
    vi.stubEnv('HOME', home);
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
    // Never the real home: no folder a daemon writes to by default is under it.
    expect(os.homedir()).toBe(home);
    expect(
      [os.homedir(), getDefaultBaymaxDir(), getAgentsHomeDir(), getSkillBackupsDir()].filter(
        underRealHome,
      ),
    ).toEqual([]);
    return { root, remote, controlDir, dbPath: path.join(directory, 'baymax.db') };
  }

  async function daemon(dbPath: string, options: ServerOptions = {}) {
    const instance = createDaemonServer({
      // Align and the start check use the test's own folders, never the real home.
      skillAlignment: {
        homeDir: path.join(directory, 'agents-home'),
        backupDir: path.join(directory, 'skill-backups'),
      },
      ...options,
      dbPath,
      port: 0,
    });
    daemons.push(instance);
    await instance.start();
    // As the owner does before a first run: every stage gets a mode it can write in.
    setWritingModes(instance.app.db!.getDatabase());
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

  /** Installs every stored skill for both agents, as the owner does with Align before a start. */
  const align = async (instance: DaemonServerInstance) => {
    const stored = await instance.app.inject({ method: 'GET', url: '/api/skills' });
    const applied = await instance.app.inject({
      method: 'POST',
      url: '/api/skill-alignment/apply',
      payload: {
        agents: ['claude', 'codex'],
        keys: (stored.json().data as Array<{ key: string }>).map((skill) => skill.key),
      },
    });
    expect(applied.statusCode).toBe(200);
  };
  /** A start on aligned skills. While an agent is at work nothing is installed, and none need be. */
  const start = async (instance: DaemonServerInstance, projectId: string) => {
    if (!instance.drainCoordinator!.isHarnessRunning()) await align(instance);
    return instance.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
  };
  const execution = async (instance: DaemonServerInstance, projectId: string) =>
    (await instance.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run` })).json()
      .data as {
      state: string;
      haltReason: string | null;
      message: string | null;
    };
  const settled = async (instance: DaemonServerInstance, projectId: string) => {
    await waitFor(
      async () => !['running', 'idle'].includes((await execution(instance, projectId)).state),
    );
    return execution(instance, projectId);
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
    const run = await settled(instance, projectId);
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
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--plugin-dir',
      PHASE_PLUGIN_DIR,
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      // The mode the owner set on the stage: with none, Claude could not write the report.
      '--permission-mode',
      'auto',
      '--json-schema',
      JSON.stringify(OUTCOME_REPORT_SCHEMA),
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      `/refine-report ${path.join(root, 'docs', 'tasks', REPORT)}\n\n${OUTCOME_INSTRUCTION}`,
    ]);
    expect(invoked[1].slice(0, 5)).toEqual(['codex', 'exec', '--model', 'gpt-6.1-sol', '-c']);
    // Codex reads the same schema from a file, which is kept outside the repository.
    const schemaFile = invoked[1][invoked[1].indexOf('--output-schema') + 1];
    expect(invoked[1].at(-2)).toBe('--json');
    expect(JSON.parse(await fs.readFile(schemaFile, 'utf8'))).toEqual(OUTCOME_REPORT_SCHEMA);
    expect(path.relative(root, schemaFile).startsWith('..')).toBe(true);
    // It is beside the database file of this daemon, not in the default data directory.
    expect(schemaFile).toBe(path.join(path.dirname(dbPath), OUTCOME_SCHEMA_FILE));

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

    // Each review's record says how it left the badge, and the score of the heading it added.
    const reviews = (await recordsOf(instance, projectId)).filter(
      (record) => record.phase === 'review',
    );
    expect(reviews.map((record) => [record.reviewVerdict, record.reviewConfidence])).toEqual([
      ['promoted', 95],
      ['failed', 70],
    ]);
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
    expect(await execution(second, projectId)).toMatchObject({
      state: 'halted',
      haltReason: 'DAEMON_STOPPED',
    });
    const halt = (
      await second.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run/halt` })
    ).json().data;
    expect(JSON.stringify(halt)).toContain('DAEMON_STOPPED');

    await fs.writeFile(path.join(controlDir, 'control.json'), JSON.stringify({ reviews: [95] }));
    const retried = await second.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'retry', taskId: 'E2E·1' },
    });
    expect(retried.statusCode).toBe(200);
    await waitFor(async () => (await execution(second, projectId)).state === 'completed');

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
    const run = await settled(instance, projectId);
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

  const ASKS = {
    outcome: 'needs_owner_decision',
    summary: 'The report names two tables and I cannot tell which one to change.',
    questions: ['Which table holds the run records?', 'May I add a column?'],
  };
  const haltOf = async (instance: DaemonServerInstance, projectId: string) =>
    (
      await instance.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run/halt` })
    ).json().data.currentHalt as Record<string, unknown>;
  const recordsOf = async (instance: DaemonServerInstance, projectId: string) =>
    (
      await instance.app.inject({
        method: 'GET',
        url: `/api/executions?projectId=${projectId}&taskId=${encodeURIComponent('E2E·1')}`,
      })
    ).json().data as {
      phase: string;
      haltReason: string | null;
      reported: boolean | null;
      report: Record<string, unknown> | null;
      reviewVerdict: string | null;
      reviewConfidence: number | null;
      id: string;
      args: string[];
      model: string;
      sessionId: string | null;
      continuesExecutionId: string | null;
      tokens: { inputTokens: number; outputTokens: number } | null;
    }[];

  it('halts as NEEDS_OWNER_DECISION with the agent’s questions when the agent ends by asking', async () => {
    // The refine agent exits 0, leaves the badge alone, and reports that it needs the owner.
    const { root, dbPath } = await world({
      reviews: [95],
      outcomes: { refine: { report: ASKS, keepBadge: true } },
    });
    const first = await daemon(dbPath);
    const frames = await terminal(first);
    const projectId = await stage(first, root);
    expect((await start(first, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await execution(first, projectId)).state === 'halted');

    expect(await execution(first, projectId)).toMatchObject({
      haltReason: 'NEEDS_OWNER_DECISION',
      message: `The agent needs an owner decision: ${ASKS.summary}`,
    });
    const carried = { agentSummary: ASKS.summary, agentQuestions: ASKS.questions };
    expect(await haltOf(first, projectId)).toMatchObject({
      reason: 'NEEDS_OWNER_DECISION',
      ...carried,
    });
    // The frame crosses a real socket, so it can arrive after the run reads as halted.
    await waitFor(() => frames.some((candidate) => candidate.type === 'task:halt'));
    const frame = frames.find((candidate) => candidate.type === 'task:halt')!;
    expect(frame.data).toMatchObject({ reason: 'NEEDS_OWNER_DECISION', ...carried });
    // They are the agent's questions, not a clarification list a Clarify could answer.
    expect((await haltOf(first, projectId)).clarificationQuestions).toBeUndefined();
    const clarify = await first.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'clarify', taskId: 'E2E·1', answers: ['runs', 'yes'] },
    });
    expect(clarify.statusCode).toBe(409);

    // The task did not advance, and the execution holds the report and the halt it led to.
    expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Open');
    expect(await recordsOf(first, projectId)).toEqual([
      expect.objectContaining({
        phase: 'refine',
        haltReason: 'NEEDS_OWNER_DECISION',
        reported: true,
        report: ASKS,
      }),
    ]);

    // The halt, with what the agent said, is still there after a restart.
    await first.stop();
    daemons.splice(daemons.indexOf(first), 1);
    const second = await daemon(dbPath);
    expect(await haltOf(second, projectId)).toMatchObject({
      reason: 'NEEDS_OWNER_DECISION',
      ...carried,
    });
  }, 60_000);

  it('keeps a valid completed summary on STATUS_UNCHANGED and halts a retried invalid report', async () => {
    const summary = 'I refined the report but could not write the file.';
    const { root, remote, controlDir, dbPath } = await world({
      reviews: [95],
      outcomes: {
        refine: { report: { outcome: 'completed', summary, questions: [] }, keepBadge: true },
      },
    });
    const instance = await daemon(dbPath);
    const projectId = await stage(instance, root);
    expect((await start(instance, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await execution(instance, projectId)).state === 'halted');

    // The report says completed; the badge did not change, so the task does not advance.
    expect((await execution(instance, projectId)).haltReason).toBe('STATUS_UNCHANGED');
    expect(await haltOf(instance, projectId)).toMatchObject({
      reason: 'STATUS_UNCHANGED',
      message: "Task status remained 'Open' after refinement process completed with exit code 0",
      agentSummary: summary,
    });
    expect((await haltOf(instance, projectId)).agentQuestions).toBeUndefined();
    expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Open');

    // Retried: Claude edits the badge but returns an invalid requested outcome. The queue
    // must stop there, before the later Codex plain-text payload or any finalize can run.
    await fs.writeFile(
      path.join(controlDir, 'control.json'),
      JSON.stringify({
        reviews: [95],
        outcomes: {
          refine: { report: { outcome: 'finished', summary: 'x', questions: [] } },
          implement: { report: 'All done, see the writeup.' },
        },
      }),
    );
    const retried = await instance.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'retry', taskId: 'E2E·1' },
    });
    expect(retried.statusCode).toBe(200);
    await waitFor(
      async () => (await execution(instance, projectId)).haltReason === 'INVALID_OUTCOME_REPORT',
    );
    expect(await execution(instance, projectId)).toMatchObject({
      state: 'halted',
      phase: 'refine',
      haltReason: 'INVALID_OUTCOME_REPORT',
    });
    expect(await haltOf(instance, projectId)).toMatchObject({
      reason: 'INVALID_OUTCOME_REPORT',
      message: 'The requested outcome report payload is invalid; the phase cannot advance',
    });
    expect(git(remote, ['show', `main:docs/tasks/${REPORT}`])).not.toMatch(/">Done</);
    expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Ready');

    const records = (await recordsOf(instance, projectId)).reverse();
    expect(
      records.map((record) => [record.phase, record.haltReason, record.reported, record.report]),
    ).toEqual([
      ['refine', 'STATUS_UNCHANGED', true, { outcome: 'completed', summary, questions: [] }],
      ['refine', 'INVALID_OUTCOME_REPORT', false, null],
    ]);
  }, 60_000);

  it('keeps AGENT_HALTED evidence, permits absent output and halts a retried blank summary', async () => {
    const summary = 'The Docker socket is not reachable, so CI cannot run.';
    const { root, remote, controlDir, dbPath } = await world({
      reviews: [95],
      outcomes: {
        refine: { report: { outcome: 'halted', summary, questions: [] }, keepBadge: true },
      },
    });
    const instance = await daemon(dbPath);
    const projectId = await stage(instance, root);
    expect((await start(instance, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await execution(instance, projectId)).state === 'halted');

    expect(await execution(instance, projectId)).toMatchObject({
      haltReason: 'AGENT_HALTED',
      message: `The agent halted: ${summary}`,
    });
    expect(await haltOf(instance, projectId)).toMatchObject({
      reason: 'AGENT_HALTED',
      agentSummary: summary,
    });
    expect((await haltOf(instance, projectId)).agentQuestions).toBeUndefined();
    const clarify = await instance.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'clarify', taskId: 'E2E·1', answers: ['start it'] },
    });
    expect(clarify.statusCode).toBe(409);

    // Retried: absent refine output keeps the fallback, but a present implement report
    // with a blank summary halts even after its expected badge change.
    await fs.writeFile(
      path.join(controlDir, 'control.json'),
      JSON.stringify({
        reviews: [95],
        outcomes: {
          refine: { report: null },
          implement: { report: { outcome: 'completed', summary: '  ', questions: [] } },
        },
      }),
    );
    const retried = await instance.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'retry', taskId: 'E2E·1' },
    });
    expect(retried.statusCode).toBe(200);
    await waitFor(
      async () => (await execution(instance, projectId)).haltReason === 'INVALID_OUTCOME_REPORT',
    );
    expect(await execution(instance, projectId)).toMatchObject({
      state: 'halted',
      phase: 'implement',
      haltReason: 'INVALID_OUTCOME_REPORT',
    });
    expect(git(remote, ['show', `main:docs/tasks/${REPORT}`])).not.toMatch(/">Done</);
    expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('In Review');

    const records = (await recordsOf(instance, projectId)).reverse();
    expect(
      records.slice(0, 3).map((record) => [record.phase, record.haltReason, record.reported]),
    ).toEqual([
      ['refine', 'AGENT_HALTED', true],
      ['refine', null, false],
      ['implement', 'INVALID_OUTCOME_REPORT', false],
    ]);
    expect(records[1]!.report).toBeNull();
    expect(records[2]!.report).toBeNull();
  }, 60_000);

  it('goes on past a refine that published its report and catalog, as its skill tells it to', async () => {
    const { root, remote, dbPath } = await world({
      reviews: [95],
      outcomes: {
        refine: {
          commit: true,
          push: true,
          writes: { 'docs/tasks/index.html': '<html>Refined catalog</html>' },
        },
      },
    });
    const instance = await daemon(dbPath);
    const projectId = await stage(instance, root);
    expect((await start(instance, projectId)).statusCode).toBe(202);

    expect(await settled(instance, projectId)).toMatchObject({
      state: 'completed',
      haltReason: null,
    });
    // No retry was needed: refine ran once, and its commit sits under the task's on origin.
    const records = await recordsOf(instance, projectId);
    expect(records.filter((record) => record.phase === 'refine')).toHaveLength(1);
    expect(git(remote, ['log', '--format=%s', 'main']).split('\n')).toContain('by the agent');
  }, 60_000);

  it('halts on a refine commit left unpushed, names it, and a push and a retry go on', async () => {
    const { root, dbPath } = await world({
      reviews: [95],
      outcomes: { refine: { commit: true } },
    });
    const instance = await daemon(dbPath);
    const projectId = await stage(instance, root);
    expect((await start(instance, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await execution(instance, projectId)).state === 'halted');

    const sha = git(root, ['rev-parse', '--short', 'HEAD']);
    const halted = await execution(instance, projectId);
    expect(halted.haltReason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
    expect(halted.message).toContain(`Refine left commit(s) ${sha} unpushed`);

    git(root, ['push', '-q', 'origin', 'main']);
    const retried = await instance.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/resolve`,
      payload: { action: 'retry', taskId: 'E2E·1' },
    });
    expect(retried.statusCode).toBe(200);
    expect(await settled(instance, projectId)).toMatchObject({ state: 'completed' });
  }, 60_000);

  it('still halts on a pushed refine commit that changed more than the report', async () => {
    const { root, dbPath } = await world({
      reviews: [95],
      outcomes: {
        refine: { commit: true, push: true, writes: { 'src/stray.txt': 'not the report' } },
      },
    });
    const instance = await daemon(dbPath);
    const projectId = await stage(instance, root);
    expect((await start(instance, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await execution(instance, projectId)).state === 'halted');

    const halted = await execution(instance, projectId);
    expect(halted.haltReason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
    expect(halted.message).toContain('HEAD moved outside the active task');
  }, 60_000);

  it('puts the agent’s summary on a halt raised after the phase, when the agent committed', async () => {
    const summary = 'Refined the report and committed it.';
    // Refine has no commit check of its own: the coordinator finds HEAD moved after the phase.
    const { root, dbPath } = await world({
      reviews: [95],
      outcomes: {
        refine: {
          report: { outcome: 'completed', summary, questions: [] },
          commit: true,
          writes: { 'src/stray.txt': 'not the report' },
        },
      },
    });
    const instance = await daemon(dbPath);
    const projectId = await stage(instance, root);
    expect((await start(instance, projectId)).statusCode).toBe(202);
    await waitFor(async () => (await execution(instance, projectId)).state === 'halted');

    expect((await execution(instance, projectId)).haltReason).toBe('UNAUTHORIZED_COMMITS_DETECTED');
    expect(await haltOf(instance, projectId)).toMatchObject({
      reason: 'UNAUTHORIZED_COMMITS_DETECTED',
      agentSummary: summary,
    });
    expect(await recordsOf(instance, projectId)).toEqual([
      expect.objectContaining({
        phase: 'refine',
        haltReason: 'UNAUTHORIZED_COMMITS_DETECTED',
        reported: true,
      }),
    ]);
  }, 60_000);

  it.each(['refine', 'review'] as const)(
    'halts as UNAUTHORIZED_COMMITS_DETECTED when the %s agent committed, though it also asks',
    async (phase) => {
      // Neither runner checks HEAD itself, and the report alone would halt the run as
      // NEEDS_OWNER_DECISION: the commit must still be the reason, with what the agent said.
      const { root, dbPath } = await world({
        reviews: [95],
        outcomes: {
          [phase]: { report: ASKS, commit: true, writes: { 'src/stray.txt': 'not the report' } },
        },
      });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');

      expect((await execution(instance, projectId)).haltReason).toBe(
        'UNAUTHORIZED_COMMITS_DETECTED',
      );
      expect(await haltOf(instance, projectId)).toMatchObject({
        reason: 'UNAUTHORIZED_COMMITS_DETECTED',
        agentSummary: ASKS.summary,
        agentQuestions: ASKS.questions,
      });
      const records = await recordsOf(instance, projectId);
      expect(records.find((record) => record.phase === phase)).toMatchObject({
        phase,
        haltReason: 'UNAUTHORIZED_COMMITS_DETECTED',
        reported: true,
        report: ASKS,
      });
    },
    60_000,
  );

  const UNREADABLE = 'Round scored {n}: not good enough';
  it.each<[string, string | string[], (number | null)[]]>([
    ['headed Re-review', 'Re-review {date} — confidence {n}', [50, 60, 70]],
    ['under headings the parser cannot read', UNREADABLE, [null, null, null]],
    // The report shows one round and the records three; an older score is not the newer round's.
    [
      'when only the first heading can be read',
      ['Review {date} — confidence {n}', UNREADABLE, UNREADABLE],
      [null, null, 70],
    ],
  ])(
    'halts at the review limit after three failed reviews %s, and again after a restart (M8.3·2)',
    async (_name, failedHeading, confidences) => {
      const { root, controlDir, dbPath } = await world({ reviews: [70, 60, 50], failedHeading });
      const first = await daemon(dbPath);
      const projectId = await stage(first, root);
      expect((await start(first, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(first, projectId)).state === 'halted');

      const limit = { reason: 'REWORK_CAP_EXCEEDED', failedRounds: 3, maxReworkRounds: 3 };
      expect(await haltOf(first, projectId)).toMatchObject(limit);
      // Three reviews ran, each followed by rework until the third reached the limit.
      const records = await recordsOf(first, projectId);
      expect(records.map((record) => record.phase)).toEqual([
        'review',
        'rework',
        'review',
        'rework',
        'review',
        'implement',
        'refine',
      ]);
      const reviews = records.filter((record) => record.phase === 'review');
      // The badge decides the verdict; the score is stored only when a heading could be read.
      expect(reviews.map((record) => [record.reviewVerdict, record.reviewConfidence])).toEqual(
        confidences.map((confidence) => ['failed', confidence]),
      );
      expect(reviews[0]!.haltReason).toBe('REWORK_CAP_EXCEEDED');
      for (const record of records.filter((candidate) => candidate.phase !== 'review')) {
        expect(record).toMatchObject({ reviewVerdict: null, reviewConfidence: null });
      }

      // A second daemon on the same database: a retry meets the same count and runs nothing.
      const spawned = (await calls(controlDir)).length;
      await first.stop();
      daemons.splice(daemons.indexOf(first), 1);
      const second = await daemon(dbPath);
      const retried = await second.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'retry', taskId: 'E2E·1' },
      });
      expect(retried.statusCode).toBe(200);
      expect(await second.drainCoordinator!.waitForCompletion()).toMatchObject({
        state: 'halted',
        haltReason: 'REWORK_CAP_EXCEEDED',
      });
      expect(await haltOf(second, projectId)).toMatchObject(limit);
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('In progress');
    },
    60_000,
  );

  describe('a reply continues the halted agent’s own session (M8.4·1)', () => {
    const COMPLETED = (summary: string) => ({ outcome: 'completed', summary, questions: [] });
    const reply = (instance: DaemonServerInstance, projectId: string, text?: unknown) =>
      instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: {
          action: 'reply',
          taskId: 'E2E·1',
          ...(text === undefined ? {} : { reply: text }),
        },
      });
    const sql = (instance: DaemonServerInstance, statement: string, ...values: unknown[]) =>
      instance.app
        .db!.getDatabase()
        .prepare(statement)
        .run(...values);
    /** A run halted because the agent of `phase` ended by asking, with the badge left alone. */
    const haltedAsking = async (
      phase: 'refine' | 'implement',
      control: Partial<Parameters<typeof world>[0]> = {},
    ) => {
      const made = await world({
        reviews: [95],
        outcomes: { [phase]: { report: ASKS, keepBadge: true } },
        ...control,
      });
      const instance = await daemon(made.dbPath);
      const projectId = await stage(instance, made.root);
      // The commits before the start, for a test that shows a halt left them alone.
      const before = {
        head: git(made.root, ['rev-parse', 'HEAD']),
        origin: git(made.remote, ['rev-parse', 'main']),
      };
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect((await execution(instance, projectId)).haltReason).toBe('NEEDS_OWNER_DECISION');
      const [asked] = await recordsOf(instance, projectId);
      expect(asked).toMatchObject({ phase, haltReason: 'NEEDS_OWNER_DECISION' });
      return { ...made, instance, projectId, asked: asked!, before };
    };
    const slashCalls = async (controlDir: string, command: string) =>
      (await calls(controlDir)).filter((call) => call.at(-1)!.startsWith(command)).length;
    const blockOnSelfCheck = async (root: string) => {
      const file = path.join(root, 'docs', 'tasks', REPORT);
      const report = await fs.readFile(file, 'utf8');
      await fs.writeFile(
        file,
        report.replace('<body>', '<body><div class="callout"><b>Blocked on self-check</b></div>'),
      );
    };

    it('keeps API replies on their original billing connection and charges only the resumed cost delta', async () => {
      const made = await world({
        reviews: [95],
        outcomes: { refine: { report: ASKS, keepBadge: true, reportedCostUsd: 0.01 } },
        replies: [{ reportedCostUsd: 0.016, report: COMPLETED('API reply completed') }],
      });
      const credentialFile = path.join(directory, 'api-key');
      const configPath = path.join(directory, 'connections.json');
      await fs.writeFile(credentialFile, 'sk-ant-private-api-fixture', { mode: 0o600 });
      await fs.writeFile(
        configPath,
        JSON.stringify({
          connections: [
            {
              id: 'api',
              name: 'API fixture',
              billingMode: 'api',
              credentialFile,
              workspaceId: 'wrkspc_fixture',
              maxBudgetUsd: 0.5,
            },
          ],
        }),
      );
      const instance = await daemon(made.dbPath, {
        modelDiscovery: {
          claude: {
            configPath,
            dataDir: path.join(directory, 'data'),
            homeDir: path.join(directory, 'agents-home'),
          },
        },
      });
      const db = instance.app.db!.getDatabase();
      const pipelines = new PipelineStore(db);
      const pipeline = pipelines.getDefaultPipeline()!;
      pipelines.updatePipeline(pipeline.id, { refine: { parameters: { connection: 'api' } } });
      const projectId = await stage(instance, made.root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect((await execution(instance, projectId)).haltReason).toBe('NEEDS_OWNER_DECISION');
      const asked = new ExecutionStore(db).list({ projectId })[0]!;
      expect(asked.connection).toMatchObject({
        id: 'api',
        billingMode: 'api',
        workspaceId: 'wrkspc_fixture',
      });
      expect(asked.reportedCostUsd).toBe(0.01);
      // An edited pipeline reaches later tasks; this session keeps its frozen API route.
      pipelines.updatePipeline(pipeline.id, {
        refine: { parameters: { connection: 'subscription' } },
      });
      expect((await reply(instance, projectId, 'Continue with the API fixture.')).statusCode).toBe(
        200,
      );
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      const turn = new ExecutionStore(db)
        .list({ projectId })
        .find((record) => record.continuesExecutionId === asked.id)!;
      expect(turn.connection).toEqual(asked.connection);
      expect(turn.reportedCostUsd).toBe(0.016);
      expect(new CostLedgerStore(db).getById(turn.id)).toMatchObject({
        apiCostUsd: 0.006,
        isEstimated: true,
      });
      expect(turn.env.ANTHROPIC_API_KEY).toBe('[redacted]');
      expect(turn.args).toContain('--bare');
      expect(turn.args).toContain('--max-budget-usd');
      expect(JSON.stringify(new ExecutionStore(db).list({ projectId }))).not.toContain(
        'sk-ant-private-api-fixture',
      );
    }, 60_000);

    it('refuses to resume a Claude session after its native subscription account changes', async () => {
      const { controlDir, instance, projectId } = await haltedAsking('refine');
      const config = path.join(controlDir, 'control.json');
      const control = JSON.parse(await fs.readFile(config, 'utf8'));
      await fs.writeFile(config, JSON.stringify({ ...control, authEmail: 'other@example.test' }));
      const before = await calls(controlDir);
      const response = await reply(instance, projectId, 'Keep working.');
      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toContain('account/workspace changed');
      expect(await calls(controlDir)).toEqual(before);
      expect((await execution(instance, projectId)).state).toBe('halted');
    }, 60_000);

    it('resumes a Claude session with the reply, and the task goes on to Done', async () => {
      const { root, remote, controlDir, instance, projectId, asked } = await haltedAsking('refine');
      const answered = await reply(instance, projectId, '  Use the executions table.  ');
      expect(answered.statusCode).toBe(200);
      expect(answered.json().data.message).toContain('Reply sent');
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      // The exact command: the stage's own flags, the stored session, and the reply as the prompt.
      const invoked = await calls(controlDir);
      expect(invoked[1]).toEqual([
        'claude',
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--plugin-dir',
        PHASE_PLUGIN_DIR,
        '--model',
        'claude-opus-5-5',
        '--effort',
        'high',
        '--permission-mode',
        'auto',
        '--json-schema',
        JSON.stringify(OUTCOME_REPORT_SCHEMA),
        '--output-format',
        'stream-json',
        '--verbose',
        '--resume',
        asked.sessionId,
        '-p',
        '--',
        `Use the executions table.\n\n${OUTCOME_INSTRUCTION}`,
      ]);
      // The halted phase was not started again from its slash command.
      expect(await slashCalls(controlDir, '/refine-report')).toBe(1);

      const records = await recordsOf(instance, projectId);
      const turn = records.find((record) => record.continuesExecutionId === asked.id)!;
      expect(turn).toMatchObject({
        phase: 'refine',
        sessionId: asked.sessionId,
        haltReason: null,
        reported: true,
        tokens: { inputTokens: 1000, outputTokens: 500 },
      });
      expect(turn.id).not.toBe(asked.id);
      expect(records.filter((record) => record.continuesExecutionId !== null)).toHaveLength(1);
      // Its own transcript, under its own execution ID.
      const transcript = await instance.app.inject({
        method: 'GET',
        url: `/api/executions/${turn.id}/transcript`,
      });
      expect(JSON.stringify(transcript.json().data)).toContain('reply to refine');
      // The reply is on the run's record of what the operator did.
      const resolutions = new DrainRunStore(instance.app.db!.getDatabase()).latest()!.resolutions;
      expect(resolutions).toEqual([
        expect.objectContaining({
          action: 'reply',
          reply: 'Use the executions table.',
          haltReason: 'NEEDS_OWNER_DECISION',
        }),
      ]);
      expect(git(remote, ['show', `main:docs/tasks/${REPORT}`])).toMatch(/">Done</);
      expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Done');
    }, 60_000);

    it('takes an implement that asks through a reply in its own Codex session to Done on origin, with what its record holds and a record and a transcript for every turn', async () => {
      const { root, remote, controlDir, instance, projectId, asked } =
        await haltedAsking('implement');
      const first = (await calls(controlDir)).find((call) =>
        call.at(-1)!.startsWith('/implement-report'),
      )!;
      const schemaFile = first[first.indexOf('--output-schema') + 1];
      expect(asked.tokens).toMatchObject({ inputTokens: 1200, outputTokens: 300 });
      // What the session ran with is on its record. It is made unlike the pipeline here, so the
      // command below can only have come from the record.
      sql(
        instance,
        'UPDATE executions SET model = ?, effort = ?, sandbox = ? WHERE id = ?',
        'gpt-recorded',
        'low',
        'workspace-write',
        asked.id,
      );

      expect((await reply(instance, projectId, 'Yes, add the column.')).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      const turnCall = (await calls(controlDir)).find((call) => call[2] === 'resume')!;
      expect(turnCall).toEqual([
        'codex',
        'exec',
        'resume',
        '--model',
        'gpt-recorded',
        '-c',
        'model_reasoning_effort="low"',
        '-c',
        'sandbox_mode="workspace-write"',
        '--output-schema',
        schemaFile,
        '--json',
        '--',
        asked.sessionId,
        `Yes, add the column.\n\n${OUTCOME_INSTRUCTION}`,
      ]);
      expect(await slashCalls(controlDir, '/implement-report')).toBe(1);
      const turn = (await recordsOf(instance, projectId)).find(
        (record) => record.continuesExecutionId === asked.id,
      )!;
      // Codex reported the session's total (2,400 and 600); the row holds this turn's part.
      expect(turn).toMatchObject({
        phase: 'implement',
        model: 'gpt-recorded',
        sessionId: asked.sessionId,
        tokens: { inputTokens: 1200, outputTokens: 300 },
      });

      // On to the end: the report is Done on origin, and nothing is left behind.
      expect(git(remote, ['show', `main:docs/tasks/${REPORT}`])).toMatch(
        /<b>Status<\/b> <span class="badge[^"]*">Done</,
      );
      expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Done');
      expect(git(root, ['status', '--porcelain'])).toBe('');
      expect(git(root, ['rev-parse', 'main'])).toBe(git(remote, ['rev-parse', 'main']));

      // Every turn of the task has a record with its session, oldest first.
      const records = (await recordsOf(instance, projectId)).reverse();
      expect(
        records.map((record) => [record.phase, record.continuesExecutionId, record.haltReason]),
      ).toEqual([
        ['refine', null, null],
        ['implement', null, 'NEEDS_OWNER_DECISION'],
        ['implement', asked.id, null],
        ['review', null, null],
      ]);
      const sessions = records.map((record) => record.sessionId);
      expect(sessions).toEqual([
        expect.any(String),
        asked.sessionId,
        asked.sessionId,
        expect.any(String),
      ]);
      // Three sessions in all: the reply went on in the one that asked, and nowhere else.
      expect(new Set(sessions).size).toBe(3);
      // And each has a transcript of its own, which holds what that turn said.
      const said = [
        `[fake claude] refine ${REPORT}`,
        `[fake codex] implement ${REPORT}`,
        '[fake codex] reply to implement: Yes, add the column.',
        `[fake codex] review ${REPORT}`,
      ];
      for (const [index, record] of records.entries()) {
        const transcript = await instance.app.inject({
          method: 'GET',
          url: `/api/executions/${record.id}/transcript`,
        });
        expect(transcript.statusCode).toBe(200);
        const page = transcript.json().data as { lines: unknown[] };
        expect(page.lines.length).toBeGreaterThan(0);
        expect(JSON.stringify(page.lines)).toContain(said[index]);
        for (const other of said.filter((_text, at) => at !== index)) {
          expect(JSON.stringify(page.lines)).not.toContain(other);
        }
      }
    }, 60_000);

    it('halts again when the turn leaves the badge alone, and a second reply continues the same session', async () => {
      const { controlDir, instance, projectId, asked } = await haltedAsking('refine', {
        replies: [
          { keepBadge: true, report: COMPLETED('I looked, and did not write the file.') },
          {},
        ],
      });
      expect((await reply(instance, projectId, 'Go on.')).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect(await haltOf(instance, projectId)).toMatchObject({
        reason: 'STATUS_UNCHANGED',
        agentSummary: 'I looked, and did not write the file.',
      });
      const [firstTurn] = await recordsOf(instance, projectId);
      expect(firstTurn).toMatchObject({
        continuesExecutionId: asked.id,
        haltReason: 'STATUS_UNCHANGED',
      });

      expect((await reply(instance, projectId, 'Write it now.')).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      const records = await recordsOf(instance, projectId);
      const secondTurn = records.find((record) => record.continuesExecutionId === firstTurn!.id)!;
      expect(secondTurn).toMatchObject({ phase: 'refine', sessionId: asked.sessionId });
      const resumes = (await calls(controlDir)).filter((call) => call.includes('--resume'));
      expect(resumes.map((call) => call[call.indexOf('--resume') + 1])).toEqual([
        asked.sessionId,
        asked.sessionId,
      ]);
      expect(await slashCalls(controlDir, '/refine-report')).toBe(1);
    }, 60_000);

    it('refuses a reply that has no text, no session, or a harness that cannot continue one', async () => {
      const { root, controlDir, instance, asked, projectId } = await haltedAsking('refine');
      const spawned = (await calls(controlDir)).length;

      for (const text of [undefined, '', '   ']) {
        const refused = await reply(instance, projectId, text);
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error.message).toContain('needs its text');
      }
      expect((await reply(instance, projectId, 7)).statusCode).toBe(400);

      // A harness with no verified resume.
      sql(instance, "UPDATE executions SET harness = 'unknown' WHERE id = ?", asked.id);
      const noResume = await reply(instance, projectId, 'Go on.');
      expect(noResume.statusCode).toBe(409);
      expect(noResume.json().error.message).toContain('Reply is not available for unknown stages');
      sql(instance, "UPDATE executions SET harness = 'claude' WHERE id = ?", asked.id);

      // No stored session: there is nothing to continue, and a new session is never started.
      sql(instance, 'UPDATE executions SET session_id = NULL WHERE id = ?', asked.id);
      const noSession = await reply(instance, projectId, 'Go on.');
      expect(noSession.statusCode).toBe(409);
      expect(noSession.json().error.message).toContain('stored no session ID');

      // Nothing ran, nothing was recorded, and the halt is where it was.
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(await execution(instance, projectId)).toMatchObject({
        state: 'halted',
        haltReason: 'NEEDS_OWNER_DECISION',
      });
      expect(await haltOf(instance, projectId)).toMatchObject({ reason: 'NEEDS_OWNER_DECISION' });
      expect(new DrainRunStore(instance.app.db!.getDatabase()).latest()!.resolutions).toEqual([]);
      expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Open');
    }, 60_000);

    it.each([
      ['another session answers', { session: 'someone-elses-session' }, 'someone-elses-session'],
      ['the turn names no session', { noSession: true }, 'without naming its session'],
    ])(
      'halts as SESSION_LOST when %s, and runs nothing after it',
      async (_name, scripted, inMessage) => {
        const { root, remote, controlDir, instance, projectId, asked, before } = await haltedAsking(
          'refine',
          {
            replies: [scripted],
          },
        );
        const sent = Date.now();
        expect((await reply(instance, projectId, 'Go on.')).statusCode).toBe(200);
        await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
        // The stand-in waits 20 s after another session answers: it was stopped, not waited for.
        expect(Date.now() - sent).toBeLessThan(15_000);

        const run = await execution(instance, projectId);
        expect(run.haltReason).toBe('SESSION_LOST');
        expect(run.message).toContain(inMessage);
        expect(run.message).toContain(asked.sessionId);
        const [turn] = await recordsOf(instance, projectId);
        // The turn stores no session: not the other one, which nothing may ever continue.
        expect(turn).toMatchObject({
          continuesExecutionId: asked.id,
          haltReason: 'SESSION_LOST',
          sessionId: null,
        });
        const spawned = (await calls(controlDir)).length;
        expect(spawned).toBe(2);

        // The session is gone: a reply has nothing to go to. A retry starts the phase again.
        const again = await reply(instance, projectId, 'Hello?');
        expect(again.statusCode).toBe(409);
        expect(again.json().error.message).toContain('SESSION_LOST halt cannot be answered');
        expect((await calls(controlDir)).length).toBe(spawned);
        if ('session' in scripted) {
          // Stopped before it did anything: the report is as the halt left it.
          expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Open');
        }
        // Nothing was committed and nothing was pushed.
        expect(git(root, ['rev-parse', 'HEAD'])).toBe(before.head);
        expect(git(remote, ['rev-parse', 'main'])).toBe(before.origin);
        expect(git(remote, ['rev-list', '--count', '--all'])).toBe('1');
      },
      60_000,
    );

    it('never replies to the session that answered in place of the agent’s, also after a retry', async () => {
      // Implement moves the badge to In progress, as its skill does first, and then asks.
      const { root, controlDir, instance, projectId, asked } = await haltedAsking('implement', {
        outcomes: { implement: { report: ASKS, badge: 'In progress' } },
        replies: [{ session: 'someone-elses-session' }],
      });
      expect((await reply(instance, projectId, 'Go on.')).statusCode).toBe(200);
      await waitFor(
        async () => (await execution(instance, projectId)).haltReason === 'SESSION_LOST',
      );
      const [lost] = await recordsOf(instance, projectId);
      expect(lost).toMatchObject({ continuesExecutionId: asked.id, sessionId: null });

      // A retry cannot dispatch from a report blocked on its self-check: it halts on the report,
      // and that halt is one a reply may answer.
      await blockOnSelfCheck(root);
      const retried = await instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'retry', taskId: 'E2E·1' },
      });
      expect(retried.statusCode).toBe(200);
      await waitFor(
        async () => (await execution(instance, projectId)).haltReason === 'BLOCKED_SELF_CHECK',
      );
      const spawned = (await calls(controlDir)).length;

      const refused = await reply(instance, projectId, 'Are you there?');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toContain('was answered by another session');
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(JSON.stringify(await calls(controlDir))).not.toContain('someone-elses-session');
      expect((await execution(instance, projectId)).haltReason).toBe('BLOCKED_SELF_CHECK');
    }, 60_000);

    it('answers a halt read from the report in the session of the last agent that worked on the task', async () => {
      const { root, controlDir, instance, asked, projectId } = await haltedAsking('implement', {
        outcomes: { implement: { report: ASKS, badge: 'In progress' } },
      });
      // A retry cannot dispatch from a report blocked on its self-check: the run halts on the
      // report before it starts anything, so this halt is on no execution's record.
      await blockOnSelfCheck(root);
      const retried = await instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'retry', taskId: 'E2E·1' },
      });
      expect(retried.statusCode).toBe(200);
      await waitFor(
        async () => (await execution(instance, projectId)).haltReason === 'BLOCKED_SELF_CHECK',
      );

      expect((await reply(instance, projectId, 'Yes, add the column.')).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      const turn = (await calls(controlDir)).find((call) => call[2] === 'resume')!;
      expect(turn.at(-2)).toBe(asked.sessionId);
      expect(await slashCalls(controlDir, '/implement-report')).toBe(1);
    }, 60_000);

    it('keeps an accepted reply when a later request is refused', async () => {
      const { controlDir, instance, projectId } = await haltedAsking('refine');
      expect((await reply(instance, projectId, 'Use the executions table.')).statusCode).toBe(200);
      // Held at the next step of the run, so the reply waits to be taken.
      expect(
        (await instance.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/pause` }))
          .statusCode,
      ).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'paused');
      // The run is not halted: both are refused, and neither may drop the reply.
      expect((await reply(instance, projectId, 'A second answer.')).statusCode).toBe(409);
      const retry = await instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'retry', taskId: 'E2E·1' },
      });
      expect(retry.statusCode).toBe(409);
      expect(
        (
          await instance.app.inject({
            method: 'POST',
            url: `/api/projects/${projectId}/run/resume`,
          })
        ).statusCode,
      ).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      const invoked = await calls(controlDir);
      const resumes = invoked.filter((call) => call.includes('--resume'));
      expect(resumes).toHaveLength(1);
      expect(resumes[0]!.at(-1)).toContain('Use the executions table.');
      expect(await slashCalls(controlDir, '/refine-report')).toBe(1);
    }, 60_000);

    it.each(['refine', 'implement'] as const)(
      'sends a reply that begins with a hyphen as the message, not as an option (%s)',
      async (phase) => {
        const { controlDir, instance, projectId } = await haltedAsking(phase);
        const text = '- Use the executions table.\n-- And yes, add the column.';
        expect((await reply(instance, projectId, text)).statusCode).toBe(200);
        await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
        const turn = (await calls(controlDir)).find(
          (call) => call.includes('--resume') || call[2] === 'resume',
        )!;
        expect(turn.at(-1)).toBe(`${text}\n\n${OUTCOME_INSTRUCTION}`);
        // The options end before the positional arguments.
        expect(turn.at(phase === 'refine' ? -2 : -3)).toBe('--');
      },
      60_000,
    );

    it('refuses a reply to a halt raised in finalize, whatever its reason', async () => {
      const { root, remote, controlDir, dbPath } = await world({ reviews: [95], block: 'review' });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      // The remote goes away while the review runs, so finalize cannot fetch.
      await waitFor(() => existsSync(path.join(controlDir, 'blocked-review')));
      await fs.rename(remote, `${remote}.away`);
      await fs.writeFile(path.join(controlDir, 'release'), '');
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      const halted = await execution(instance, projectId);
      // No harness failed: the reason is the fallback of a failure outside the Git classes.
      expect(halted.haltReason).toBe('HARNESS_EXECUTION_FAILED');
      expect(halted.message).toContain('git fetch');
      await fs.rename(`${remote}.away`, remote);
      const spawned = (await calls(controlDir)).length;

      const refused = await reply(instance, projectId, 'Please try the push again.');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toContain("did not follow an agent's execution");
      expect((await calls(controlDir)).length).toBe(spawned);
      expect((await execution(instance, projectId)).haltReason).toBe('HARNESS_EXECUTION_FAILED');
      expect(
        (await recordsOf(instance, projectId)).every((r) => r.continuesExecutionId === null),
      ).toBe(true);

      // The halt is still there to be retried, and the retry finishes the task.
      const retried = await instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'retry', taskId: 'E2E·1' },
      });
      expect(retried.statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      expect((await calls(controlDir)).length).toBe(spawned);
    }, 60_000);

    it('refuses a reply when the newest execution halted earlier for the same reason as this halt', async () => {
      // Refine does its work, then exits 1: its record holds HARNESS_EXECUTION_FAILED.
      const { root, controlDir, dbPath } = await world({
        reviews: [95],
        outcomes: { refine: { exitAfter: 1 } },
      });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      const [refine] = await recordsOf(instance, projectId);
      expect(refine).toMatchObject({ phase: 'refine', haltReason: 'HARNESS_EXECUTION_FAILED' });
      const first = await haltOf(instance, projectId);
      expect(first).toMatchObject({ reason: 'HARNESS_EXECUTION_FAILED', executionId: refine!.id });

      // The task's pipeline copy is given a sandbox Codex does not list, so implement cannot be
      // started: the next halt has the same reason, and no agent ran for it.
      const row = instance.app
        .db!.getDatabase()
        .prepare('SELECT id, pipeline_snapshot FROM queue_items')
        .get() as { id: string; pipeline_snapshot: string };
      const snapshot = JSON.parse(row.pipeline_snapshot);
      snapshot.implement.sandbox = 'not-a-mode';
      sql(
        instance,
        'UPDATE queue_items SET pipeline_snapshot = ? WHERE id = ?',
        JSON.stringify(snapshot),
        row.id,
      );
      const retried = await instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action: 'retry', taskId: 'E2E·1' },
      });
      expect(retried.statusCode).toBe(200);
      await waitFor(
        async () =>
          (await execution(instance, projectId)).state === 'halted' &&
          (await haltOf(instance, projectId)).timestamp !== first.timestamp,
      );
      const second = await haltOf(instance, projectId);
      expect(second.reason).toBe('HARNESS_EXECUTION_FAILED');
      expect(String(second.message)).toContain('sandbox');
      // The halt names an execution that never started; the newest record is still refine's.
      expect(second.executionId).not.toBe(refine!.id);
      expect((await recordsOf(instance, projectId))[0]!.id).toBe(refine!.id);
      const spawned = (await calls(controlDir)).length;

      const refused = await reply(instance, projectId, 'Please go on.');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toContain("did not follow an agent's execution");
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(JSON.stringify(await calls(controlDir))).not.toContain('--resume');
    }, 60_000);

    it('refuses a reply while another unfinished task is ahead in the queue', async () => {
      const { root, controlDir, dbPath } = await world({
        reviews: [95],
        outcomes: { refine: { report: ASKS, keepBadge: true } },
      });
      // A second report, queued behind the first.
      const other = 'task-e2e-other.html';
      await fs.writeFile(
        path.join(root, 'docs', 'tasks', other),
        '<html><body><div class="eyebrow">Issue · Task</div><h1>Another report</h1>' +
          '<div class="meta-row"><span><b>ID</b> — #E2E·2</span><span><b>Status</b> <span class="badge">Open</span></span></div>' +
          '</body></html>',
      );
      git(root, ['add', '.']);
      git(root, ['commit', '-q', '-m', 'second report']);
      git(root, ['push', '-q', 'origin', 'main']);
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      const staged = await instance.app.inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: [{ id: 'E2E·2', href: other, milestoneId: 'e2e', milestoneTitle: 'E2E' }],
        },
      });
      expect(staged.statusCode).toBe(201);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect(await haltOf(instance, projectId)).toMatchObject({ taskId: 'E2E·1' });
      const spawned = (await calls(controlDir)).length;

      // The queue can be reordered while the run is halted. The run takes it from the top.
      const queueIds = (
        (
          await instance.app.inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })
        ).json().data.items as { id: string; queueId: string }[]
      ).map((item) => item.queueId);
      const reorder = (ids: string[]) =>
        instance.app.inject({
          method: 'PUT',
          url: '/api/queue/reorder',
          payload: { projectId, queueIds: ids },
        });
      expect((await reorder([...queueIds].reverse())).statusCode).toBe(200);

      const refused = await reply(instance, projectId, 'Use the executions table.');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toContain('Task E2E·2 is ahead of E2E·1 in the queue');
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(await haltOf(instance, projectId)).toMatchObject({
        taskId: 'E2E·1',
        reason: 'NEEDS_OWNER_DECISION',
      });
      expect(new DrainRunStore(instance.app.db!.getDatabase()).latest()!.resolutions).toEqual([]);

      // With the halted task first again, the same reply is the next thing the run does.
      expect((await reorder(queueIds)).statusCode).toBe(200);
      expect((await reply(instance, projectId, 'Use the executions table.')).statusCode).toBe(200);
      await waitFor(async () =>
        (await calls(controlDir)).some((call) => call.includes('--resume')),
      );
      await waitFor(async () => (await execution(instance, projectId)).state !== 'running');
      // The first task's refine was not started again; its session was continued once.
      const invoked = await calls(controlDir);
      expect(
        invoked.filter(
          (call) => call.at(-1)!.startsWith(`/refine-report`) && call.at(-1)!.includes(REPORT),
        ),
      ).toHaveLength(1);
      expect(invoked.filter((call) => call.includes('--resume'))).toHaveLength(1);
    }, 60_000);

    it('keeps a failed turn’s reason, and a commit made in a turn', async () => {
      const { instance, projectId, asked } = await haltedAsking('refine', {
        replies: [
          { exit: 3 },
          { commit: true, keepBadge: true, report: COMPLETED('Committed my notes.') },
        ],
      });
      expect((await reply(instance, projectId, 'Go on.')).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      const failed = await execution(instance, projectId);
      expect(failed.haltReason).toBe('HARNESS_EXECUTION_FAILED');
      expect(failed.message).toContain('exit code 3');

      // A failed turn can be answered again. This one commits, and leaves the badge alone.
      expect((await reply(instance, projectId, 'Try again.')).statusCode).toBe(200);
      await waitFor(
        async () =>
          (await execution(instance, projectId)).state === 'halted' &&
          (await execution(instance, projectId)).haltReason !== 'HARNESS_EXECUTION_FAILED',
      );
      expect(await haltOf(instance, projectId)).toMatchObject({
        reason: 'UNAUTHORIZED_COMMITS_DETECTED',
        agentSummary: 'Committed my notes.',
      });
      const records = await recordsOf(instance, projectId);
      expect(records.map((record) => record.haltReason)).toEqual([
        'UNAUTHORIZED_COMMITS_DETECTED',
        'HARNESS_EXECUTION_FAILED',
        'NEEDS_OWNER_DECISION',
      ]);
      expect(records[0]!.continuesExecutionId).toBe(records[1]!.id);
      expect(records[1]!.continuesExecutionId).toBe(asked.id);
    }, 60_000);

    it('refuses a reply to a review halt and to a git halt', async () => {
      const capped = await world({ reviews: [70, 60, 50] });
      const first = await daemon(capped.dbPath);
      const projectId = await stage(first, capped.root);
      expect((await start(first, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(first, projectId)).state === 'halted');
      expect((await execution(first, projectId)).haltReason).toBe('REWORK_CAP_EXCEEDED');
      const review = await reply(first, projectId, 'Pass it.');
      expect(review.statusCode).toBe(409);
      expect(review.json().error.message).toContain(
        'REWORK_CAP_EXCEEDED halt cannot be answered with a reply',
      );
      expect((await execution(first, projectId)).haltReason).toBe('REWORK_CAP_EXCEEDED');
      await first.stop();
      daemons.splice(daemons.indexOf(first), 1);

      const committed = await world({
        reviews: [95],
        outcomes: {
          refine: {
            report: COMPLETED('Done.'),
            commit: true,
            writes: { 'src/stray.txt': 'not the report' },
          },
        },
      });
      const second = await daemon(committed.dbPath);
      const committedId = await stage(second, committed.root);
      expect((await start(second, committedId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(second, committedId)).state === 'halted');
      const refused = await reply(second, committedId, 'Keep the commit.');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toContain(
        'UNAUTHORIZED_COMMITS_DETECTED halt cannot be answered with a reply',
      );
    }, 90_000);

    it('resumes the same session after a daemon restart', async () => {
      const { controlDir, dbPath, instance, asked, projectId } = await haltedAsking('refine');
      await instance.stop();
      daemons.splice(daemons.indexOf(instance), 1);

      const second = await daemon(dbPath);
      expect(await haltOf(second, projectId)).toMatchObject({ reason: 'NEEDS_OWNER_DECISION' });
      expect((await reply(second, projectId, 'Use the executions table.')).statusCode).toBe(200);
      await waitFor(async () => (await execution(second, projectId)).state === 'completed');
      const resume = (await calls(controlDir)).find((call) => call.includes('--resume'))!;
      expect(resume[resume.indexOf('--resume') + 1]).toBe(asked.sessionId);
      expect(await slashCalls(controlDir, '/refine-report')).toBe(1);
    }, 60_000);

    it.each([
      ['refine', '--resume', 'claude'],
      ['implement', '--output-schema', 'codex'],
    ] as const)(
      'refuses a reply to %s when the installed CLI’s resume command lacks %s',
      async (phase, flag, binary) => {
        const { controlDir, instance, projectId } = await haltedAsking(phase, {
          resumeHelpWithout: flag,
        });
        const spawned = (await calls(controlDir)).length;
        const refused = await reply(instance, projectId, 'Go on.');
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error.message).toContain('Reply preflight failed');
        expect(refused.json().error.message).toMatch(new RegExp(`${binary} .*9\\.9\\.9`));
        expect(refused.json().error.message).toContain(`does not accept ${flag}`);
        expect((await calls(controlDir)).length).toBe(spawned);
        expect((await execution(instance, projectId)).haltReason).toBe('NEEDS_OWNER_DECISION');
      },
      60_000,
    );

    it('counts a review’s reply turn as a round only when it moved the badge', async () => {
      // The first review fails the round (70) and also asks; the reply turn fails it again (60).
      const { root, dbPath } = await world({
        reviews: [70, 60, 95],
        outcomes: { review: { report: ASKS } },
        replies: [{}],
      });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      const [asked] = await recordsOf(instance, projectId);
      expect(asked).toMatchObject({
        phase: 'review',
        haltReason: 'NEEDS_OWNER_DECISION',
        reviewVerdict: 'failed',
      });

      expect((await reply(instance, projectId, 'Send it back as it is.')).statusCode).toBe(200);
      // Rework runs, and the next review asks again: the run halts on it.
      await waitFor(
        async () =>
          (await execution(instance, projectId)).state === 'halted' &&
          (await recordsOf(instance, projectId)).length > 4,
      );
      const records = await recordsOf(instance, projectId);
      const turn = records.find((record) => record.continuesExecutionId === asked!.id)!;
      // The badge was at In progress before the turn and after it: one round, not two.
      expect(turn).toMatchObject({ phase: 'review', reviewVerdict: null, reviewConfidence: null });
      expect(
        records.filter((record) => record.phase === 'review').map((r) => r.reviewVerdict),
      ).toEqual(['promoted', null, 'failed']);
    }, 60_000);
  });
  describe('a stage runs the skill it names (M8.5·2)', () => {
    const SKILL = 'strict-review';
    const inject =
      (instance: DaemonServerInstance, method: 'GET' | 'POST' | 'PUT', url: string) =>
      (payload?: Record<string, unknown>) =>
        instance.app.inject({ method, url, ...(payload ? { payload } : {}) });
    /** Stores a second review skill and makes the default pipeline's review stage name it. */
    const reviewWithOwnSkill = async (instance: DaemonServerInstance) => {
      const created = await inject(
        instance,
        'POST',
        '/api/skills',
      )({
        key: SKILL,
        name: 'Strict review',
        description: 'Reviews strictly.',
        body: '# Strict review\n',
      });
      expect(created.statusCode).toBe(201);
      const pipelines = (await inject(instance, 'GET', '/api/pipelines')()).json().data as {
        id: string;
        isDefault: boolean;
      }[];
      const { id } = pipelines.find((pipeline) => pipeline.isDefault)!;
      const updated = await inject(
        instance,
        'PUT',
        `/api/pipelines/${id}`,
      )({
        review: { skill: SKILL },
      });
      expect(updated.statusCode).toBe(200);
      return id;
    };
    /** Each execution of the task, oldest first: its phase and the skill it was started with. */
    const skillsRun = async (instance: DaemonServerInstance, projectId: string) =>
      (
        (
          await inject(
            instance,
            'GET',
            `/api/executions?projectId=${projectId}&taskId=${encodeURIComponent('E2E·1')}`,
          )()
        ).json().data as {
          phase: string;
          skillKey: string | null;
          skillVersion: number | null;
          continuesExecutionId: string | null;
        }[]
      )
        .reverse()
        .map((record) => [record.phase, record.skillKey, record.skillVersion]);
    const commands = async (controlDir: string) =>
      (await calls(controlDir)).map((call) => call.at(-1)!.split('\n')[0]!.split(' ')[0]);

    it('runs the review stage’s own skill, and records each execution’s skill and version', async () => {
      const { root, controlDir, dbPath } = await world({
        reviews: [70, 95],
        block: 'rework',
        skills: { [SKILL]: 'review' },
      });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      await reviewWithOwnSkill(instance);

      expect((await start(instance, projectId)).statusCode).toBe(202);
      // Rework is held below. Whatever these checks do, it is let go again: a stand-in that is
      // never released outlives the test, and the run it holds cannot be ended.
      try {
        await waitFor(() => existsSync(path.join(controlDir, 'blocked-rework')));
        // The three other phases run their built-in; the review runs the skill its stage names.
        expect(await commands(controlDir)).toEqual([
          '/refine-report',
          '/implement-report',
          `/${SKILL}`,
          '/address-report-review',
        ]);
        const reviewCall = (await calls(controlDir))[2]!;
        expect(reviewCall.at(-1)).toBe(
          `${withUnattendedRun(`/${SKILL} ${path.join(root, 'docs', 'tasks', REPORT)}`)}\n\n${REVIEW_OUTCOME_INSTRUCTION}`,
        );

        // The skill is saved again while the run goes on: the next execution records the new version.
        const saved = await inject(
          instance,
          'PUT',
          `/api/skills/${SKILL}`,
        )({
          body: '# Strict review\n\nStricter.\n',
        });
        expect(saved.json().data.version).toBe(2);
      } finally {
        await fs.writeFile(path.join(controlDir, 'release'), '');
      }
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      expect(await skillsRun(instance, projectId)).toEqual([
        ['refine', 'refine-report', 1],
        ['implement', 'implement-report', 1],
        ['review', SKILL, 1],
        ['rework', 'address-report-review', 1],
        ['review', SKILL, 2],
      ]);
      expect(
        (await commands(controlDir)).filter((command) => command === '/review-report'),
      ).toEqual([]);
      expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Done');
    }, 60_000);

    it('runs each of the four stages’ own skill, and records it', async () => {
      const OWN = {
        refine: 'own-refine',
        implement: 'own-implement',
        review: 'own-review',
        rework: 'own-rework',
      };
      const { root, controlDir, dbPath } = await world({
        reviews: [70, 95],
        skills: Object.fromEntries(Object.entries(OWN).map(([phase, key]) => [key, phase])),
      });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      for (const key of Object.values(OWN)) {
        const created = await inject(
          instance,
          'POST',
          '/api/skills',
        )({
          key,
          name: key,
          description: `Stands in for a phase’s skill.`,
          body: `# ${key}\n`,
        });
        expect(created.statusCode).toBe(201);
      }
      const pipelines = (await inject(instance, 'GET', '/api/pipelines')()).json().data as {
        id: string;
        isDefault: boolean;
      }[];
      const { id } = pipelines.find((pipeline) => pipeline.isDefault)!;
      const updated = await inject(
        instance,
        'PUT',
        `/api/pipelines/${id}`,
      )(Object.fromEntries(Object.entries(OWN).map(([phase, skill]) => [phase, { skill }])));
      expect(updated.statusCode).toBe(200);

      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      // Every phase sends the command of the skill its own stage names, and no built-in.
      expect(await commands(controlDir)).toEqual([
        '/own-refine',
        '/own-implement',
        '/own-review',
        '/own-rework',
        '/own-review',
      ]);
      expect(await skillsRun(instance, projectId)).toEqual([
        ['refine', 'own-refine', 1],
        ['implement', 'own-implement', 1],
        ['review', 'own-review', 1],
        ['rework', 'own-rework', 1],
        ['review', 'own-review', 1],
      ]);
      expect(await statusOf(path.join(root, 'docs', 'tasks', REPORT))).toBe('Done');
    }, 60_000);

    it('runs each phase’s built-in skill for a task whose pipeline copy names no skill', async () => {
      const { root, controlDir, dbPath } = await world({
        reviews: [95],
        skills: { [SKILL]: 'review' },
      });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      const pipelineId = await reviewWithOwnSkill(instance);
      // The copy a task took before stages had a skill: the pipeline as it is, less the skills.
      const copy = (await inject(instance, 'GET', `/api/pipelines/${pipelineId}`)()).json()
        .data as Record<string, { skill?: string }>;
      expect(copy.review!.skill).toBe(SKILL);
      for (const phase of ['refine', 'implement', 'review', 'rework']) delete copy[phase]!.skill;
      const changed = instance.app
        .db!.getDatabase()
        .prepare(
          `UPDATE queue_items SET pipeline_snapshot = ?, pipeline_snapshot_at = CURRENT_TIMESTAMP
           WHERE pipeline_snapshot IS NULL`,
        )
        .run(JSON.stringify(copy)).changes;
      expect(changed).toBe(1);

      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      expect(await commands(controlDir)).toEqual([
        '/refine-report',
        '/implement-report',
        '/review-report',
      ]);
      expect(await skillsRun(instance, projectId)).toEqual([
        ['refine', 'refine-report', 1],
        ['implement', 'implement-report', 1],
        ['review', 'review-report', 1],
      ]);
    }, 60_000);

    it('records a reply turn with the skill of the execution it continues', async () => {
      const { root, controlDir, dbPath } = await world({
        reviews: [95],
        skills: { [SKILL]: 'review' },
        outcomes: { review: { report: ASKS, keepBadge: true } },
        replies: [{}],
      });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      await reviewWithOwnSkill(instance);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect(await haltOf(instance, projectId)).toMatchObject({ reason: 'NEEDS_OWNER_DECISION' });
      // Saved again before the reply: the turn continues the session version 1 started.
      await inject(instance, 'PUT', `/api/skills/${SKILL}`)({ body: '# Strict review\n\nMore.\n' });

      const reply = () =>
        inject(
          instance,
          'POST',
          `/api/projects/${projectId}/run/resolve`,
        )({
          action: 'reply',
          taskId: 'E2E·1',
          reply: 'The executions table. Yes, one column.',
        });
      // The installed copy is now behind the stored skill: the run does not go on (M8.6·2).
      const reportFile = path.join(root, 'docs', 'tasks', REPORT);
      const reportBefore = await fs.readFile(reportFile, 'utf8');
      const refused = await reply();
      expect(refused.statusCode).toBe(409);
      // The default pipeline reviews on Codex.
      expect(refused.json().error.skills).toEqual([
        { phase: 'review', skill: SKILL, agent: 'codex', status: 'differs' },
      ]);
      expect(await haltOf(instance, projectId)).toMatchObject({ reason: 'NEEDS_OWNER_DECISION' });
      expect(await fs.readFile(reportFile, 'utf8')).toBe(reportBefore);
      await align(instance);

      const replied = await reply();
      expect(replied.statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      expect(await skillsRun(instance, projectId)).toEqual([
        ['refine', 'refine-report', 1],
        ['implement', 'implement-report', 1],
        ['review', SKILL, 1],
        ['review', SKILL, 1],
      ]);
      // The reply turn sent no command: the skill ran once.
      expect(
        (await commands(controlDir)).filter((command) => command === `/${SKILL}`),
      ).toHaveLength(1);
    }, 60_000);
  });

  describe('a run starts only on aligned skills (M8.6·2)', () => {
    it('refuses a start in a daemon that is told nothing about skills, and starts once they are installed', async () => {
      const { root, dbPath } = await world({ reviews: [95] });
      // The daemon as it ships: no setting, so the agents' folders are those the environment names.
      const envHome = path.join(directory, 'env-agents-home');
      vi.stubEnv('BAYMAX_AGENTS_HOME', envHome);
      const instance = await daemon(dbPath, { skillAlignment: undefined });
      const projectId = await stage(instance, root);
      const rawStart = () =>
        instance.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });

      const refused = await rawStart();
      expect(refused.statusCode).toBe(409);
      expect(
        (refused.json().error.skills as Array<Record<string, string>>).map((entry) => [
          entry.phase,
          entry.agent,
          entry.status,
        ]),
      ).toEqual([
        ['refine', 'claude', 'missing'],
        ['implement', 'codex', 'missing'],
        ['review', 'codex', 'missing'],
        ['rework', 'claude', 'missing'],
      ]);
      // A refused start leaves the project without a run.
      expect(
        (await instance.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run` }))
          .statusCode,
      ).toBe(404);
      expect(existsSync(envHome)).toBe(false);

      // Align writes where the check reads; then the same start runs to Done.
      await align(instance);
      expect(existsSync(path.join(envHome, '.codex', 'skills', 'review-report', 'SKILL.md'))).toBe(
        true,
      );
      expect((await rawStart()).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
    }, 60_000);

    it('refuses a start on an installed copy that differs from the stored skill, and takes it after Align (M8.7·1)', async () => {
      const { root, remote, controlDir, dbPath } = await world({ reviews: [95] });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      const rawStart = () =>
        instance.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
      const origin = git(remote, ['rev-parse', 'main']);
      const installed = path.join(
        directory,
        'agents-home',
        '.codex',
        'skills',
        'review-report',
        'SKILL.md',
      );

      // Every copy is installed; then a new version of one skill is stored.
      await align(instance);
      const behind = await fs.readFile(installed, 'utf8');
      const saved = await instance.app.inject({
        method: 'PUT',
        url: '/api/skills/review-report',
        payload: { body: '# Review report\n\nRead the whole diff first.\n' },
      });
      expect(saved.statusCode).toBe(200);

      // The default pipeline reviews on Codex, and Codex's copy is the older version.
      const refused = await rawStart();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.skills).toEqual([
        { phase: 'review', skill: 'review-report', agent: 'codex', status: 'differs' },
      ]);
      expect(refused.json().error.message).toContain(
        'review runs review-report on codex: the installed copy differs from the stored skill',
      );
      // Nothing started: no run, no agent, and the check wrote nothing.
      // A refused start leaves the project without a run.
      expect(
        (await instance.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run` }))
          .statusCode,
      ).toBe(404);
      expect(existsSync(path.join(controlDir, 'calls.log'))).toBe(false);
      expect(await fs.readFile(installed, 'utf8')).toBe(behind);
      expect(git(remote, ['rev-parse', 'main'])).toBe(origin);

      // Align writes the stored version; the same start is then taken and runs to Done.
      await align(instance);
      expect(await fs.readFile(installed, 'utf8')).toContain('Read the whole diff first.');
      expect((await rawStart()).statusCode).toBe(202);
      expect(await settled(instance, projectId)).toMatchObject({
        state: 'completed',
        haltReason: null,
      });
      expect((await calls(controlDir)).map((call) => call.at(-1)!.split(' ')[0])).toEqual([
        '/refine-report',
        '/implement-report',
        '/review-report',
      ]);
      expect(git(remote, ['show', `main:docs/tasks/${REPORT}`])).toMatch(
        /<b>Status<\/b> <span class="badge[^"]*">Done</,
      );
      expect(git(root, ['rev-parse', 'main'])).toBe(git(remote, ['rev-parse', 'main']));
    }, 60_000);
  });

  describe('skills are not installed while an agent is at work (M8.6·1)', () => {
    /**
     * A daemon on the test's own home, and one stored skill to write: `review-report` for Claude.
     * A start needs every skill aligned, so the copy is made to differ by a save after the start.
     */
    const aligned = async (dbPath: string) => {
      const home = path.join(directory, 'agents-home');
      const instance = await daemon(dbPath);
      const installed = path.join(home, '.claude', 'skills', 'review-report', 'SKILL.md');
      const apply = () =>
        instance.app.inject({
          method: 'POST',
          url: '/api/skill-alignment/apply',
          payload: { agents: ['claude'], keys: ['review-report'] },
        });
      const previewed = async () => {
        const response = await instance.app.inject({
          method: 'GET',
          url: '/api/skill-alignment?agent=claude&key=review-report',
        });
        expect(response.statusCode).toBe(200);
        return response.json().data.agents[0].files[0].status as string;
      };
      /** Saves a new version of the stored skill: the installed copy is now behind it. */
      const edit = async () => {
        const saved = await instance.app.inject({
          method: 'PUT',
          url: '/api/skills/review-report',
          payload: { description: 'Reviews a report, as edited during the run.' },
        });
        expect(saved.statusCode).toBe(200);
      };
      /** Every file under the stand-in home with its text, to see what an apply wrote. */
      const written = async () => {
        const files: Record<string, string> = {};
        for (const entry of await fs.readdir(home, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const file = path.join(entry.parentPath, entry.name);
          files[path.relative(home, file)] = await fs.readFile(file, 'utf8');
        }
        return files;
      };
      return { instance, installed, apply, previewed, edit, written };
    };
    const REFUSAL =
      'An agent is running: skills are not written while one is at work. Wait for the phase to end, or pause the run.';

    it('refuses while a phase runs, also once a pause is asked for, and allows it when the run is paused', async () => {
      const { root, controlDir, dbPath } = await world({ reviews: [95], block: 'implement' });
      const { instance, installed, apply, previewed, edit, written } = await aligned(dbPath);
      const projectId = await stage(instance, root);

      expect((await start(instance, projectId)).statusCode).toBe(202);
      const before = await written();
      const resume = () =>
        instance.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/resume` });
      // The implement phase is held below. Whatever these checks do, it is let go again.
      try {
        await waitFor(() => existsSync(path.join(controlDir, 'blocked-implement')));
        expect(instance.drainCoordinator!.isHarnessRunning()).toBe(true);
        await edit();
        const running = await apply();
        expect(running.statusCode).toBe(409);
        expect(running.json().error.message).toBe(REFUSAL);
        expect(await written()).toEqual(before);
        // The preview reads only, and answers.
        expect(await previewed()).toBe('differs');

        // A pause is recorded at once, but the phase goes on: the agent is still at work.
        expect(
          (
            await instance.app.inject({
              method: 'POST',
              url: `/api/projects/${projectId}/run/pause`,
            })
          ).statusCode,
        ).toBe(200);
        expect((await execution(instance, projectId)).state).toBe('paused');
        expect((await apply()).statusCode).toBe(409);
        expect(await written()).toEqual(before);
        expect(await previewed()).toBe('differs');
      } catch (error) {
        // A pause may have been asked for already; see below.
        await resume();
        throw error;
      } finally {
        await fs.writeFile(path.join(controlDir, 'release'), '');
      }

      // The run waits paused from here on. Whatever these checks do, it is resumed: a run that
      // stays paused cannot be ended by the cleanup, which would leave its daemon and folder.
      try {
        // The phase ends and the run waits between two phases: now the skill is written.
        await waitFor(() => !instance.drainCoordinator!.isHarnessRunning());
        expect((await execution(instance, projectId)).state).toBe('paused');
        expect(await previewed()).toBe('differs');
        const paused = await apply();
        expect(paused.statusCode).toBe(200);
        expect(paused.json().data.files[0]).toMatchObject({ action: 'replaced', path: installed });
        // The named file was written, and no other.
        const after = await written();
        const file = path.join('.claude', 'skills', 'review-report', 'SKILL.md');
        expect(after[file]).toContain('as edited during the run');
        expect({ ...after, [file]: before[file] }).toEqual(before);
        expect(await previewed()).toBe('same');
      } catch (error) {
        await resume();
        throw error;
      }

      expect((await resume()).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      expect(instance.drainCoordinator!.isHarnessRunning()).toBe(false);
    }, 60_000);

    it('allows it while the run is halted', async () => {
      const { root, dbPath } = await world({
        reviews: [95],
        outcomes: { review: { report: ASKS, keepBadge: true } },
      });
      const { instance, installed, apply, previewed, edit, written } = await aligned(dbPath);
      const projectId = await stage(instance, root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect(instance.drainCoordinator!.isHarnessRunning()).toBe(false);
      const before = await written();
      await edit();
      expect(await previewed()).toBe('differs');

      const halted = await apply();
      expect(halted.statusCode).toBe(200);
      expect(halted.json().data.files[0]).toMatchObject({ action: 'replaced', path: installed });
      const after = await written();
      const file = path.join('.claude', 'skills', 'review-report', 'SKILL.md');
      expect(after[file]).toContain('as edited during the run');
      expect({ ...after, [file]: before[file] }).toEqual(before);
      expect(await previewed()).toBe('same');
    }, 60_000);
  });

  describe('a retry note and a clarification reach the agent (M8.4·3)', () => {
    const NOTE = 'The spec now names the executions table; read Details again.';
    const QUESTIONS = ['Which table holds the run records?', 'May I add a column?'];
    const ANSWERS = ['The executions table.', 'Yes, one column.'];
    const reportFile = (root: string) => path.join(root, 'docs', 'tasks', REPORT);
    const resolve = (
      instance: DaemonServerInstance,
      projectId: string,
      payload: Record<string, unknown>,
    ) =>
      instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { taskId: 'E2E·1', ...payload },
      });
    /** Scripts the stand-in CLIs anew: they read the control file on every run. */
    const rescript = (controlDir: string, control: Parameters<typeof world>[0]) =>
      fs.writeFile(path.join(controlDir, 'control.json'), JSON.stringify(control));
    const sql = (instance: DaemonServerInstance, statement: string, ...values: unknown[]) =>
      instance.app
        .db!.getDatabase()
        .prepare(statement)
        .run(...values);
    const resolutionsOf = (instance: DaemonServerInstance) =>
      new DrainRunStore(instance.app.db!.getDatabase()).latest()!.resolutions;
    /** The commands that hold the note, wherever in them it is. */
    const noted = async (controlDir: string) =>
      (await calls(controlDir)).filter((call) => call.some((part) => part.includes(NOTE)));
    const resumes = async (controlDir: string) =>
      (await calls(controlDir)).filter((call) => call.includes('--resume') || call[2] === 'resume');
    const slashCalls = async (controlDir: string, command: string, report = REPORT) =>
      (await calls(controlDir)).filter(
        (call) => call.at(-1)!.startsWith(command) && call.at(-1)!.includes(report),
      ).length;
    /** A run started on `control` and waited for until it halts. */
    const halted = async (control: Parameters<typeof world>[0]) => {
      const made = await world(control);
      const instance = await daemon(made.dbPath);
      const projectId = await stage(instance, made.root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      return { ...made, instance, projectId };
    };
    /** A run halted because refine wrote its questions into the report. */
    const haltedForClarification = async (control: Partial<Parameters<typeof world>[0]> = {}) => {
      const made = await halted({
        reviews: [95],
        outcomes: { refine: { clarify: QUESTIONS } },
        ...control,
      });
      const [asked] = await recordsOf(made.instance, made.projectId);
      expect(asked).toMatchObject({ phase: 'refine', haltReason: 'NEEDS_CLARIFICATION' });
      expect(asked!.sessionId).toBeTruthy();
      return { ...made, asked: asked! };
    };
    const ASKS_IN_REPORT = '\n<!-- CLARIFY\n  1. Which store?\n-->\n';
    /** A run whose implement stage bills through an API connection with a limit of $0.50. */
    const haltedOnApi = async (control: Parameters<typeof world>[0]) => {
      const made = await world(control);
      const credentialFile = path.join(directory, 'api-key');
      const configPath = path.join(directory, 'connections.json');
      await fs.writeFile(credentialFile, 'sk-ant-private-api-fixture', { mode: 0o600 });
      await fs.writeFile(
        configPath,
        JSON.stringify({
          connections: [
            {
              id: 'api',
              name: 'API fixture',
              billingMode: 'api',
              credentialFile,
              workspaceId: 'wrkspc_fixture',
              maxBudgetUsd: 0.5,
            },
          ],
        }),
      );
      const options = {
        modelDiscovery: {
          claude: {
            configPath,
            dataDir: path.join(directory, 'data'),
            homeDir: path.join(directory, 'agents-home'),
          },
        },
      };
      const instance = await daemon(made.dbPath, options);
      const db = instance.app.db!.getDatabase();
      const pipelines = new PipelineStore(db);
      const pipeline = pipelines.getDefaultPipeline()!;
      pipelines.updatePipeline(pipeline.id, {
        implement: {
          ...pipeline.refine,
          skill: pipeline.implement.skill,
          parameters: { connection: 'api' },
        },
      });
      const projectId = await stage(instance, made.root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      return { ...made, instance, projectId, db, options };
    };
    const currentHalt = async (instance: DaemonServerInstance, projectId: string) =>
      (
        await instance.app.inject({ method: 'GET', url: `/api/projects/${projectId}/run/halt` })
      ).json().data.currentHalt;
    const resolveWith = (instance: DaemonServerInstance, projectId: string, action: string) =>
      instance.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/resolve`,
        payload: { action, taskId: 'E2E·1' },
      });
    const STOPS_ON_BUDGET = {
      outcomes: {
        implement: {
          budgetStop: true,
          badge: 'In progress',
          report: null,
          reportedCostUsd: 0.5,
          writes: { 'src/feature.ts': 'export const feature = 1;\n' },
        },
      },
    };

    it('continues a session stopped on its budget, each added limit on top of its spend', async () => {
      const { instance, projectId, db } = await haltedOnApi({
        reviews: [95],
        ...STOPS_ON_BUDGET,
        replies: [
          { budgetStop: true, badge: 'In progress', report: null, reportedCostUsd: 0.9 },
          { reportedCostUsd: 1.2 },
        ],
      });
      expect((await execution(instance, projectId)).haltReason).toBe('BUDGET_LIMIT_REACHED');
      expect(await currentHalt(instance, projectId)).toMatchObject({
        budget: { limitUsd: 0.5, taskSpentUsd: 0.5 },
      });

      expect((await resolveWith(instance, projectId, 'add_budget')).statusCode).toBe(200);
      await waitFor(
        async () => (await currentHalt(instance, projectId))?.budget?.taskSpentUsd === 0.9,
      );
      expect((await resolveWith(instance, projectId, 'add_budget')).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      const implementing = new ExecutionStore(db)
        .list({ projectId })
        .filter((record) => record.phase === 'implement')
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      expect(implementing).toHaveLength(3);
      const budgets = implementing.map(
        (record) => record.args[record.args.indexOf('--max-budget-usd') + 1],
      );
      expect(budgets).toEqual(['0.5', '1', '1.4']);
      expect(new Set(implementing.map((record) => record.sessionId)).size).toBe(1);
      // Each run is charged its own part, so the total is the session's own total, once.
      const charged = implementing.map(
        (record) => new CostLedgerStore(db).getById(record.id)!.apiCostUsd,
      );
      expect(charged.reduce((total, cost) => total + cost, 0)).toBeCloseTo(1.2);
    }, 60_000);

    it('offers the budget on a halt raised before the budget reason existed', async () => {
      const { root, dbPath, instance, projectId, options } = await haltedOnApi({
        reviews: [95],
        ...STOPS_ON_BUDGET,
        replies: [{ reportedCostUsd: 0.7 }],
      });
      await instance.stop();
      daemons.splice(daemons.indexOf(instance), 1);
      const db = new Database(dbPath);
      const run = db.prepare('SELECT id, halt_json FROM drain_runs').get() as {
        id: string;
        halt_json: string;
      };
      db.prepare('UPDATE drain_runs SET halt_json = ? WHERE id = ?').run(
        JSON.stringify({
          ...JSON.parse(run.halt_json),
          reason: 'HARNESS_EXECUTION_FAILED',
          message: 'Harness process failed with exit code 1: run ended with error_max_budget_usd',
        }),
        run.id,
      );
      db.close();

      const restarted = await daemon(dbPath, options);
      expect(await currentHalt(restarted, projectId)).toMatchObject({
        reason: 'HARNESS_EXECUTION_FAILED',
        budget: { limitUsd: 0.5, taskSpentUsd: 0.5 },
      });
      expect((await resolveWith(restarted, projectId, 'add_budget')).statusCode).toBe(200);
      await waitFor(async () => (await execution(restarted, projectId)).state === 'completed');
      expect(git(root, ['log', '--name-only', '--format='])).toContain('src/feature.ts');
    }, 60_000);

    it('refuses to add budget on any other halt', async () => {
      const { instance, projectId } = await halted({
        reviews: [95],
        outcomes: { refine: { report: ASKS, keepBadge: true } },
      });
      const refused = await resolveWith(instance, projectId, 'add_budget');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toContain('budget limit');
    }, 60_000);

    it('continues a stopped implementation in a new session on a retry, told what is on disk', async () => {
      const { root, controlDir, instance, projectId } = await halted({
        reviews: [95],
        outcomes: {
          implement: {
            badge: 'In progress',
            exitAfter: 1,
            writes: { 'src/feature.ts': 'export const feature = 1;\n' },
          },
        },
      });
      expect((await execution(instance, projectId)).haltReason).toBe('HARNESS_EXECUTION_FAILED');
      await rescript(controlDir, { reviews: [95] });
      expect((await resolveWith(instance, projectId, 'retry')).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      const prompts = (await calls(controlDir)).map((call) => call.at(-1)!);
      const continued = prompts.filter((prompt) => prompt.startsWith('/implement-report'))[1]!;
      expect(continued).toContain('An earlier session stopped before it finished this task');
      expect(continued).toContain('src/feature.ts');
      expect(continued).toContain('Do not start over');
      expect(git(root, ['log', '--name-only', '--format='])).toContain('src/feature.ts');
    }, 60_000);

    it('picks up a stopped task when the queue starts again, its work still on disk', async () => {
      const { root, controlDir, instance, projectId } = await haltedOnApi({
        reviews: [95],
        ...STOPS_ON_BUDGET,
      });
      expect((await resolveWith(instance, projectId, 'abort')).statusCode).toBe(200);
      expect(await fs.readFile(path.join(root, 'src', 'feature.ts'), 'utf8')).toContain('feature');

      await rescript(controlDir, { reviews: [95] });
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      const prompts = (await calls(controlDir)).map((call) => call.at(-1)!);
      expect(prompts.filter((prompt) => prompt.startsWith('/implement-report')).at(-1)).toContain(
        'An earlier session stopped',
      );
      expect(git(root, ['log', '--name-only', '--format='])).toContain('src/feature.ts');
    }, 60_000);

    it("still refuses a start over changes that are not the stopped task's", async () => {
      const { root, instance, projectId } = await haltedOnApi({
        reviews: [95],
        ...STOPS_ON_BUDGET,
      });
      expect((await resolveWith(instance, projectId, 'abort')).statusCode).toBe(200);
      await fs.writeFile(path.join(root, 'unrelated.txt'), 'someone else\n');
      const refused = await start(instance, projectId);
      expect(refused.statusCode).toBe(409);
      expect(JSON.stringify(refused.json())).toContain('unrelated.txt');
    }, 60_000);

    /** A second report, queued behind the first. */
    const OTHER = 'task-e2e-other.html';
    const secondReport = async (root: string) => {
      await fs.writeFile(
        path.join(root, 'docs', 'tasks', OTHER),
        '<html><body><div class="eyebrow">Issue · Task</div><h1>Another report</h1>' +
          '<div class="meta-row"><span><b>ID</b> — #E2E·2</span><span><b>Status</b> <span class="badge">Open</span></span></div>' +
          '</body></html>',
      );
      git(root, ['add', '.']);
      git(root, ['commit', '-q', '-m', 'second report']);
      git(root, ['push', '-q', 'origin', 'main']);
    };
    const stageSecond = async (instance: DaemonServerInstance, projectId: string) => {
      const staged = await instance.app.inject({
        method: 'POST',
        url: '/api/queue/stage',
        payload: {
          projectId,
          tasks: [{ id: 'E2E·2', href: OTHER, milestoneId: 'e2e', milestoneTitle: 'E2E' }],
        },
      });
      expect(staged.statusCode).toBe(201);
    };

    it.each([
      ['refine', '/refine-report', 'claude', { reviews: [95] }],
      ['implement', '/implement-report', 'codex', { reviews: [95] }],
      ['review', '/review-report', 'codex', { reviews: [95] }],
      ['rework', '/address-report-review', 'claude', { reviews: [70, 95] }],
    ] as const)(
      'puts a retry’s note in the prompt of the %s phase it starts, once, in a new session',
      async (phase, command, cli, script) => {
        const { root, controlDir, instance, projectId } = await halted({
          ...script,
          reviews: [...script.reviews],
          outcomes: { [phase]: { report: ASKS, keepBadge: true } },
        });
        const [asked] = await recordsOf(instance, projectId);
        expect(asked).toMatchObject({ phase, haltReason: 'NEEDS_OWNER_DECISION' });
        const before = (await calls(controlDir)).length;
        // The retried phase does its work this time.
        await rescript(controlDir, { reviews: phase === 'rework' ? [95] : [...script.reviews] });

        const retried = await resolve(instance, projectId, {
          action: 'retry',
          note: `  ${NOTE}  `,
        });
        expect(retried.statusCode).toBe(200);
        // A retry's response has no `session`: that is a clarify's.
        expect(retried.json().data).not.toHaveProperty('session');
        await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

        // The note follows the slash command and comes before the outcome instruction.
        const invoked = await calls(controlDir);
        const call = invoked[before]!;
        expect(call[0]).toBe(cli);
        const prompt = `${command} ${reportFile(root)}\n\n${OPERATOR_NOTE_LABEL} ${NOTE}`;
        expect(call.at(-1)).toBe(
          // A review is told what an unattended run can do, and asked with its own instruction
          // (M9.3·2).
          phase === 'review'
            ? `${withUnattendedRun(prompt)}\n\n${REVIEW_OUTCOME_INSTRUCTION}`
            : `${prompt}\n\n${OUTCOME_INSTRUCTION}`,
        );
        // A new session: nothing is resumed.
        expect(await resumes(controlDir)).toEqual([]);
        // Used once: no later phase of the task was told it.
        expect(await noted(controlDir)).toEqual([call]);
        // (After a review the task is finalized, which runs no agent.)
        if (phase !== 'review') expect(invoked.length).toBeGreaterThan(before + 1);

        const records = await recordsOf(instance, projectId);
        const withNote = records.filter((record) => record.args.some((a) => a.includes(NOTE)));
        expect(withNote).toHaveLength(1);
        expect(withNote[0]).toMatchObject({ phase, continuesExecutionId: null });
        expect(withNote[0]!.id).not.toBe(asked!.id);
        expect(withNote[0]!.sessionId).not.toBe(asked!.sessionId);
        expect(records.every((record) => record.continuesExecutionId === null)).toBe(true);
        expect(resolutionsOf(instance)).toEqual([
          expect.objectContaining({ action: 'retry', note: NOTE }),
        ]);
        expect(await statusOf(reportFile(root))).toBe('Done');
      },
      60_000,
    );

    it('sends the same prompt as before to a retry that has no note', async () => {
      const { root, controlDir, instance, projectId } = await halted({
        reviews: [95],
        outcomes: { refine: { report: ASKS, keepBadge: true } },
      });
      await rescript(controlDir, { reviews: [95] });
      expect(
        (await resolve(instance, projectId, { action: 'retry', note: '   ' })).statusCode,
      ).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      const invoked = await calls(controlDir);
      expect(invoked[1]!.at(-1)).toBe(invoked[0]!.at(-1));
      expect(invoked[1]!.at(-1)).toBe(
        `/refine-report ${reportFile(root)}\n\n${OUTCOME_INSTRUCTION}`,
      );
      expect(JSON.stringify(invoked)).not.toContain(OPERATOR_NOTE_LABEL);
    }, 60_000);

    it('tells no agent the note of a retry that leads to finalize', async () => {
      const { root, remote, controlDir, dbPath } = await world({ reviews: [95], block: 'review' });
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      // The remote goes away while the review runs, so finalize cannot fetch.
      await waitFor(() => existsSync(path.join(controlDir, 'blocked-review')));
      await fs.rename(remote, `${remote}.away`);
      await fs.writeFile(path.join(controlDir, 'release'), '');
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      await fs.rename(`${remote}.away`, remote);
      const spawned = (await calls(controlDir)).length;

      expect((await resolve(instance, projectId, { action: 'retry', note: NOTE })).statusCode).toBe(
        200,
      );
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      // Finalize ran no agent, so the note is on the run's record and nowhere else.
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(await noted(controlDir)).toEqual([]);
      expect(resolutionsOf(instance)).toEqual([
        expect.objectContaining({ action: 'retry', note: NOTE }),
      ]);
      expect(await statusOf(reportFile(root))).toBe('Done');
    }, 60_000);

    it('drops the note of a retry that halts before it starts a phase', async () => {
      // Implement moves the badge to In progress, as its skill does first, and then asks.
      const { root, controlDir, instance, projectId } = await halted({
        reviews: [95],
        outcomes: { implement: { report: ASKS, badge: 'In progress' } },
      });
      const spawned = (await calls(controlDir)).length;
      // The retry cannot dispatch while the report asks a question: it halts on the report.
      const asking = await fs.readFile(reportFile(root), 'utf8');
      await fs.writeFile(reportFile(root), `${asking}${ASKS_IN_REPORT}`);
      expect((await resolve(instance, projectId, { action: 'retry', note: NOTE })).statusCode).toBe(
        200,
      );
      await waitFor(
        async () => (await execution(instance, projectId)).haltReason === 'NEEDS_CLARIFICATION',
      );
      expect((await calls(controlDir)).length).toBe(spawned);

      // The owner puts the report back, and retries without a note.
      await fs.writeFile(reportFile(root), asking.replace('>In progress<', '>Ready<'));
      await rescript(controlDir, { reviews: [95] });
      expect((await resolve(instance, projectId, { action: 'retry' })).statusCode).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      expect(await slashCalls(controlDir, '/implement-report')).toBe(2);
      expect(await noted(controlDir)).toEqual([]);
    }, 60_000);

    it('does not carry a note that reached no phase into the next run', async () => {
      const { root, controlDir, instance, projectId } = await halted({
        reviews: [95],
        outcomes: { implement: { report: ASKS, badge: 'In progress' } },
      });
      // The retry halts on the report before it starts anything, with its note not yet given.
      await fs.appendFile(reportFile(root), ASKS_IN_REPORT);
      expect((await resolve(instance, projectId, { action: 'retry', note: NOTE })).statusCode).toBe(
        200,
      );
      await waitFor(
        async () => (await execution(instance, projectId)).haltReason === 'NEEDS_CLARIFICATION',
      );
      // The owner ends the run, discards the bundle and starts the queue again.
      expect((await resolve(instance, projectId, { action: 'abort' })).statusCode).toBe(200);
      git(root, ['checkout', '--', '.']);
      await rescript(controlDir, { reviews: [95] });
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      expect(await slashCalls(controlDir, '/refine-report')).toBe(2);
      expect(await noted(controlDir)).toEqual([]);
    }, 60_000);

    it('gives the note to its own task alone when another task runs first', async () => {
      const { root, controlDir, dbPath } = await world({
        reviews: [95, 95],
        outcomes: { refine: { report: ASKS, keepBadge: true } },
      });
      await secondReport(root);
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      await stageSecond(instance, projectId);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect(await haltOf(instance, projectId)).toMatchObject({ taskId: 'E2E·1' });
      // The queue can be reordered while the run is halted, and the run takes it from the top:
      // the retry runs the other task's whole cycle before it reaches the task the note is for.
      const queueIds = (
        (
          await instance.app.inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })
        ).json().data.items as { id: string; queueId: string }[]
      ).map((item) => item.queueId);
      const reordered = await instance.app.inject({
        method: 'PUT',
        url: '/api/queue/reorder',
        payload: { projectId, queueIds: [...queueIds].reverse() },
      });
      expect(reordered.statusCode).toBe(200);
      await rescript(controlDir, { reviews: [95, 95] });

      expect((await resolve(instance, projectId, { action: 'retry', note: NOTE })).statusCode).toBe(
        200,
      );
      await waitFor(async () => (await execution(instance, projectId)).state !== 'running', 40_000);
      expect((await execution(instance, projectId)).state).toBe('completed');
      const withNote = await noted(controlDir);
      expect(withNote).toHaveLength(1);
      expect(withNote[0]!.at(-1)).toBe(
        `/refine-report ${reportFile(root)}\n\n${OPERATOR_NOTE_LABEL} ${NOTE}\n\n${OUTCOME_INSTRUCTION}`,
      );
      expect(await slashCalls(controlDir, '/refine-report', OTHER)).toBe(1);
    }, 90_000);

    it('tells no agent the note of a skip, also not the next task’s', async () => {
      const { root, controlDir, dbPath } = await world({
        reviews: [95],
        outcomes: { refine: { report: ASKS, keepBadge: true } },
      });
      await secondReport(root);
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      await stageSecond(instance, projectId);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect(await haltOf(instance, projectId)).toMatchObject({ taskId: 'E2E·1' });
      await rescript(controlDir, { reviews: [95] });

      expect((await resolve(instance, projectId, { action: 'skip', note: NOTE })).statusCode).toBe(
        200,
      );
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      // The second task ran its whole cycle, and none of its phases was told the note.
      expect(await slashCalls(controlDir, '/refine-report', OTHER)).toBe(1);
      expect(await slashCalls(controlDir, '/implement-report', OTHER)).toBe(1);
      expect(await noted(controlDir)).toEqual([]);
    }, 60_000);

    it('tells no agent the note of an approval', async () => {
      // Three failed reviews reach the limit: a halt the owner may approve past.
      const { root, controlDir, instance, projectId } = await halted({ reviews: [70, 70, 70] });
      expect((await execution(instance, projectId)).haltReason).toBe('REWORK_CAP_EXCEEDED');
      const spawned = (await calls(controlDir)).length;
      expect(
        (await resolve(instance, projectId, { action: 'approve', note: NOTE })).statusCode,
      ).toBe(200);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(await noted(controlDir)).toEqual([]);
      expect(await statusOf(reportFile(root))).toBe('Done');
    }, 60_000);

    it('tells no agent the note of an abort, also not the next run’s', async () => {
      const { controlDir, instance, projectId } = await halted({
        reviews: [95],
        outcomes: { refine: { report: ASKS, keepBadge: true } },
      });
      expect((await resolve(instance, projectId, { action: 'abort', note: NOTE })).statusCode).toBe(
        200,
      );
      expect((await execution(instance, projectId)).state).toBe('aborted');
      await rescript(controlDir, { reviews: [95] });
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      expect(await slashCalls(controlDir, '/refine-report')).toBe(2);
      expect(await noted(controlDir)).toEqual([]);
    }, 60_000);

    it('lists every question on a clarification halt the refine runner raised, and takes an answer for each', async () => {
      const { root, controlDir, instance, projectId, asked } = await haltedForClarification();
      // The halt followed the refine execution, and carries what the report asks.
      expect(await haltOf(instance, projectId)).toMatchObject({
        reason: 'NEEDS_CLARIFICATION',
        executionId: asked.id,
        clarificationQuestions: QUESTIONS,
      });
      const spawned = (await calls(controlDir)).length;
      const before = await fs.readFile(reportFile(root), 'utf8');

      // One answer for two questions is not an answer to both.
      for (const answers of [[ANSWERS[0]], [...ANSWERS, 'a third'], [ANSWERS[0], '  ']]) {
        const refused = await resolve(instance, projectId, { action: 'clarify', answers });
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error.message).toContain('non-empty answer for each question');
      }
      expect(await fs.readFile(reportFile(root), 'utf8')).toBe(before);
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(resolutionsOf(instance)).toEqual([]);
      expect(await haltOf(instance, projectId)).toMatchObject({
        clarificationQuestions: QUESTIONS,
      });
    }, 60_000);

    it.each([
      ['implement', { reviews: [95] }],
      ['review', { reviews: [95] }],
      ['rework', { reviews: [70, 95] }],
    ] as const)(
      'lists every question on a clarification halt the %s runner raised, and takes an answer for each',
      async (phase, control) => {
        // No installed skill makes these phases ask this way; an agent that does is read the same.
        const { root, controlDir, instance, projectId } = await halted({
          reviews: [...control.reviews],
          outcomes: { [phase]: { clarify: QUESTIONS } },
        });
        const asked = (await recordsOf(instance, projectId)).find(
          (record) => record.phase === phase,
        )!;
        expect(asked).toMatchObject({ haltReason: 'NEEDS_CLARIFICATION' });
        expect(await haltOf(instance, projectId)).toMatchObject({
          reason: 'NEEDS_CLARIFICATION',
          executionId: asked.id,
          clarificationQuestions: QUESTIONS,
        });
        const spawned = (await calls(controlDir)).length;
        const before = await fs.readFile(reportFile(root), 'utf8');

        const refused = await resolve(instance, projectId, {
          action: 'clarify',
          answers: [ANSWERS[0]],
        });
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error.message).toContain('non-empty answer for each question');
        expect(await fs.readFile(reportFile(root), 'utf8')).toBe(before);
        expect((await calls(controlDir)).length).toBe(spawned);
        expect(resolutionsOf(instance)).toEqual([]);
      },
      60_000,
    );

    it('continues the refine session that asked with the answers, and the task goes on to Done', async () => {
      const { root, remote, controlDir, instance, projectId, asked } =
        await haltedForClarification();

      const clarified = await resolve(instance, projectId, {
        action: 'clarify',
        answers: ANSWERS.map((answer) => `  ${answer}  `),
      });
      expect(clarified.statusCode).toBe(200);
      expect(clarified.json().data).toMatchObject({ action: 'clarify', session: 'continued' });
      expect(clarified.json().data.message).toBe(
        `Clarification recorded for task E2E·1; continuing the refine session ${asked.sessionId}.`,
      );
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

      // The exact command: the stored session, and each question with its answer as the message.
      const message = buildClarificationMessage(QUESTIONS, ANSWERS);
      for (const text of [...QUESTIONS, ...ANSWERS, 'Clarification section']) {
        expect(message).toContain(text);
      }
      const invoked = await calls(controlDir);
      expect(invoked[1]).toEqual([
        'claude',
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--plugin-dir',
        PHASE_PLUGIN_DIR,
        '--model',
        'claude-opus-5-5',
        '--effort',
        'high',
        '--permission-mode',
        'auto',
        '--json-schema',
        JSON.stringify(OUTCOME_REPORT_SCHEMA),
        '--output-format',
        'stream-json',
        '--verbose',
        '--resume',
        asked.sessionId,
        '-p',
        '--',
        `${message}\n\n${OUTCOME_INSTRUCTION}`,
      ]);
      // Refine was not started again from its slash command.
      expect(await slashCalls(controlDir, '/refine-report')).toBe(1);
      expect(await resumes(controlDir)).toHaveLength(1);

      const records = await recordsOf(instance, projectId);
      const turn = records.find((record) => record.continuesExecutionId === asked.id)!;
      expect(turn).toMatchObject({ phase: 'refine', sessionId: asked.sessionId, haltReason: null });
      expect(records.filter((record) => record.continuesExecutionId !== null)).toHaveLength(1);
      // The answers are in the report too, as before: that is the audit trail.
      const shipped = git(remote, ['show', `main:docs/tasks/${REPORT}`]);
      expect(shipped).toContain('<h2>Clarification</h2>');
      expect(shipped).toContain('<!-- ANSWERED CLARIFY');
      for (const text of [...QUESTIONS, ...ANSWERS]) expect(shipped).toContain(text);
      expect(shipped).toMatch(/">Done</);
      expect(resolutionsOf(instance)).toEqual([
        expect.objectContaining({ action: 'clarify', answers: ANSWERS.map((a) => `  ${a}  `) }),
      ]);
      expect(await statusOf(reportFile(root))).toBe('Done');
    }, 60_000);

    it.each([
      [
        'the execution stored no session ID',
        'UPDATE executions SET session_id = NULL WHERE id = ?',
        'stored no session ID',
      ],
      [
        'its harness cannot continue a session',
        "UPDATE executions SET harness = 'unknown' WHERE id = ?",
        'unknown sessions cannot be continued',
      ],
      [
        'the newest execution is not a refine execution',
        "UPDATE executions SET phase = 'implement' WHERE id = ?",
        "the task's newest execution is a implement execution, not refine",
      ],
      [
        'the session was answered by another one',
        "UPDATE executions SET halt_reason = 'SESSION_LOST' WHERE id = ?",
        'was answered by another session',
      ],
    ])(
      'starts refine in a new session when %s, and says so',
      async (_name, statement, why) => {
        const { root, controlDir, instance, projectId, asked } = await haltedForClarification();
        sql(instance, statement, asked.id);
        // The new refine does its work.
        await rescript(controlDir, { reviews: [95] });

        const clarified = await resolve(instance, projectId, {
          action: 'clarify',
          answers: ANSWERS,
          note: NOTE,
        });
        // Never refused for this: the answers are written and the task goes on.
        expect(clarified.statusCode).toBe(200);
        expect(clarified.json().data).toMatchObject({ action: 'clarify', session: 'new' });
        expect(clarified.json().data.message).toContain(
          'Clarification recorded for task E2E·1; the task goes on in a new session: ',
        );
        expect(clarified.json().data.message).toContain(why);
        await waitFor(async () => (await execution(instance, projectId)).state === 'completed');

        expect(await resumes(controlDir)).toEqual([]);
        expect(await slashCalls(controlDir, '/refine-report')).toBe(2);
        // Only a retry's note goes to the agent: a clarify's is recorded, as before.
        expect(await noted(controlDir)).toEqual([]);
        const invoked = await calls(controlDir);
        expect(invoked[1]!.at(-1)).toBe(
          `/refine-report ${reportFile(root)}\n\n${OUTCOME_INSTRUCTION}`,
        );
        expect(
          (await recordsOf(instance, projectId)).every((r) => r.continuesExecutionId === null),
        ).toBe(true);
        const report = await fs.readFile(reportFile(root), 'utf8');
        expect(report).toContain('<h2>Clarification</h2>');
        for (const answer of ANSWERS) expect(report).toContain(answer);
        expect(await statusOf(reportFile(root))).toBe('Done');
      },
      60_000,
    );

    it('continues no session when an unfinished task is ahead in the queue, and does not refuse the clarify', async () => {
      const { root, controlDir, dbPath } = await world({
        reviews: [95, 95],
        outcomes: { refine: { clarify: QUESTIONS } },
      });
      await secondReport(root);
      const instance = await daemon(dbPath);
      const projectId = await stage(instance, root);
      await stageSecond(instance, projectId);
      expect((await start(instance, projectId)).statusCode).toBe(202);
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');
      expect(await haltOf(instance, projectId)).toMatchObject({ taskId: 'E2E·1' });
      // The queue can be reordered while the run is halted. The run takes it from the top.
      const queueIds = (
        (
          await instance.app.inject({ method: 'GET', url: `/api/queue?projectId=${projectId}` })
        ).json().data.items as { id: string; queueId: string }[]
      ).map((item) => item.queueId);
      const reordered = await instance.app.inject({
        method: 'PUT',
        url: '/api/queue/reorder',
        payload: { projectId, queueIds: [...queueIds].reverse() },
      });
      expect(reordered.statusCode).toBe(200);
      const spawned = (await calls(controlDir)).length;

      const clarified = await resolve(instance, projectId, { action: 'clarify', answers: ANSWERS });
      expect(clarified.statusCode).toBe(200);
      expect(clarified.json().data).toMatchObject({ session: 'new' });
      // The response does not say that the task goes on: the run takes the other task first.
      expect(clarified.json().data.message).toBe(
        'Clarification recorded for task E2E·1; no session is continued: task E2E·2 is ahead of E2E·1 in the queue and is not finished. The run takes that task first.',
      );
      // As before this change, the run takes the other task first and stops on it: the first
      // task's report, with the answers in it, is not part of that task's bundle.
      await waitFor(async () => (await execution(instance, projectId)).state !== 'running');
      expect(await haltOf(instance, projectId)).toMatchObject({ taskId: 'E2E·2' });
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(await fs.readFile(reportFile(root), 'utf8')).toContain('<h2>Clarification</h2>');

      // Nothing was sent to the session that asked, and nothing waits to be sent to it.
      expect(await resumes(controlDir)).toEqual([]);
      expect(await slashCalls(controlDir, '/refine-report')).toBe(1);
    }, 60_000);

    it('continues no session when the report, with the answers in it, calls for another phase', async () => {
      // Refine asked in a CLARIFY block and set the report to Ready all the same.
      const { root, controlDir, instance, projectId, asked } = await haltedForClarification({
        outcomes: { refine: { clarify: QUESTIONS, badge: 'Ready' } },
      });
      expect(await statusOf(reportFile(root))).toBe('Ready');
      await rescript(controlDir, { reviews: [95] });

      const clarified = await resolve(instance, projectId, { action: 'clarify', answers: ANSWERS });
      expect(clarified.statusCode).toBe(200);
      expect(clarified.json().data).toMatchObject({ session: 'new' });
      expect(clarified.json().data.message).toContain(
        'with the answers written, the report calls for implement, not refine',
      );
      await waitFor(async () => (await execution(instance, projectId)).state === 'completed');
      // The refine session has a stored ID and would pass every other check; it is not continued.
      expect(asked.sessionId).toBeTruthy();
      expect(await resumes(controlDir)).toEqual([]);
      expect(await slashCalls(controlDir, '/refine-report')).toBe(1);
      expect(await slashCalls(controlDir, '/implement-report')).toBe(1);
      expect(
        (await recordsOf(instance, projectId)).every((r) => r.continuesExecutionId === null),
      ).toBe(true);
      expect(await statusOf(reportFile(root))).toBe('Done');
    }, 60_000);

    it('halts as SESSION_LOST when another session answers a continued clarification', async () => {
      const { root, controlDir, instance, projectId, asked } = await haltedForClarification({
        replies: [{ session: 'someone-elses-session' }],
      });
      const clarified = await resolve(instance, projectId, { action: 'clarify', answers: ANSWERS });
      expect(clarified.json().data).toMatchObject({ session: 'continued' });
      await waitFor(async () => (await execution(instance, projectId)).state === 'halted');

      expect((await execution(instance, projectId)).haltReason).toBe('SESSION_LOST');
      const [turn] = await recordsOf(instance, projectId);
      expect(turn).toMatchObject({
        continuesExecutionId: asked.id,
        haltReason: 'SESSION_LOST',
        sessionId: null,
      });
      expect((await calls(controlDir)).length).toBe(2);
      // The answers stay in the report, so a retry starts refine with them in a new session.
      const report = await fs.readFile(reportFile(root), 'utf8');
      expect(report).toContain('<h2>Clarification</h2>');
      expect(await statusOf(reportFile(root))).toBe('Open');
    }, 60_000);

    it('refuses a retry note or an answer that holds a NUL character, and records nothing', async () => {
      const { root, controlDir, instance, projectId } = await haltedForClarification();
      const spawned = (await calls(controlDir)).length;
      const before = await fs.readFile(reportFile(root), 'utf8');

      const answer = await resolve(instance, projectId, {
        action: 'clarify',
        answers: [ANSWERS[0], 'Yes\u0000, one column.'],
      });
      expect(answer.statusCode).toBe(400);
      expect(answer.json().error.message).toContain('An answer cannot hold a NUL character');
      const note = await resolve(instance, projectId, {
        action: 'retry',
        note: 'Read it\u0000 again.',
      });
      expect(note.statusCode).toBe(400);
      expect(note.json().error.message).toContain('A retry note cannot hold a NUL character');

      expect(await fs.readFile(reportFile(root), 'utf8')).toBe(before);
      expect((await calls(controlDir)).length).toBe(spawned);
      expect(resolutionsOf(instance)).toEqual([]);
      expect(await haltOf(instance, projectId)).toMatchObject({ reason: 'NEEDS_CLARIFICATION' });
    }, 60_000);
  });
});
