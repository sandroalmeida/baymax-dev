import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { PipelineStore } from '../src/db/pipelines.js';
import type { PipelineStageConfig } from '../src/db/types.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import { createDaemonServer } from '../src/server/index.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import { alignAgentOfHarness, skillStanding, type AlignmentFile } from '../src/skills/install.js';
import { unalignedMessage, unalignedStages } from '../src/skills/startCheck.js';
import type { HarnessAdapter, HarnessExecutionResult } from '../src/supervisor/types.js';

function report(id: string, status: string, extra = ''): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}<h2>Summary</h2><p>Body</p></body></html>`;
}

const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';
const FAILED_ROUNDS = [1, 2, 3]
  .map(
    (day) =>
      `<div class="callout callout--bad"><b>Review 2026-10-0${day} — confidence 88 — Changes requested</b></div>`,
  )
  .join('');
const CLARIFY =
  '<!-- CLARIFY\n  1. Which database?\n-->\n<div class="callout callout--warn"><b>Needs clarification</b></div>';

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

type Harness = (context: {
  phase: string;
  id: string;
  taskFile: string;
  root: string;
}) => Promise<HarnessExecutionResult>;

/** Writes the phase's expected next badge, as a real harness would. */
async function advance(phase: string, id: string, taskFile: string, root: string) {
  if (phase === 'implement') {
    const writeups = path.join(root, 'docs', 'pr-writeups');
    await fs.mkdir(writeups, { recursive: true });
    await fs.writeFile(
      path.join(writeups, `${id}-pr-writeup.html`),
      '<h3><span class="file">src.txt</span></h3><h2>Review</h2>',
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

const completes: Harness = async ({ phase, id, taskFile, root }) => {
  await advance(phase, id, taskFile, root);
  return OK;
};

describe('the harness a stage names and the agent whose folder it reads', () => {
  it('reads Claude, Codex and Antigravity', () => {
    expect(alignAgentOfHarness('claude')).toBe('claude');
    expect(alignAgentOfHarness('claude-code')).toBe('claude');
    expect(alignAgentOfHarness(' Claude-Code ')).toBe('claude');
    expect(alignAgentOfHarness('codex')).toBe('codex');
    expect(alignAgentOfHarness('agy')).toBe('agy');
    expect(alignAgentOfHarness('opencode')).toBe('opencode');
    expect(alignAgentOfHarness('homelab')).toBe('opencode');
    for (const other of ['']) {
      expect(alignAgentOfHarness(other)).toBeNull();
    }
  });
});

describe("a skill's standing for an agent", () => {
  const file = (entry: Partial<AlignmentFile>): AlignmentFile => ({
    key: 'review-report',
    file: 'SKILL.md',
    path: '/home/.codex/skills/review-report/SKILL.md',
    status: 'same',
    registryVersion: 2,
    installedVersion: 2,
    ...entry,
  });

  it('is that of SKILL.md alone, whatever agents/openai.yaml says', () => {
    for (const yaml of ['kept', 'missing', 'refused'] as const) {
      expect(
        skillStanding(
          [file({}), file({ file: 'agents/openai.yaml', status: yaml })],
          'review-report',
        ),
      ).toEqual({
        key: 'review-report',
        status: 'aligned',
        registryVersion: 2,
        installedVersion: 2,
      });
    }
  });

  it('keeps the names differs, missing and refused, and the reason of a refusal', () => {
    expect(
      skillStanding([file({ status: 'differs', installedVersion: 1 })], 'review-report'),
    ).toEqual({ key: 'review-report', status: 'differs', registryVersion: 2, installedVersion: 1 });
    expect(
      skillStanding([file({ status: 'missing', installedVersion: null })], 'review-report')!.status,
    ).toBe('missing');
    expect(
      skillStanding([file({ status: 'refused', reason: 'a link' })], 'review-report'),
    ).toMatchObject({ status: 'refused', reason: 'a link' });
  });

  it('is none for a skill the preview does not hold', () => {
    expect(skillStanding([file({})], 'refine-report')).toBeNull();
    expect(skillStanding([file({ file: 'agents/openai.yaml' })], 'review-report')).toBeNull();
  });
});

describe('a queue run starts only on aligned skills (M8.6·2)', () => {
  let directory: string | undefined;
  const daemons: ReturnType<typeof createDaemonServer>[] = [];

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) {
      await daemon.drainCoordinator?.waitForCompletion();
      await daemon.stop();
    }
    // Restored only once every daemon is stopped, so no harness can spawn under the real PATH.
    vi.unstubAllEnvs();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  /** The test's own home for the agents' folders: nothing here reads the real one. */
  const home = () => path.join(directory!, 'agents-home');
  const installed = (agent: 'claude' | 'codex', key: string, file = 'SKILL.md') =>
    path.join(home(), `.${agent}`, 'skills', key, ...file.split('/'));

  async function world(
    tasks: Record<string, string>,
    harness: Harness = completes,
    /**
     * What the coordinator is told about the check: where to look, nothing, or `null`. `daemon`
     * is the coordinator as the daemon builds it: told nothing, and with no test adapters.
     */
    check: 'on' | 'untold' | 'off' | 'daemon' = 'on',
  ) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-skill-check-')));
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

    const dbPath = path.join(directory, 'baymax.db');
    const db = createDatabaseManager({ dbPath });
    const multiplexer = new TerminalMultiplexer();
    const haltSupervisor = new HaltSupervisor({ multiplexer });
    const events: string[] = [];
    const coordinator = new DrainCoordinator({
      db,
      multiplexer,
      haltSupervisor,
      // Test adapters run the phases. The check is told where to look, so it is on.
      ...(check === 'on'
        ? { skillAlignment: { homeDir: home() } }
        : check === 'off'
          ? { skillAlignment: null }
          : {}),
      ...(check === 'daemon'
        ? // The installed CLIs' flags are not this test's subject, and none is to be looked for.
          { compatibility: null }
        : {
            adapterFactory: (phase): HarnessAdapter => ({
              kind: 'codex',
              name: 'test harness',
              async execute(prompt) {
                const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
                const id = path.basename(taskFile, '.html');
                events.push(`${id}:${phase}`);
                return harness({ phase, id, taskFile, root });
              },
            }),
          }),
      async finalize(taskFile) {
        const id = path.basename(taskFile, '.html');
        events.push(`${id}:finalize`);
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
      skillAlignment: { homeDir: home(), backupDir: path.join(directory, 'skill-backups') },
    });
    daemons.push(daemon);
    await daemon.start();

    const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      daemon.app.inject({ method, url, ...(payload ? { payload } : {}) });
    const registered = await call('POST', '/api/projects', { path: root });
    expect(registered.statusCode).toBe(201);
    const projectId = registered.json().data.id as string;
    /** Puts the tasks on the queue, each on the pipeline named for it or on the default. */
    const stage = async (pipelineOf: Record<string, string> = {}) => {
      const staged = await call('POST', '/api/queue/stage', {
        projectId,
        tasks: Object.keys(tasks).map((id) => ({
          id,
          href: `${id}.html`,
          milestoneId: 'm1',
          milestoneTitle: 'M1',
          ...(pipelineOf[id] ? { pipelineId: pipelineOf[id] } : {}),
        })),
      });
      expect(staged.statusCode).toBe(201);
    };
    const pipelines = new PipelineStore(db.getDatabase());
    /** Installs skills, as the owner does with Align: every stored one unless some are named. */
    const align = async (keys?: string[], agents = ['claude', 'codex']) => {
      const stored = (await call('GET', '/api/skills')).json().data as Array<{ key: string }>;
      const applied = await call('POST', '/api/skill-alignment/apply', {
        agents,
        keys: keys ?? stored.map((skill) => skill.key),
      });
      expect(applied.statusCode).toBe(200);
    };
    /** Saves a new version of a stored skill: every installed copy is now behind it. */
    const edit = async (key: string) => {
      const saved = await call('PUT', `/api/skills/${key}`, {
        description: `The ${key} skill, as edited after it was installed.`,
      });
      expect(saved.statusCode).toBe(200);
    };
    /** Every file under the stand-in home with its text, to see that a check wrote nothing. */
    const homeFiles = async () => {
      const files: Record<string, string> = {};
      const entries = await fs
        .readdir(home(), { recursive: true, withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        files[path.relative(home(), file)] = await fs.readFile(file, 'utf8');
      }
      return files;
    };
    return {
      root,
      daemon,
      coordinator,
      events,
      pipelines,
      projectId,
      stage,
      align,
      edit,
      homeFiles,
      taskFile: (id: string) => path.join(taskDir, `${id}.html`),
      start: () => call('POST', `/api/projects/${projectId}/run/start`),
      resolve: (payload: object) => call('POST', `/api/projects/${projectId}/run/resolve`, payload),
      preview: async (query = '') =>
        (await call('GET', `/api/skill-alignment${query}`)).json().data.agents as Array<{
          agent: string;
          supported: boolean;
          files: AlignmentFile[];
          skills: Array<{ key: string; status: string; installedVersion: number | null }>;
        }>,
    };
  }

  describe('a start', () => {
    it('is refused after a stored skill was edited, naming the phase, skill, agent and status, and succeeds once Align is applied', async () => {
      const made = await world({ A1: report('A1', 'Open') });
      await made.stage();
      await made.align();
      // The default pipeline reviews on Codex.
      expect(made.pipelines.getDefaultPipeline()!.review.harness).toBe('codex');
      await made.edit('review-report');
      const before = await made.homeFiles();

      const refused = await made.start();
      expect(refused.statusCode).toBe(409);
      const error = refused.json().error;
      expect(error.skills).toEqual([
        { phase: 'review', skill: 'review-report', agent: 'codex', status: 'differs' },
      ]);
      expect(error.message).toBe(
        'Skill preflight failed: review runs review-report on codex: the installed copy differs from the stored skill. Align the skill in the Skills tab, then try again.',
      );
      expect(error.code).toBe('CONFLICT');
      // No run, no agent, and nothing written: not in the agents' folders, not in the repository.
      expect(made.coordinator.getStatus()).toMatchObject({ state: 'idle', runId: null });
      expect(made.events).toEqual([]);
      expect(await made.homeFiles()).toEqual(before);
      expect(git(made.root, ['status', '--porcelain'])).toBe('');

      await made.align(['review-report']);
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
      expect(made.events).toEqual(['A1:refine', 'A1:implement', 'A1:review', 'A1:finalize']);
    }, 20_000);

    it('reports a hand edit to an installed copy as differs, and the preview shows that edit', async () => {
      const made = await world({ A1: report('A1', 'Open') });
      await made.stage();
      await made.align();
      const copy = installed('claude', 'refine-report');
      const text = await fs.readFile(copy, 'utf8');
      await fs.writeFile(copy, text.replace('---\n\n', '---\n\nA line the owner added by hand.\n'));

      const [claude] = await made.preview('?agent=claude&key=refine-report');
      expect(claude!.skills).toEqual([
        { key: 'refine-report', status: 'differs', registryVersion: 1, installedVersion: 1 },
      ]);
      const marked = claude!.files[0]!.diff!.filter((line) => line.kind !== 'same');
      expect(marked).toEqual([{ kind: 'removed', text: 'A line the owner added by hand.' }]);

      const refused = await made.start();
      expect(refused.statusCode).toBe(409);
      // Refine and rework run on Claude; only refine runs the skill that was edited.
      expect(refused.json().error.skills).toEqual([
        { phase: 'refine', skill: 'refine-report', agent: 'claude', status: 'differs' },
      ]);
    }, 20_000);

    it('is refused for a copy that is missing and for a path that is a link, and names every stage', async () => {
      const made = await world({ A1: report('A1', 'Open') });
      await made.stage();
      await made.align();
      // Implement runs on Codex, rework on Claude.
      await fs.rm(path.dirname(installed('codex', 'implement-report')), { recursive: true });
      const folder = path.dirname(installed('claude', 'address-report-review'));
      await fs.rename(folder, `${folder}-elsewhere`);
      await fs.symlink(`${folder}-elsewhere`, folder);

      const refused = await made.start();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.skills).toEqual([
        { phase: 'implement', skill: 'implement-report', agent: 'codex', status: 'missing' },
        {
          phase: 'rework',
          skill: 'address-report-review',
          agent: 'claude',
          status: 'refused',
          reason: `${folder} is a symbolic link`,
        },
      ]);
      expect(refused.json().error.message).toBe(
        'Skill preflight failed: implement runs implement-report on codex: the installed copy is missing; ' +
          `rework runs address-report-review on claude: the installed copy is refused (${folder} is a symbolic link). ` +
          'Align the skill in the Skills tab, then try again.',
      );
      expect(made.events).toEqual([]);
    }, 20_000);

    it('is refused when nothing was ever installed, for all four stages', async () => {
      const made = await world({ A1: report('A1', 'Open') });
      await made.stage();
      const refused = await made.start();
      expect(refused.statusCode).toBe(409);
      expect(
        (refused.json().error.skills as Array<Record<string, string>>).map((stage) => [
          stage.phase,
          stage.agent,
          stage.status,
        ]),
      ).toEqual([
        ['refine', 'claude', 'missing'],
        ['implement', 'codex', 'missing'],
        ['review', 'codex', 'missing'],
        ['rework', 'claude', 'missing'],
      ]);
      // The check made no folder on its way.
      expect(await made.homeFiles()).toEqual({});
      await expect(fs.stat(home())).rejects.toThrow();
    }, 20_000);

    it('requires OpenCode skill alignment before starting a pipeline on its stages', async () => {
      const made = await world({ A1: report('A1', 'Open') });
      const local = made.pipelines.getPipelineByName('Economy Local')!;
      for (const phase of ['refine', 'implement', 'review', 'rework'] as const) {
        expect(local[phase].harness).toBe('opencode');
      }
      await made.stage({ A1: local.id });

      expect((await made.start()).statusCode).toBe(409);
      await made.align(undefined, ['opencode']);
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
      const [opencode] = await made.preview('?agent=opencode');
      expect(opencode).toMatchObject({ agent: 'opencode', supported: true });
      expect(opencode.skills.every((skill) => skill.status === 'aligned')).toBe(true);
    }, 20_000);

    it('starts on a Codex copy whose SKILL.md is aligned and whose agents/openai.yaml is missing or written by hand', async () => {
      const made = await world({ A1: report('A1', 'Open'), A2: report('A2', 'Open') });
      await made.stage();
      await made.align();
      await fs.rm(installed('codex', 'implement-report', 'agents/openai.yaml'));
      await fs.writeFile(
        installed('codex', 'review-report', 'agents/openai.yaml'),
        'interface:\n  display_name: "Mine"\n',
      );
      const codex = (await made.preview('?agent=codex'))[0]!;
      expect(codex.skills.map((skill) => skill.status)).toEqual([
        'aligned',
        'aligned',
        'aligned',
        'aligned',
      ]);

      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
    }, 20_000);

    it('does not check the pipeline of a task that is already finished', async () => {
      const made = await world({ A1: report('A1', 'Done'), A2: report('A2', 'Open') });
      const local = made.pipelines.getPipelineByName('Economy Local')!;
      // The finished task is on the default pipeline, whose skills were never installed.
      await made.stage({ A2: local.id });
      await made.align(undefined, ['opencode']);
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
    }, 20_000);

    it('checks a started task on its own copy of the pipeline, not on the pipeline as it is now', async () => {
      let failImplement = true;
      const made = await world({ A1: report('A1', 'Open') }, async (context) => {
        await advance(context.phase, context.id, context.taskFile, context.root);
        if (context.phase === 'implement' && failImplement) {
          failImplement = false;
          return FAILED;
        }
        return OK;
      });
      await made.stage();
      await made.align();
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('halted');
      expect((await made.resolve({ action: 'abort' })).statusCode).toBe(200);
      git(made.root, ['add', '-A']);
      git(made.root, ['commit', '-q', '-m', 'the bundle, kept']);

      // The pipeline moves to OpenCode; the task keeps the copy it started with, on Codex.
      const pipeline = made.pipelines.getDefaultPipeline()!;
      const opencode: PipelineStageConfig = { harness: 'opencode', model: 'local' };
      made.pipelines.updatePipeline(pipeline.id, {
        refine: opencode,
        implement: opencode,
        review: opencode,
        rework: opencode,
      });
      await made.edit('review-report');
      const refused = await made.start();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.skills).toEqual([
        { phase: 'review', skill: 'review-report', agent: 'codex', status: 'differs' },
      ]);
    }, 20_000);

    it('is not checked for a coordinator on test adapters that is told nothing, or told null', async () => {
      for (const check of ['untold', 'off'] as const) {
        const made = await world({ A1: report('A1', 'Open') }, completes, check);
        await made.stage();
        expect((await made.start()).statusCode).toBe(202);
        expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
        expect(await made.homeFiles()).toEqual({});
        await made.daemon.stop();
        daemons.splice(0);
        await fs.rm(directory!, { recursive: true, force: true });
      }
    }, 30_000);

    it('is checked by a coordinator as the daemon builds it, told nothing, under the home the environment names', async () => {
      // No agent CLI can be found: whatever this test shows, none is started.
      const emptyBin = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-no-cli-'));
      vi.stubEnv('PATH', `${emptyBin}:/usr/bin:/bin`);
      try {
        const made = await world({ A1: report('A1', 'Open') }, completes, 'daemon');
        // The daemon's own default: the agents' folders under BAYMAX_AGENTS_HOME.
        vi.stubEnv('BAYMAX_AGENTS_HOME', home());
        await made.stage();

        const refused = await made.start();
        expect(refused.statusCode).toBe(409);
        expect(
          (refused.json().error.skills as Array<Record<string, string>>).map((stage) => [
            stage.phase,
            stage.agent,
            stage.status,
          ]),
        ).toEqual([
          ['refine', 'claude', 'missing'],
          ['implement', 'codex', 'missing'],
          ['review', 'codex', 'missing'],
          ['rework', 'claude', 'missing'],
        ]);
        expect(made.coordinator.getStatus()).toMatchObject({ state: 'idle', runId: null });
        expect(await made.homeFiles()).toEqual({});

        // One copy installed there is found there: the check reads that home and no other.
        await made.align(['refine-report']);
        const again = await made.start();
        expect(again.statusCode).toBe(409);
        expect(
          (again.json().error.skills as Array<Record<string, string>>).map((stage) => stage.phase),
        ).toEqual(['implement', 'review', 'rework']);
      } finally {
        await fs.rm(emptyBin, { recursive: true, force: true });
      }
    }, 20_000);

    it('answers as it does today when it is refused for another reason', async () => {
      const made = await world({ A1: report('A1', 'Done') });
      await made.stage();
      // Nothing is installed, but the queue has no unfinished task: that is what the answer says.
      const refused = await made.start();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toEqual({
        code: 'CONFLICT',
        message: 'Queue preflight failed: Queue has no unfinished tasks',
        statusCode: 409,
      });
    }, 20_000);
  });

  describe('a halted run', () => {
    /** A run that halts in implement, with the review skill edited since it was installed. */
    const haltedOnStaleSkill = async (
      tasks: Record<string, string> = { A1: report('A1', 'Ready') },
    ) => {
      let failImplement = true;
      const made = await world(tasks, async ({ phase, id, taskFile, root }) => {
        await advance(phase, id, taskFile, root);
        if (phase === 'implement' && failImplement) {
          failImplement = false;
          return FAILED;
        }
        return OK;
      });
      await made.stage();
      await made.align();
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('halted');
      await made.edit('review-report');
      return made;
    };
    const STALE = [{ phase: 'review', skill: 'review-report', agent: 'codex', status: 'differs' }];

    it('does not go on after a retry while a skill differs, and goes on once Align is applied', async () => {
      const made = await haltedOnStaleSkill();
      const halt = made.daemon.haltSupervisor!.currentHalt;
      const reportBefore = await fs.readFile(made.taskFile('A1'), 'utf8');
      const homeBefore = await made.homeFiles();

      const refused = await made.resolve({ action: 'retry', taskId: 'A1', note: 'Try again' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.skills).toEqual(STALE);
      expect(refused.json().error.message).toBe(
        'Resume preflight failed: review runs review-report on codex: the installed copy differs from the stored skill. Align the skill in the Skills tab, then try again.',
      );
      // The halt is the one that was there, and nothing was written.
      expect(made.coordinator.getStatus().state).toBe('halted');
      expect(made.daemon.haltSupervisor!.currentHalt).toEqual(halt);
      expect(await fs.readFile(made.taskFile('A1'), 'utf8')).toBe(reportBefore);
      expect(await made.homeFiles()).toEqual(homeBefore);
      expect(made.events).toEqual(['A1:implement']);

      await made.align(['review-report']);
      expect((await made.resolve({ action: 'retry', taskId: 'A1' })).statusCode).toBe(200);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
      expect(made.events).toEqual(['A1:implement', 'A1:review', 'A1:finalize']);
    }, 20_000);

    it('does not skip on to a task whose skill differs, and skips once Align is applied', async () => {
      const made = await haltedOnStaleSkill({
        A1: report('A1', 'Ready'),
        A2: report('A2', 'Open'),
      });
      // A skip must leave no bundle behind; the halted task's is put away first.
      git(made.root, ['stash', '-q', '--include-untracked']);
      const halt = made.daemon.haltSupervisor!.currentHalt;
      const reportBefore = await fs.readFile(made.taskFile('A1'), 'utf8');

      const refused = await made.resolve({ action: 'skip', taskId: 'A1' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.skills).toEqual(STALE);
      expect(made.coordinator.getStatus()).toMatchObject({ state: 'halted', skippedTaskIds: [] });
      expect(made.daemon.haltSupervisor!.currentHalt).toEqual(halt);
      expect(await fs.readFile(made.taskFile('A1'), 'utf8')).toBe(reportBefore);
      expect(git(made.root, ['status', '--porcelain'])).toBe('');
      expect(made.events).toEqual(['A1:implement']);

      await made.align(['review-report']);
      expect((await made.resolve({ action: 'skip', taskId: 'A1' })).statusCode).toBe(200);
      const final = await made.coordinator.waitForCompletion();
      expect(final).toMatchObject({ state: 'completed', skippedTaskIds: ['A1'] });
      expect(made.events).toContain('A2:finalize');
    }, 20_000);

    it('never refuses an abort', async () => {
      const made = await haltedOnStaleSkill();
      const aborted = await made.resolve({ action: 'abort' });
      expect(aborted.statusCode).toBe(200);
      expect(made.coordinator.getStatus().state).toBe('aborted');
    }, 20_000);

    it.each(['on', 'off'] as const)(
      'leaves a later task whose report is gone to the run, with the check %s',
      async (check) => {
        let failImplement = true;
        const made = await world(
          { A1: report('A1', 'Ready'), A2: report('A2', 'Open') },
          async ({ phase, id, taskFile, root }) => {
            await advance(phase, id, taskFile, root);
            if (phase === 'implement' && failImplement) {
              failImplement = false;
              return FAILED;
            }
            return OK;
          },
          check,
        );
        await made.stage();
        await made.align();
        expect((await made.start()).statusCode).toBe(202);
        expect((await made.coordinator.waitForCompletion()).state).toBe('halted');
        // The report of the task behind is removed, in a commit of its own.
        git(made.root, ['rm', '-q', 'docs/tasks/A2.html']);
        git(made.root, ['commit', '-q', '-m', 'A2 is gone', '--', 'docs/tasks/A2.html']);

        // The resume is not refused for it: A1 goes on, and the run halts when it reaches A2.
        const retried = await made.resolve({ action: 'retry', taskId: 'A1' });
        expect(retried.statusCode).toBe(200);
        const final = await made.coordinator.waitForCompletion();
        expect(made.events).toEqual(['A1:implement', 'A1:review', 'A1:finalize']);
        expect(final.state).toBe('halted');
        expect(made.daemon.haltSupervisor!.currentHalt?.message).toContain('A2.html');
      },
      20_000,
    );

    it('does not check the task that a skip leaves behind', async () => {
      let failImplement = true;
      const made = await world(
        { A1: report('A1', 'Ready'), A2: report('A2', 'Open') },
        async ({ phase, id, taskFile, root }) => {
          if (id === 'A1' && phase === 'implement' && failImplement) {
            failImplement = false;
            return FAILED;
          }
          await advance(phase, id, taskFile, root);
          return OK;
        },
      );
      // A1 alone runs a review skill of its own, on a pipeline of its own.
      const created = await made.daemon.app.inject({
        method: 'POST',
        url: '/api/skills',
        payload: {
          key: 'strict-review',
          name: 'Strict review',
          description: 'Reviews a report strictly.',
          body: '# Strict review\n',
        },
      });
      expect(created.statusCode).toBe(201);
      const own = made.pipelines.clonePipeline(made.pipelines.getDefaultPipeline()!.id, 'Own');
      made.pipelines.updatePipeline(own.id, { review: { skill: 'strict-review' } });
      await made.stage({ A1: own.id });
      await made.align();
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('halted');
      await made.edit('strict-review');

      // A retry would run A1 again, on the skill that differs.
      const retried = await made.resolve({ action: 'retry', taskId: 'A1' });
      expect(retried.statusCode).toBe(409);
      expect(retried.json().error.skills).toEqual([
        { phase: 'review', skill: 'strict-review', agent: 'codex', status: 'differs' },
      ]);
      // A skip leaves A1 behind: what is left to run is A2, whose skills are aligned.
      const skipped = await made.resolve({ action: 'skip', taskId: 'A1' });
      expect(skipped.statusCode).toBe(200);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
      expect(made.events).toContain('A2:finalize');
    }, 20_000);

    it('writes no answer into the report while a skill differs, and takes the answer once Align is applied', async () => {
      const made = await world({ A1: report('A1', 'Needs clarification', CLARIFY) });
      await made.stage();
      await made.align();
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('halted');
      expect(made.daemon.haltSupervisor!.currentHalt?.reason).toBe('NEEDS_CLARIFICATION');
      await made.edit('review-report');
      const before = await fs.readFile(made.taskFile('A1'), 'utf8');

      const refused = await made.resolve({ action: 'clarify', answers: ['SQLite'] });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.skills).toEqual(STALE);
      expect(await fs.readFile(made.taskFile('A1'), 'utf8')).toBe(before);
      expect(git(made.root, ['status', '--porcelain'])).toBe('');
      expect(made.daemon.haltSupervisor!.currentHalt?.reason).toBe('NEEDS_CLARIFICATION');
      expect(made.events).toEqual([]);

      await made.align(['review-report']);
      expect((await made.resolve({ action: 'clarify', answers: ['SQLite'] })).statusCode).toBe(200);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
    }, 20_000);

    it('records no approval while a skill differs, and takes the approval once Align is applied', async () => {
      const made = await world(
        { A1: report('A1', 'Ready') },
        async ({ phase, id, taskFile, root }) => {
          await advance(phase, id, taskFile, root);
          if (phase === 'review')
            await fs.writeFile(taskFile, report(id, 'In progress', FAILED_ROUNDS));
          return OK;
        },
      );
      await made.stage();
      await made.align();
      expect((await made.start()).statusCode).toBe(202);
      expect((await made.coordinator.waitForCompletion()).state).toBe('halted');
      expect(made.daemon.haltSupervisor!.currentHalt?.reason).toBe('REWORK_CAP_EXCEEDED');
      await made.edit('review-report');
      const before = await fs.readFile(made.taskFile('A1'), 'utf8');
      const writeup = path.join(made.root, 'docs', 'pr-writeups', 'A1-pr-writeup.html');
      const writeupBefore = await fs.readFile(writeup, 'utf8');

      const refused = await made.resolve({ action: 'approve', note: 'Checked by hand' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.skills).toEqual(STALE);
      expect(await fs.readFile(made.taskFile('A1'), 'utf8')).toBe(before);
      expect(await fs.readFile(writeup, 'utf8')).toBe(writeupBefore);
      expect(made.daemon.haltSupervisor!.currentHalt?.reason).toBe('REWORK_CAP_EXCEEDED');

      await made.align(['review-report']);
      const approved = await made.resolve({ action: 'approve', note: 'Checked by hand' });
      expect(approved.statusCode).toBe(200);
      expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
    }, 20_000);
  });

  it('halts before any phase of a task added during the run whose skill is no longer aligned (M10.2·5)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const refining = new Promise<void>((resolve) => (entered = resolve));
    const made = await world(
      { A1: report('A1', 'Open'), A2: report('A2', 'Open') },
      async (context) => {
        if (context.id === 'A1' && context.phase === 'refine') {
          entered();
          await gate;
        }
        return completes(context);
      },
    );
    const call = (method: 'POST', url: string, payload: object) =>
      made.daemon.app.inject({ method, url, payload });
    const stageOne = (id: string) =>
      call('POST', '/api/queue/stage', {
        projectId: made.projectId,
        tasks: [{ id, href: `${id}.html`, milestoneId: 'm1', milestoneTitle: 'M1' }],
      });
    expect((await stageOne('A1')).statusCode).toBe(201);
    await made.align();
    expect((await made.start()).statusCode).toBe(202);
    await refining;

    // While A1 runs, the owner edits a skill and adds A2: A1 passed its checks at the start,
    // A2 was never checked.
    await made.edit('implement-report');
    expect((await stageOne('A2')).statusCode).toBe(201);
    release();

    const halted = await made.coordinator.waitForCompletion();
    expect(halted).toMatchObject({ state: 'halted', taskId: 'A2' });
    expect(halted.message).toBe(
      "Preflight failed for task A2, added after the run's checks: implement runs implement-report on codex: the installed copy differs from the stored skill. Align the skill in the Skills tab, then try again.",
    );
    const halt = (
      await made.daemon.app.inject({
        method: 'GET',
        url: `/api/projects/${made.projectId}/run/halt`,
      })
    ).json().data.currentHalt;
    expect(halt).toMatchObject({ reason: 'HARNESS_EXECUTION_FAILED', taskId: 'A2' });
    expect(made.events).toContain('A1:finalize');
    expect(made.events.filter((event) => event.startsWith('A2:'))).toEqual([]);

    // Once the skill is aligned again, a retry runs A2 in the same run.
    await made.align(['implement-report']);
    expect((await made.resolve({ action: 'retry' })).statusCode).toBe(200);
    expect((await made.coordinator.waitForCompletion()).state).toBe('completed');
    expect(made.events.filter((event) => event.startsWith('A2:'))).toEqual([
      'A2:refine',
      'A2:implement',
      'A2:review',
      'A2:finalize',
    ]);
  }, 20_000);
});

describe('the stages a run may not start on', () => {
  const stage = (harness: string, skill?: string): PipelineStageConfig => ({
    harness,
    model: 'm',
    ...(skill ? { skill } : {}),
  });

  it('names a skill the registry does not hold, and reads no file for it', async () => {
    const pipeline = {
      refine: stage('unknown'),
      implement: stage('unknown'),
      review: stage('claude-code', 'gone'),
      rework: stage('unknown'),
    };
    const unaligned = await unalignedStages([pipeline], { getSkill: () => null }, '/nowhere');
    expect(unaligned).toEqual([
      { phase: 'review', skill: 'gone', agent: 'claude', status: 'unknown' },
    ]);
    expect(unalignedMessage(unaligned)).toBe(
      'review runs gone on claude: the skill is unknown to the registry. Give the stage a skill the registry holds, then try again.',
    );
    // Beside a copy that can be aligned, the answer says how to clear that one.
    expect(
      unalignedMessage([
        ...unaligned,
        { phase: 'refine', skill: 'refine-report', agent: 'codex', status: 'missing' },
      ]),
    ).toBe(
      'review runs gone on claude: the skill is unknown to the registry; refine runs refine-report on codex: the installed copy is missing. Align the skill in the Skills tab, then try again.',
    );
  });

  it('lists a phase, skill and agent that several pipelines share once', async () => {
    const pipeline = {
      refine: stage('claude'),
      implement: stage('claude'),
      review: stage('claude'),
      rework: stage('claude'),
    };
    const asked: string[] = [];
    const unaligned = await unalignedStages(
      [pipeline, pipeline, { ...pipeline, review: stage('codex') }],
      {
        getSkill: (key) => {
          asked.push(key);
          return null;
        },
      },
      '/nowhere',
    );
    expect(unaligned.map((entry) => `${entry.phase} ${entry.agent}`)).toEqual([
      'refine claude',
      'implement claude',
      'review claude',
      'rework claude',
      'review codex',
    ]);
    // Each skill is looked up once, however many stages name it.
    expect(asked.sort()).toEqual([
      'address-report-review',
      'implement-report',
      'refine-report',
      'review-report',
    ]);
  });
});
