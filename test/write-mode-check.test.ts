import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { PipelineStore } from '../src/db/pipelines.js';
import type { PipelineRecord, PipelineStageConfig } from '../src/db/types.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { readOnlyMessage, readOnlyStages } from '../src/orchestrator/writeModeCheck.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import type { HarnessAdapter, HarnessExecutionResult } from '../src/supervisor/types.js';
import {
  SANDBOX_SETTINGS,
  SUGGESTED_WRITING_MODES,
  UNSANDBOXED_MODES,
  WRITING_MODES,
  stageCanWrite,
} from '../src/types/sandbox.js';

const stage = (harness: string, sandbox?: string): PipelineStageConfig => ({
  harness,
  model: `${harness}-model`,
  ...(sandbox === undefined ? {} : { sandbox }),
});

/** A pipeline as Strong Tier was before the owner set its modes: no stage names one. */
const strongTier = (modes: Partial<Record<string, string>> = {}): PipelineRecord => ({
  id: 'strong',
  name: 'Strong Tier',
  refine: stage('claude', modes.refine),
  implement: stage('claude', modes.implement),
  review: stage('codex', modes.review),
  rework: stage('claude', modes.rework),
  maxReviewRounds: 3,
  isDefault: false,
  isBuiltin: true,
  createdAt: '',
  updatedAt: '',
});

const STRONG_TIER_MESSAGE =
  'Strong Tier refine runs claude with no mode, which cannot write headless: set auto or acceptEdits; ' +
  'Strong Tier implement runs claude with no mode, which cannot write headless: set auto or acceptEdits; ' +
  'Strong Tier review runs codex with no mode, which cannot write headless: set workspace-write; ' +
  'Strong Tier rework runs claude with no mode, which cannot write headless: set auto or acceptEdits. ' +
  'Every phase writes to the repository. Set a mode on each stage in the pipeline editor, then try again.';

const STRONG_TIER_STAGES = [
  {
    pipeline: 'Strong Tier',
    phase: 'refine',
    harness: 'claude',
    sandbox: null,
    suggested: 'auto or acceptEdits',
  },
  {
    pipeline: 'Strong Tier',
    phase: 'implement',
    harness: 'claude',
    sandbox: null,
    suggested: 'auto or acceptEdits',
  },
  {
    pipeline: 'Strong Tier',
    phase: 'review',
    harness: 'codex',
    sandbox: null,
    suggested: 'workspace-write',
  },
  {
    pipeline: 'Strong Tier',
    phase: 'rework',
    harness: 'claude',
    sandbox: null,
    suggested: 'auto or acceptEdits',
  },
];

describe('whether a stage can write headless', () => {
  it('needs a writing mode on Claude, Codex and Antigravity', () => {
    for (const harness of ['claude', 'Claude-Code', 'codex', 'agy']) {
      for (const none of [undefined, null, '']) expect(stageCanWrite(harness, none)).toBe(false);
    }
    for (const mode of ['manual', 'dontAsk', 'plan'])
      expect(stageCanWrite('claude', mode)).toBe(false);
    for (const mode of ['auto', 'acceptEdits', 'bypassPermissions']) {
      expect(stageCanWrite('claude', mode)).toBe(true);
    }
    expect(stageCanWrite('codex', 'read-only')).toBe(false);
    expect(stageCanWrite('codex', 'workspace-write')).toBe(true);
    expect(stageCanWrite('codex', 'danger-full-access')).toBe(true);
    // `--sandbox` restricts the terminal; edits still wait for an approval.
    expect(stageCanWrite('agy', 'sandbox')).toBe(false);
    expect(stageCanWrite('agy', 'plan')).toBe(false);
    expect(stageCanWrite('agy', 'accept-edits')).toBe(true);
  });

  it('needs nothing on OpenCode or home-lab, which take no mode', () => {
    for (const harness of ['opencode', 'homelab'])
      expect(stageCanWrite(harness, undefined)).toBe(true);
  });

  it('leaves a mode its harness does not list to the guard that refuses it before a spawn', () => {
    expect(stageCanWrite('codex', 'not-a-mode')).toBe(true);
  });

  it('lists only modes the harness has, and suggests only sandboxed writing ones', () => {
    for (const [harness, modes] of Object.entries(WRITING_MODES)) {
      const listed: readonly string[] =
        SANDBOX_SETTINGS[harness as keyof typeof SANDBOX_SETTINGS].modes;
      for (const mode of modes) expect(listed).toContain(mode);
      const suggested = SUGGESTED_WRITING_MODES[harness as keyof typeof SUGGESTED_WRITING_MODES];
      expect(suggested.length).toBeGreaterThan(0);
      for (const mode of suggested) {
        expect(modes).toContain(mode);
        expect(UNSANDBOXED_MODES).not.toContain(mode);
      }
    }
  });
});

describe('the stages of a pipeline that cannot write', () => {
  it('names every empty stage of a pipeline like Strong Tier, with the mode to set', () => {
    expect(readOnlyStages([{ pipeline: strongTier() }])).toEqual(STRONG_TIER_STAGES);
    expect(readOnlyMessage(readOnlyStages([{ pipeline: strongTier() }]))).toBe(STRONG_TIER_MESSAGE);
  });

  it('names a mode that cannot write, and none once every stage can', () => {
    const partly = strongTier({
      refine: 'plan',
      implement: 'auto',
      review: 'read-only',
      rework: 'acceptEdits',
    });
    expect(readOnlyMessage(readOnlyStages([{ pipeline: partly }]))).toBe(
      'Strong Tier refine runs claude in plan, which cannot write headless: set auto or acceptEdits; ' +
        'Strong Tier review runs codex in read-only, which cannot write headless: set workspace-write. ' +
        'Every phase writes to the repository. Set a mode on each stage in the pipeline editor, then try again.',
    );
    const set = strongTier({
      refine: 'auto',
      implement: 'auto',
      review: 'workspace-write',
      rework: 'auto',
    });
    expect(readOnlyStages([{ pipeline: set }])).toEqual([]);
  });

  it('names a started task’s copy apart from the live pipeline, and says how to refresh it', () => {
    const live = strongTier({
      refine: 'auto',
      implement: 'auto',
      review: 'workspace-write',
      rework: 'auto',
    });
    const copy = strongTier({ refine: 'auto', review: 'workspace-write', rework: 'auto' });
    const stages = readOnlyStages([{ pipeline: live }, { pipeline: copy, task: 'M11.1·1' }]);
    expect(stages).toEqual([
      {
        pipeline: 'Strong Tier',
        task: 'M11.1·1',
        phase: 'implement',
        harness: 'claude',
        sandbox: null,
        suggested: 'auto or acceptEdits',
      },
    ]);
    expect(readOnlyMessage(stages)).toBe(
      'Strong Tier (as task M11.1·1 started on it) implement runs claude with no mode, which cannot ' +
        'write headless: set auto or acceptEdits. Every phase writes to the repository. Set a mode on ' +
        'each stage in the pipeline editor. A started task keeps the copy it started on: abort the ' +
        'run, assign the task its pipeline again in the queue, then start the queue.',
    );
  });

  it('lists a pipeline once however many tasks wait on it', () => {
    expect(readOnlyStages([{ pipeline: strongTier() }, { pipeline: strongTier() }])).toHaveLength(
      4,
    );
  });

  it('passes an OpenCode pipeline', () => {
    const local: PipelineRecord = {
      ...strongTier(),
      name: 'Economy Local',
      refine: stage('opencode'),
      implement: stage('opencode'),
      review: stage('opencode'),
      rework: stage('opencode'),
    };
    expect(readOnlyStages([{ pipeline: local }])).toEqual([]);
  });
});

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}<h2>Summary</h2><p>Body</p></body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';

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

describe('a queue run starts only on stages that can write', () => {
  let directory: string | undefined;
  const daemons: ReturnType<typeof createDaemonServer>[] = [];

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
      await daemon.drainCoordinator?.waitForCompletion();
      await daemon.stop();
    }
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  /**
   * One task on a Strong Tier pipeline with no modes. `check` is what the coordinator is told:
   * on, or nothing (test adapters then leave the check off). `fails` makes that phase fail once.
   */
  async function world(check: 'on' | 'untold' = 'on', fails?: string) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-write-check-')));
    const root = path.join(directory, 'repo');
    const taskDir = path.join(root, 'docs', 'tasks');
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, 'index.html'), '<html>Catalog</html>');
    await fs.writeFile(path.join(taskDir, 'A1.html'), report('A1', 'Open'));
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'initial']);

    const dbPath = path.join(directory, 'baymax.db');
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    const events: string[] = [];
    let failed = false;
    const coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      skillAlignment: null,
      ...(check === 'on' ? { writeModeCheck: true } : {}),
      adapterFactory: (phase): HarnessAdapter => ({
        kind: 'codex',
        name: 'test harness',
        async execute(prompt) {
          const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
          events.push(phase);
          if (phase === fails && !failed) {
            failed = true;
            return FAILED;
          }
          if (phase === 'implement') {
            const writeups = path.join(root, 'docs', 'pr-writeups');
            await fs.mkdir(writeups, { recursive: true });
            await fs.writeFile(
              path.join(writeups, 'A1-pr-writeup.html'),
              '<h3><span class="file">src.txt</span></h3><h2>Review</h2>',
            );
            await fs.writeFile(path.join(root, 'src.txt'), 'change\n');
          }
          const next = {
            refine: 'Ready',
            implement: 'In Review',
            review: 'QA',
            rework: 'In Review',
          }[phase as 'refine'];
          await fs.writeFile(taskFile, report('A1', next, next === 'QA' ? PASSING_REVIEW : ''));
          return OK;
        },
      }),
      async finalize(taskFile) {
        events.push('finalize');
        await fs.writeFile(taskFile, report('A1', 'Done'));
        git(root, ['add', '-A']);
        git(root, ['commit', '-q', '-m', 'finalize A1']);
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

    const pipelines = new PipelineStore(db.getDatabase());
    const base = pipelines.getDefaultPipeline()!;
    const strong = pipelines.createPipeline({
      name: 'Strong Tier',
      refine: { ...base.refine, harness: 'claude', model: 'claude-opus-5-5', sandbox: undefined },
      implement: {
        ...base.implement,
        harness: 'claude',
        model: 'claude-opus-5-5',
        sandbox: undefined,
      },
      review: { ...base.review, harness: 'codex', model: 'gpt-6.1-sol', sandbox: undefined },
      rework: { ...base.rework, harness: 'claude', model: 'claude-opus-5-5', sandbox: undefined },
    });

    const call = async (method: 'POST' | 'PUT', url: string, payload: object) =>
      daemon.app.inject({ method, url, payload });
    const registered = await call('POST', '/api/projects', { path: root });
    expect(registered.statusCode).toBe(201);
    const projectId = registered.json().data.id as string;
    const staged = await call('POST', '/api/queue/stage', {
      projectId,
      tasks: [
        {
          id: 'A1',
          href: 'A1.html',
          milestoneId: 'm1',
          milestoneTitle: 'M1',
          pipelineId: strong.id,
        },
      ],
    });
    expect(staged.statusCode).toBe(201);
    return {
      root,
      daemon,
      coordinator,
      events,
      taskFile: path.join(taskDir, 'A1.html'),
      start: () =>
        daemon.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` }),
      resolve: (payload: object) => call('POST', `/api/projects/${projectId}/run/resolve`, payload),
      /** Sets the modes in the editor's way: one PUT of the pipeline. */
      setModes: async () => {
        const saved = await call('PUT', `/api/pipelines/${strong.id}`, {
          refine: { sandbox: 'auto' },
          implement: { sandbox: 'auto' },
          review: { sandbox: 'workspace-write' },
          rework: { sandbox: 'acceptEdits' },
        });
        expect(saved.statusCode).toBe(200);
      },
      /** Rewrites the copy the started task runs on, as an older run could have left it. */
      editSnapshot: (edit: (snapshot: PipelineRecord) => void) => {
        const row = db
          .getDatabase()
          .prepare('SELECT id, pipeline_snapshot FROM queue_items')
          .get() as { id: string; pipeline_snapshot: string };
        const snapshot = JSON.parse(row.pipeline_snapshot) as PipelineRecord;
        edit(snapshot);
        db.getDatabase()
          .prepare('UPDATE queue_items SET pipeline_snapshot = ? WHERE id = ?')
          .run(JSON.stringify(snapshot), row.id);
      },
    };
  }

  it('refuses a start that names each stage with no mode and the mode to set, and starts once they are set', async () => {
    const made = await world();
    const before = await fs.readFile(made.taskFile, 'utf8');

    const refused = await made.start();
    expect(refused.statusCode).toBe(409);
    const error = refused.json().error;
    expect(error.code).toBe('CONFLICT');
    expect(error.message).toBe(`Permission preflight failed: ${STRONG_TIER_MESSAGE}`);
    expect(error.stages).toEqual(STRONG_TIER_STAGES);
    // No run, no agent, nothing written.
    expect(made.coordinator.getStatus()).toMatchObject({ state: 'idle', runId: null });
    expect(made.events).toEqual([]);
    expect(await fs.readFile(made.taskFile, 'utf8')).toBe(before);
    expect(git(made.root, ['status', '--porcelain'])).toBe('');

    await made.setModes();
    expect((await made.start()).statusCode).toBe(202);
    expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
    expect(made.events).toEqual(['refine', 'implement', 'review', 'finalize']);
  }, 20_000);

  it('refuses to go on with a started task whose copy cannot write, and goes on once it can', async () => {
    const made = await world('on', 'implement');
    await made.setModes();
    expect((await made.start()).statusCode).toBe(202);
    expect((await made.coordinator.waitForCompletion()).state).toBe('halted');
    made.editSnapshot((snapshot) => delete snapshot.implement.sandbox);
    const halt = made.daemon.haltSupervisor!.currentHalt;

    const refused = await made.resolve({ action: 'retry', taskId: 'A1' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe(
      'Resume preflight failed: Strong Tier (as task A1 started on it) implement runs claude with no ' +
        'mode, which cannot write headless: set auto or acceptEdits. Every phase writes to the ' +
        'repository. Set a mode on each stage in the pipeline editor. A started task keeps the copy ' +
        'it started on: abort the run, assign the task its pipeline again in the queue, then start ' +
        'the queue.',
    );
    expect(refused.json().error.stages).toEqual([
      expect.objectContaining({ task: 'A1', phase: 'implement', sandbox: null }),
    ]);
    // The halt is the one that was there, and no agent ran again.
    expect(made.coordinator.getStatus().state).toBe('halted');
    expect(made.daemon.haltSupervisor!.currentHalt).toEqual(halt);
    expect(made.events).toEqual(['refine', 'implement']);

    made.editSnapshot((snapshot) => (snapshot.implement.sandbox = 'auto'));
    expect((await made.resolve({ action: 'retry', taskId: 'A1' })).statusCode).toBe(200);
    expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
    expect(made.events).toEqual(['refine', 'implement', 'implement', 'review', 'finalize']);
  }, 20_000);

  it('is off for a coordinator on test adapters that is told nothing', async () => {
    const made = await world('untold');
    expect((await made.start()).statusCode).toBe(202);
    expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
  }, 20_000);
});
