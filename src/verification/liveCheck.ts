import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { DEFAULT_MIGRATIONS } from '../db/migrations/index.js';
import { getDefaultBaymaxDir } from '../db/paths.js';
import { SKILL_PHASES } from '../types/phaseSkills.js';
import { SUGGESTED_WRITING_MODES, sandboxHarness, stageCanWrite } from '../types/sandbox.js';

/**
 * Baymax's own live check: the built daemon, started in isolation, takes one report from Open to
 * Done through its HTTP API with stand-in agents, and the run leaves its evidence behind. The
 * daemon's API action (`/api/live-check`) and the `live-check` command both run it.
 */

/** The five steps, in the order they run. Cleanup runs after a failure too. */
export const LIVE_CHECK_STEPS = ['launch', 'doctor', 'drive', 'evidence', 'cleanup'] as const;
export type LiveCheckStepName = (typeof LIVE_CHECK_STEPS)[number];

export interface LiveCheckStep {
  name: LiveCheckStepName;
  ok: boolean;
  message: string;
  durationMs: number;
}

export interface LiveCheckResult {
  id: string;
  state: 'running' | 'passed' | 'failed';
  startedAt: string;
  endedAt?: string;
  steps: LiveCheckStep[];
  /** The first step that failed; absent when every step passed. */
  failedStep?: LiveCheckStepName;
  /** Where the evidence is kept: `result.json`, `requests.jsonl`, `daemon.log` and the rest. */
  evidenceDir: string;
  /** A failure outside the steps: the evidence folder or `result.json` could not be written. */
  error?: string;
}

export interface LiveCheckOptions {
  id?: string;
  /** Where each check's evidence folder is made; `$BAYMAX_HOME/live-checks` by default. */
  evidenceRoot?: string;
  /** The checkout the built daemon and the stand-in agent are taken from. */
  packageRoot?: string;
  /** The built daemon's entry; `<packageRoot>/dist/src/start.js` by default. */
  startScript?: string;
  /** The stand-in agent; `<packageRoot>/test/helpers/fakeHarnessCli.mjs` by default. */
  standInCli?: string;
  /** How long the daemon may take to listen, and the run to reach each state. */
  timeoutMs?: number;
  /** Told each step as it ends, and the result as it stands. */
  onStep?: (step: LiveCheckStep, result: LiveCheckResult) => void;
  /**
   * Stops the check: the step under way fails as stopped, the steps after it are skipped, and
   * evidence and cleanup still run, so no scratch daemon or folder is left behind.
   */
  signal?: AbortSignal;
}

/** The checkout this module was built from: `dist/src/verification` or `src/verification`. */
export function defaultPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const up = here.split(path.sep).includes('dist') ? ['..', '..', '..'] : ['..', '..'];
  return path.resolve(here, ...up);
}

/** A check's ID: its start time, sortable, and a random suffix. Also its evidence folder name. */
export function newLiveCheckId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
}

export function liveCheckEvidenceRoot(): string {
  return path.join(getDefaultBaymaxDir(), 'live-checks');
}

const REPORT = 'task-live-check.html';
const TASK_ID = 'LIVE·1';
const QUESTION = 'Which file should the change touch?';
const ANSWER = 'live-check.txt';

class StepFailure extends Error {}

function fail(message: string): never {
  throw new StepFailure(message);
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A loopback port nothing listens on now. The daemon reads `BAYMAX_PORT=0` as unset and takes
 * 4000, the owner's daemon's port, so the check picks one itself.
 */
export async function freeLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Scratch {
  root: string;
  home: string;
  baymaxHome: string;
  agentsHome: string;
  bin: string;
  control: string;
  repo: string;
  origin: string;
}

/**
 * Runs the live check. A failure inside a step is a failed step in the result, not an error; it
 * throws only when its evidence folder cannot be made or `result.json` cannot be written.
 */
export async function runLiveCheck(options: LiveCheckOptions = {}): Promise<LiveCheckResult> {
  const id = options.id ?? newLiveCheckId();
  const packageRoot = options.packageRoot ?? defaultPackageRoot();
  const startScript = options.startScript ?? path.join(packageRoot, 'dist', 'src', 'start.js');
  const standInCli =
    options.standInCli ?? path.join(packageRoot, 'test', 'helpers', 'fakeHarnessCli.mjs');
  const timeoutMs = options.timeoutMs ?? 60_000;
  const evidenceDir = path.join(options.evidenceRoot ?? liveCheckEvidenceRoot(), id);
  await fs.mkdir(evidenceDir, { recursive: true });

  const result: LiveCheckResult = {
    id,
    state: 'running',
    startedAt: new Date().toISOString(),
    steps: [],
    evidenceDir,
  };
  const requests: string[] = [];
  let scratch: Scratch | undefined;
  let daemon: ChildProcess | undefined;
  let baseUrl = '';
  let daemonLog: ReturnType<typeof createWriteStream> | undefined;
  let daemonClosed: Promise<void> | undefined;
  /** Git for the scratch repositories: the scratch home, and none of the machine's Git config. */
  let gitEnv: NodeJS.ProcessEnv | undefined;
  const scratchGit = (cwd: string, args: string[]) => git(cwd, args, gitEnv);
  // Should the calling process exit before cleanup (a daemon stopped mid-check whose stop timed
  // out), the scratch daemon is killed and its folder removed on the way out.
  const onExit = () => {
    killGroup('SIGKILL');
    if (scratch) rmSync(scratch.root, { recursive: true, force: true });
  };
  const stopped = () => options.signal?.aborted === true;
  /**
   * The scratch daemon leads its own process group, so a kill reaches what it started too (the
   * harness probes of a start), and a terminal's Ctrl-C reaches only the caller, which stops the
   * check and cleans up.
   */
  function killGroup(signal: NodeJS.Signals) {
    if (!daemon?.pid) return;
    try {
      process.kill(-daemon.pid, signal);
    } catch {
      try {
        daemon.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }

  const step = async (name: LiveCheckStepName, body: () => Promise<string>) => {
    const started = Date.now();
    let entry: LiveCheckStep;
    try {
      if (stopped() && name !== 'evidence' && name !== 'cleanup')
        fail('stopped: the check was aborted');
      entry = { name, ok: true, message: await body(), durationMs: Date.now() - started };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry = { name, ok: false, message, durationMs: Date.now() - started };
      result.failedStep ??= name;
    }
    result.steps.push(entry);
    options.onStep?.(entry, result);
    return entry.ok;
  };

  /** One request to the scratch daemon, kept for the evidence. */
  const api = async (method: string, url: string, body?: unknown) => {
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${url}`, {
        method,
        signal: options.signal,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      // A request that got no answer (a stop, a daemon gone) is kept in the evidence too.
      const message = error instanceof Error ? error.message : String(error);
      requests.push(
        JSON.stringify({ at: new Date().toISOString(), method, url, body, error: message }),
      );
      throw error;
    }
    const text = await response.text();
    requests.push(
      JSON.stringify({
        at: new Date().toISOString(),
        method,
        url,
        body,
        status: response.status,
        answer: text,
      }),
    );
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Kept as text in the evidence.
    }
    return { status: response.status, json: json as { data?: unknown; error?: unknown } | null };
  };

  const waitFor = async (what: string, check: () => Promise<boolean>) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (stopped()) fail(`stopped: the check was aborted while waiting for ${what}`);
      if (await check()) return;
      await sleep(200);
    }
    fail(`timed out after ${timeoutMs} ms waiting for ${what}`);
  };

  // 1. Launch
  const launched = await step('launch', async () => {
    if (!existsSync(startScript))
      fail(`no built daemon at ${startScript}: run npm run build first`);
    if (!existsSync(standInCli)) fail(`no stand-in agent at ${standInCli}`);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-live-check-')));
    scratch = {
      root,
      home: path.join(root, 'home'),
      baymaxHome: path.join(root, 'baymax-home'),
      agentsHome: path.join(root, 'agents-home'),
      bin: path.join(root, 'bin'),
      control: path.join(root, 'control'),
      repo: path.join(root, 'repo'),
      origin: path.join(root, 'origin.git'),
    };
    for (const dir of [
      scratch.home,
      scratch.baymaxHome,
      scratch.agentsHome,
      scratch.bin,
      scratch.control,
    ]) {
      await fs.mkdir(dir, { recursive: true });
    }
    // The stand-in answers as `claude` and `codex`: no installed agent, no model call.
    for (const cli of ['claude', 'codex']) {
      await fs.writeFile(
        path.join(scratch.bin, cli),
        `#!/bin/sh\nexec "${process.execPath}" "${standInCli}" ${cli} "$@"\n`,
        { mode: 0o755 },
      );
    }
    // Refine asks one question, so the run halts once and is answered; review passes.
    await fs.writeFile(
      path.join(scratch.control, 'control.json'),
      JSON.stringify({ reviews: [95], outcomes: { refine: { clarify: [QUESTION] } } }),
    );
    // A disposable repository with one report, and a bare origin to push to.
    const tasks = path.join(scratch.repo, 'docs', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.writeFile(
      path.join(tasks, 'index.html'),
      `<a class="task" href="${REPORT}"><span class="tid">${TASK_ID}</span><span class="badge tstatus">Open</span></a>`,
    );
    await fs.writeFile(
      path.join(tasks, REPORT),
      '<html><body><div class="eyebrow">Issue · Task</div><h1>Live check report</h1>' +
        `<div class="meta-row"><span><b>ID</b> — #${TASK_ID}</span><span><b>Status</b> <span class="badge">Open</span></span></div>` +
        '<h2>Summary</h2><p>Prove the daemon end to end.</p></body></html>',
    );
    // Built from nothing, as the daemon's is: an inherited GIT_DIR, GIT_INDEX_FILE or GIT_WORK_TREE
    // (a check run from a Git hook) would point these commands at the caller's repository.
    gitEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: scratch.home,
      LANG: 'C',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    scratchGit(scratch.root, ['init', '-q', '--bare', '-b', 'main', scratch.origin]);
    scratchGit(scratch.repo, ['init', '-q', '-b', 'main']);
    scratchGit(scratch.repo, ['config', 'user.name', 'Baymax live check']);
    scratchGit(scratch.repo, ['config', 'user.email', 'live-check@example.invalid']);
    scratchGit(scratch.repo, ['config', 'commit.gpgsign', 'false']);
    scratchGit(scratch.repo, ['add', '.']);
    scratchGit(scratch.repo, ['commit', '-q', '-m', 'initial']);
    scratchGit(scratch.repo, ['remote', 'add', 'origin', scratch.origin]);
    scratchGit(scratch.repo, ['push', '-q', '-u', 'origin', 'main']);

    const port = await freeLoopbackPort();
    // Only what the daemon needs: never the caller's database, home, agents or PATH.
    const env: NodeJS.ProcessEnv = {
      PATH: `${scratch.bin}:/usr/bin:/bin`,
      HOME: scratch.home,
      TMPDIR: os.tmpdir(),
      LANG: 'C',
      BAYMAX_HOME: scratch.baymaxHome,
      BAYMAX_AGENTS_HOME: scratch.agentsHome,
      BAYMAX_HOST: '127.0.0.1',
      BAYMAX_PORT: String(port),
      BAYMAX_DISABLE_AUTOMATIC_MODEL_REFRESH: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      BAYMAX_E2E_CONTROL: path.join(scratch.control, 'control.json'),
    };
    const log = createWriteStream(path.join(evidenceDir, 'daemon.log'), { flags: 'a' });
    // A full disk loses log lines, never the check.
    log.on('error', () => undefined);
    daemonLog = log;
    process.on('exit', onExit);
    const child = spawn(process.execPath, [startScript], {
      cwd: scratch.root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    daemon = child;
    // The log closes once the daemon's output has ended, not merely its process.
    daemonClosed = new Promise((resolve) => child.once('close', () => resolve()));
    let output = '';
    const listening = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new StepFailure(`the daemon did not listen within ${timeoutMs} ms`)),
        timeoutMs,
      );
      const read = (chunk: Buffer) => {
        log.write(chunk);
        output += chunk.toString();
        const match = /listening at (http:\/\/[^\s]+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      };
      child.stdout!.on('data', read);
      child.stderr!.on('data', (chunk: Buffer) => log.write(chunk));
      // A spawn that fails (EAGAIN, EMFILE) is a failed launch, never an uncaught error.
      child.on('error', (error) => {
        log.write(`[live check] the daemon process failed: ${error.message}\n`);
        clearTimeout(timer);
        reject(new StepFailure(`the daemon could not start: ${error.message}`));
      });
      options.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new StepFailure('stopped: the check was aborted while the daemon started'));
        },
        { once: true },
      );
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(
          new StepFailure(`the daemon exited before it listened (${signal ?? `code ${code}`})`),
        );
      });
    });
    baseUrl = await listening;
    return `daemon listening at ${baseUrl}, data in a scratch folder`;
  });

  // 2. Doctor
  const doctored =
    launched &&
    (await step('doctor', async () => {
      const health = await api('GET', '/api/health');
      if (health.status !== 200) fail(`/api/health answered ${health.status}`);
      const db = new Database(path.join(scratch!.baymaxHome, 'baymax.db'), {
        readonly: true,
        fileMustExist: true,
      });
      let applied: number;
      try {
        applied = (db.prepare('SELECT COUNT(*) AS n FROM _migrations').get() as { n: number }).n;
      } finally {
        db.close();
      }
      if (applied !== DEFAULT_MIGRATIONS.length) {
        fail(`${applied} of ${DEFAULT_MIGRATIONS.length} migrations applied`);
      }
      const skills = (await api('GET', '/api/skills')).json?.data as
        Array<{ key: string }> | undefined;
      const missing = [
        'refine-report',
        'implement-report',
        'review-report',
        'address-report-review',
      ].filter((key) => !skills?.some((skill) => skill.key === key));
      if (missing.length > 0) fail(`built-in skills not seeded: ${missing.join(', ')}`);
      const pipelines = (await api('GET', '/api/pipelines')).json?.data as unknown[] | undefined;
      if (!pipelines || pipelines.length === 0) fail('no pipeline seeded');
      return `healthy; ${applied} migrations, ${skills!.length} skills, ${pipelines.length} pipeline(s)`;
    }));

  // 3. Drive
  const driven =
    doctored &&
    (await step('drive', async () => {
      const skills = (await api('GET', '/api/skills')).json!.data as Array<{ key: string }>;
      const aligned = await api('POST', '/api/skill-alignment/apply', {
        agents: ['claude', 'codex'],
        keys: skills.map((skill) => skill.key),
      });
      if (aligned.status !== 200)
        fail(`align into the scratch agents home answered ${aligned.status}`);
      // Every stage gets a mode it can write in, as the owner sets before a first run.
      const pipelines = (await api('GET', '/api/pipelines')).json!.data as Array<
        Record<string, unknown> & { id: string }
      >;
      for (const pipeline of pipelines) {
        const update: Record<string, { sandbox: string }> = {};
        for (const phase of SKILL_PHASES) {
          const stage = pipeline[phase] as { harness: string; sandbox?: string | null };
          const key = sandboxHarness(stage.harness);
          if (key && !stageCanWrite(stage.harness, stage.sandbox)) {
            update[phase] = { sandbox: SUGGESTED_WRITING_MODES[key][0]! };
          }
        }
        if (Object.keys(update).length === 0) continue;
        const updated = await api('PUT', `/api/pipelines/${pipeline.id}`, update);
        if (updated.status !== 200) fail(`pipeline ${pipeline.id} answered ${updated.status}`);
      }
      const registered = await api('POST', '/api/projects', { path: scratch!.repo });
      if (registered.status !== 201) fail(`registering the project answered ${registered.status}`);
      const projectId = (registered.json!.data as { id: string }).id;
      const staged = await api('POST', '/api/queue/stage', {
        projectId,
        tasks: [{ id: TASK_ID, href: REPORT, milestoneId: 'live', milestoneTitle: 'Live check' }],
      });
      if (staged.status !== 201) fail(`staging the report answered ${staged.status}`);
      const started = await api('POST', `/api/projects/${projectId}/run/start`);
      if (started.status !== 202) fail(`starting the run answered ${started.status}`);

      const run = async () =>
        (await api('GET', `/api/projects/${projectId}/run`)).json?.data as {
          state: string;
          haltReason: string | null;
          message: string | null;
        };
      let status = await run();
      await waitFor('the clarification halt', async () => {
        status = await run();
        return !['running', 'idle'].includes(status.state);
      });
      if (status.state !== 'halted' || status.haltReason !== 'NEEDS_CLARIFICATION') {
        fail(
          `expected the clarification halt, got ${status.state} ${status.haltReason ?? ''}: ${status.message ?? ''}`,
        );
      }
      const answered = await api('POST', `/api/projects/${projectId}/run/resolve`, {
        action: 'clarify',
        taskId: TASK_ID,
        answers: [ANSWER],
      });
      if (answered.status !== 200) fail(`answering the halt answered ${answered.status}`);
      await waitFor(
        'the run to finish',
        async () => !['running', 'idle'].includes((await run()).state),
      );
      const finished = await run();
      if (finished.state !== 'completed') {
        fail(
          `the run ended ${finished.state} ${finished.haltReason ?? ''}: ${finished.message ?? ''}`,
        );
      }
      // Done as published: the report on origin, not the working copy.
      const report = scratchGit(scratch!.origin, ['show', `main:docs/tasks/${REPORT}`]);
      const badge = /<b>Status<\/b>\s*<span class="badge[^"]*">([^<]*)</.exec(report)?.[1];
      if (badge !== 'Done') fail(`the report on origin is ${badge ?? 'without a badge'}, not Done`);
      const published = scratchGit(scratch!.origin, ['log', '--format=%s', 'main'])
        .trim()
        .split('\n');
      if (published.length < 3)
        fail(`origin holds ${published.length} commit(s), not the task and Done commits`);
      return `${TASK_ID} went Open → Done through one answered clarification; ${published.length - 1} commits on origin`;
    }));

  // 4. Evidence: kept after a failure too, from whatever exists.
  await step('evidence', async () => {
    await fs.writeFile(
      path.join(evidenceDir, 'requests.jsonl'),
      requests.map((line) => `${line}\n`).join(''),
    );
    // A launch that failed before the scratch folder was made leaves only the requests to keep.
    if (!scratch) return 'kept requests.jsonl (the scratch folder was never made)';
    const kept: string[] = ['daemon.log', 'requests.jsonl'];
    const report = path.join(scratch.repo, 'docs', 'tasks', REPORT);
    if (existsSync(report)) {
      await fs.copyFile(report, path.join(evidenceDir, REPORT));
      kept.push(REPORT);
    }
    if (existsSync(scratch.origin)) {
      try {
        await fs.writeFile(
          path.join(evidenceDir, 'git-log.txt'),
          scratchGit(scratch.origin, ['log', '--stat', 'main']),
        );
        kept.push('git-log.txt');
      } catch {
        // An origin with no commits has no log.
      }
    }
    const transcripts = path.join(scratch.baymaxHome, 'transcripts');
    if (existsSync(transcripts)) {
      await fs.cp(transcripts, path.join(evidenceDir, 'transcripts'), { recursive: true });
      kept.push('transcripts/');
    }
    if (driven) {
      for (const needed of [REPORT, 'git-log.txt', 'transcripts/']) {
        if (!kept.includes(needed)) fail(`the evidence lacks ${needed}`);
      }
    }
    return `kept ${kept.join(', ')}`;
  });

  // 5. Cleanup: always.
  await step('cleanup', async () => {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise<void>((resolve) => daemon!.once('exit', () => resolve()));
      daemon.kill('SIGTERM');
      // Five seconds to stop, then SIGKILL; the timer is cleared so it never holds the process.
      let timer: NodeJS.Timeout | undefined;
      const graceful = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), 5_000))),
      ]);
      clearTimeout(timer);
      if (!graceful) {
        killGroup('SIGKILL');
        await exited;
      }
    }
    // Whatever the daemon left in its group (a probe still waiting) goes with it.
    killGroup('SIGKILL');
    try {
      await daemonClosed;
      if (daemonLog) await new Promise<void>((resolve) => daemonLog!.end(() => resolve()));
      if (scratch) await fs.rm(scratch.root, { recursive: true, force: true });
      if (scratch && existsSync(scratch.root))
        fail(`the scratch folder ${scratch.root} is still there`);
    } finally {
      // Removed after a failed cleanup too: the hook belongs to this check alone.
      process.off('exit', onExit);
    }
    if (!scratch && !daemon) return 'nothing was started, so nothing to stop or remove';
    return 'daemon stopped and scratch folders removed';
  });

  result.state = result.failedStep ? 'failed' : 'passed';
  result.endedAt = new Date().toISOString();
  await fs.writeFile(path.join(evidenceDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
