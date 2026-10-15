import { recordedHarnessFixture } from './helpers/recordedHarnessFixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import type { ExecutionRecord } from '../src/db/executions.js';
import { PipelineStore } from '../src/db/pipelines.js';
import type { PipelineStageUpdate } from '../src/db/types.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { HarnessCompatibilityChecker, type HelpRunner } from '../src/supervisor/compatibility.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';
import { REFERENCE_REPOSITORIES_LABEL } from '../src/orchestrator/phases/referenceRepositories.js';
import { claudeReferenceSettings } from '../src/supervisor/adapters/claude.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'harness-events');
const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';

function report(id: string, status: string): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div><!--verdict--></body></html>`;
}

/**
 * A stand-in for both CLIs. It logs the arguments it was started with to `calls.log`, replays the
 * recorded event stream of the CLI it stands for, and plays the phase's disk effect. `block` in
 * `control.json` holds one phase before its last event until `release` exists.
 */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const control = JSON.parse(fs.readFileSync(path.join(__dirname, 'control.json'), 'utf8'));
const args = process.argv.slice(2);
const [command, reportPath] = args[args.length - 1].split('\\n')[0].split(' ');
const phase = {
  '/refine-report': 'refine',
  '/implement-report': 'implement',
  '/review-report': 'review',
  '/address-report-review': 'rework',
}[command];
fs.appendFileSync(path.join(__dirname, 'calls.log'), JSON.stringify({ phase, args }) + '\\n');
const recording = args.includes('--json') ? control.codex : control.claude;
const lines = fs.readFileSync(recording, 'utf8').trimEnd().split('\\n');
const last = lines.pop();
const next = { refine: 'Ready', implement: 'In Review', review: 'QA', rework: 'In Review' }[phase];
let report = fs.readFileSync(reportPath, 'utf8');
report = report.replace(/(<b>Status<\\/b> <span class="badge">)[^<]*/, '$1' + next);
if (next === 'QA') report = report.replace('<!--verdict-->', ${JSON.stringify(PASSING_REVIEW)});
fs.writeFileSync(reportPath, report);
for (const line of lines) process.stdout.write(line + '\\n');
const finish = () => process.stdout.write(last + '\\n');
if (control.block === phase) {
  fs.writeFileSync(path.join(__dirname, 'blocked'), '');
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(__dirname, 'release'))) return;
    clearInterval(timer);
    finish();
  }, 20);
  // A test that fails before releasing must not leave this process running.
  setTimeout(() => process.exit(1), 8000).unref();
} else {
  finish();
}
`;

type StageName = 'refine' | 'implement' | 'review' | 'rework';

/** A CLI's help, with or without its sandbox flag. */
const help =
  (flags: string[]): HelpRunner =>
  async (binary, args) =>
    args.includes('--version')
      ? `${binary} 9.9.9`
      : [
          '  -m, --model <MODEL>',
          '  -c, --config <key=value>',
          '  --effort <level>',
          '  -p, --print',
          '  --output-format <format>',
          '  --verbose',
          '  --json',
          '  --json-schema <schema>',
          '  --output-schema <FILE>',
          ...flags,
        ].join('\n');

describe('A queue run with stage sandboxes (M8.1·4)', () => {
  let directory: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  let coordinator: DrainCoordinator | undefined;

  afterEach(async () => {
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

  async function setup(
    options: {
      sandboxes?: Partial<Record<StageName, string>>;
      block?: StageName;
      /** The installed CLIs' help, for a run that keeps the start preflight. */
      helpRunner?: HelpRunner;
      /** Names of sibling repositories to create and save as the project's references. */
      references?: string[];
    } = {},
  ) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-sandbox-run-')));
    const bin = path.join(directory, 'bin');
    await fs.mkdir(bin);
    const binary = path.join(bin, 'fake-cli');
    await fs.writeFile(binary, FAKE_CLI, { mode: 0o755 });
    await fs.writeFile(
      path.join(bin, 'control.json'),
      JSON.stringify({
        block: options.block,
        claude: path.join(FIXTURES, 'claude-stream.jsonl'),
        codex: path.join(FIXTURES, 'codex-exec.jsonl'),
      }),
    );
    const root = path.join(directory, 'repo');
    const tasks = path.join(root, 'docs', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(path.join(tasks, 'index.html'), '<html>Catalog</html>');
    await fs.writeFile(path.join(tasks, 'A1.html'), report('A1', 'Open'));
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);

    const dbPath = path.join(directory, 'baymax.db');
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      ...(options.helpRunner
        ? {
            compatibility: new HarnessCompatibilityChecker(
              options.helpRunner,
              async (name) => `/fake/${name}`,
            ),
          }
        : {}),
      // The real adapters, built from the stage as the drain's own resolver builds them, and
      // pointed at the fake CLI.
      adapterFactory: (_phase, stage, supervisor): HarnessAdapter => {
        const adapterOptions = {
          binaryPath: binary,
          model: stage.model,
          reasoningEffort: stage.effort,
          sandbox: stage.sandbox,
          supervisor,
        };
        return recordedHarnessFixture(
          stage.harness === 'claude'
            ? new ClaudeCodeAdapter({ ...adapterOptions, connectionRegistry: null })
            : new CodexAdapter(adapterOptions),
        );
      },
      async finalize(taskFile) {
        await fs.writeFile(taskFile, report('A1', 'Done'));
        git(root, ['add', '.']);
        git(root, ['commit', '-q', '-m', 'finalize A1']);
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
    const pipelines = new PipelineStore(db.getDatabase());
    const pipelineId = pipelines.getDefaultPipeline()!.id;
    const setSandboxes = (sandboxes: Partial<Record<StageName, string | null>>) =>
      pipelines.updatePipeline(
        pipelineId,
        Object.fromEntries(
          Object.entries(sandboxes).map(([name, sandbox]) => [name, { sandbox }]),
        ) as Record<StageName, PipelineStageUpdate>,
      );
    if (options.sandboxes) setSandboxes(options.sandboxes);
    const registered = await daemon.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { path: root },
    });
    const projectId = registered.json().data.id as string;
    const references = (options.references ?? []).map((name) => path.join(directory!, name));
    for (const reference of references) {
      await fs.mkdir(reference);
      git(reference, ['init', '-q']);
    }
    if (references.length > 0) {
      const saved = await daemon.app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/reference-repositories`,
        payload: { paths: references },
      });
      expect(saved.statusCode).toBe(200);
    }
    const staged = await daemon.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: [{ id: 'A1', href: 'A1.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
      },
    });
    expect(staged.statusCode).toBe(201);
    const start = () =>
      daemon!.app.inject({ method: 'POST', url: '/api/queue/start', payload: { projectId } });
    const calls = (): { phase: string; args: string[] }[] =>
      existsSync(path.join(bin, 'calls.log'))
        ? readFileSync(path.join(bin, 'calls.log'), 'utf8')
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line) as { phase: string; args: string[] })
        : [];
    const records = async (): Promise<ExecutionRecord[]> =>
      (
        await daemon!.app.inject({ method: 'GET', url: `/api/executions?projectId=${projectId}` })
      ).json().data as ExecutionRecord[];
    return { bin, db, pipelineId, setSandboxes, start, calls, records, references };
  }

  const waitFor = async (condition: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /** The value that follows `flag` in an argument list, or null when the flag is absent. */
  const valueOf = (args: string[], flag: string) =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : null;

  it('issues each stage’s mode to its CLI and records it; an unset stage issues none', async () => {
    const { start, calls, records } = await setup({
      sandboxes: { refine: 'acceptEdits', review: 'danger-full-access' },
    });

    expect((await start()).statusCode).toBe(202);
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    const byPhase = Object.fromEntries(calls().map((call) => [call.phase, call.args]));
    // Refine runs on Claude, implement and review on Codex.
    expect(valueOf(byPhase.refine!, '--permission-mode')).toBe('acceptEdits');
    expect(valueOf(byPhase.review!, '--sandbox')).toBe('danger-full-access');
    expect(byPhase.review!.slice(0, 1)).toEqual(['exec']);
    expect(byPhase.review!.join(' ')).toContain('--sandbox danger-full-access');
    // Implement sets none: the command is the one issued before this setting existed.
    expect(byPhase.implement).toEqual([
      'exec',
      '--model',
      'gpt-6.1-sol',
      '-c',
      'model_reasoning_effort="high"',
      '--json',
      byPhase.implement![byPhase.implement!.length - 1],
    ]);

    const recorded = Object.fromEntries((await records()).map((record) => [record.phase, record]));
    expect(recorded.refine!.sandbox).toBe('acceptEdits');
    expect(recorded.review!.sandbox).toBe('danger-full-access');
    expect(recorded.implement!.sandbox).toBeNull();
    // The record's command is the one that ran, mode included.
    expect(recorded.review!.args).toEqual(byPhase.review);
    expect(recorded.refine!.args).toEqual(byPhase.refine);
  }, 30_000);

  it('names the project’s reference repositories to every phase and lets only Claude read them', async () => {
    const { start, calls, records, references } = await setup({
      sandboxes: { refine: 'bypassPermissions', implement: 'workspace-write' },
      references: ['backend'],
    });
    const [backend] = references;

    expect((await start()).statusCode).toBe(202);
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    const byPhase = Object.fromEntries(calls().map((call) => [call.phase, call.args]));
    for (const args of Object.values(byPhase)) {
      const prompt = args[args.length - 1]!;
      expect(prompt).toContain(`${REFERENCE_REPOSITORIES_LABEL}\n- ${backend}\n`);
    }
    // Claude (refine) reads them under denials that hold even in bypassPermissions.
    expect(valueOf(byPhase.refine!, '--settings')).toBe(claudeReferenceSettings([backend!]));
    expect(byPhase.refine).not.toContain('--add-dir');
    // Codex (implement, review) needs nothing: its sandboxes already read outside the project.
    expect(byPhase.implement!.join(' ')).not.toContain(`--settings`);
    expect(valueOf(byPhase.implement!, '--sandbox')).toBe('workspace-write');
    const recorded = Object.fromEntries((await records()).map((record) => [record.phase, record]));
    expect(recorded.refine!.args).toEqual(byPhase.refine);
  }, 30_000);

  it('stops a phase before its CLI starts when a reference no longer holds', async () => {
    const { start, calls, references } = await setup({ references: ['backend'] });
    await fs.rm(references[0]!, { recursive: true });

    expect((await start()).statusCode).toBe(202);
    const status = await coordinator!.waitForCompletion();
    expect(status.state).toBe('halted');
    expect(status.haltReason).toBe('HARNESS_EXECUTION_FAILED');
    expect(status.message).toMatch(/Reference repository of project .* is no longer valid/);
    expect(calls()).toEqual([]);
  }, 30_000);

  it('keeps a started task on the mode its pipeline had when it started', async () => {
    const { bin, setSandboxes, start, calls, records } = await setup({
      sandboxes: { review: 'danger-full-access' },
      block: 'refine',
    });

    expect((await start()).statusCode).toBe(202);
    await waitFor(() => existsSync(path.join(bin, 'blocked')));
    // The task has started. Its pipeline is edited: one mode changed, one added.
    setSandboxes({ review: 'read-only', implement: 'workspace-write' });
    await fs.writeFile(path.join(bin, 'release'), '');
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    const byPhase = Object.fromEntries(calls().map((call) => [call.phase, call.args]));
    expect(valueOf(byPhase.review!, '--sandbox')).toBe('danger-full-access');
    expect(valueOf(byPhase.implement!, '--sandbox')).toBeNull();
    const recorded = Object.fromEntries((await records()).map((record) => [record.phase, record]));
    expect(recorded.review!.sandbox).toBe('danger-full-access');
    expect(recorded.implement!.sandbox).toBeNull();
  }, 30_000);

  it('halts on a stored value that is not a listed mode, before the CLI is started', async () => {
    const hostile = '--dangerously-bypass-approvals-and-sandbox';
    const { db, pipelineId, start, calls, records } = await setup();
    // Not reachable through the API or the store: written straight into the database.
    db.getDatabase()
      .prepare('UPDATE pipelines SET review_sandbox = ? WHERE id = ?')
      .run(hostile, pipelineId);

    expect((await start()).statusCode).toBe(202);
    const final = await coordinator!.waitForCompletion();

    expect(final.state).toBe('halted');
    expect(final.phase).toBe('review');
    expect(final.message).toContain(hostile);
    expect(final.message).toContain('is not valid for harness "codex"');
    // Refine and implement ran; no review process was ever started.
    expect(calls().map((call) => call.phase)).toEqual(['refine', 'implement']);
    expect(calls().some((call) => call.args.includes(hostile))).toBe(false);
    expect((await records()).map((record) => record.phase)).toEqual(['implement', 'refine']);
  }, 30_000);

  it('refuses a start, naming the flag, when Codex does not list --sandbox', async () => {
    const { start, calls } = await setup({
      sandboxes: { review: 'danger-full-access' },
      helpRunner: help(['  --permission-mode <mode>']),
    });

    const refused = await start();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toMatch(
      /review: codex codex 9\.9\.9 does not accept --sandbox \(harness codex\)/,
    );
    expect(refused.json().error.message).not.toContain('--permission-mode');
    expect(calls()).toEqual([]);
  }, 30_000);

  it('refuses a start, naming the flag, when Claude does not list --permission-mode', async () => {
    const { start, calls } = await setup({
      sandboxes: { refine: 'plan' },
      helpRunner: help(['  -s, --sandbox <SANDBOX_MODE>']),
    });

    const refused = await start();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toMatch(
      /refine: claude claude 9\.9\.9 does not accept --permission-mode \(harness claude\)/,
    );
    expect(calls()).toEqual([]);
  }, 30_000);

  it('starts a pipeline that sets no mode on a CLI that lists neither flag', async () => {
    const { start } = await setup({ helpRunner: help([]) });

    expect((await start()).statusCode).toBe(202);
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');
  }, 30_000);
});
