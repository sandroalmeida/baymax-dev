import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DatabaseManager, MigrationRunner } from '../src/db/index.js';
import { buildApp } from '../src/server/app.js';
import {
  LIVE_CHECK_STEPS,
  defaultPackageRoot,
  runLiveCheck,
  type LiveCheckResult,
} from '../src/verification/liveCheck.js';

/** The scratch folders a check makes, so a test can see that it removed them. */
const scratchFolders = async () =>
  (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('baymax-live-check-'));

/** A stand-in agent that never answers, so a check is still driving when it is stopped. */
const hangingCli = async (dir: string) => {
  const file = path.join(dir, 'hanging-cli.mjs');
  // It gives up by itself after a minute, so a leak would not outlive the suite for long.
  await fs.writeFile(
    file,
    'setInterval(() => {}, 1000);\nsetTimeout(() => process.exit(1), 60_000);\n',
  );
  return file;
};

/** The processes still running a given script. */
const running = (script: string) =>
  execFileSync('ps', ['-ax', '-o', 'command'], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(script) && !line.includes('ps -ax'));

describe('Baymax live check (#M9.3·1)', () => {
  let evidenceRoot: string;

  beforeEach(async () => {
    evidenceRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-evidence-')));
  });

  afterEach(async () => {
    await fs.rm(evidenceRoot, { recursive: true, force: true });
  });

  it('takes a report from Open to Done on the built daemon, keeps the evidence and cleans up', async () => {
    // The built daemon is what is checked: CI builds before it tests.
    expect(existsSync(path.join(defaultPackageRoot(), 'dist', 'src', 'start.js'))).toBe(true);
    const before = await scratchFolders();
    // A daemon already on port 4000 keeps running: the check takes a port of its own.
    const owner = net.createServer();
    const ownerListens = await new Promise<boolean>((resolve) => {
      owner.once('error', () => resolve(false));
      owner.listen(4000, '127.0.0.1', () => resolve(true));
    });
    let result: LiveCheckResult;
    try {
      result = await runLiveCheck({ evidenceRoot });
      if (ownerListens) expect(owner.listening).toBe(true);
    } finally {
      if (ownerListens) await new Promise<void>((resolve) => owner.close(() => resolve()));
    }

    expect(result.state, JSON.stringify(result.steps, null, 2)).toBe('passed');
    expect(result.failedStep).toBeUndefined();
    expect(result.steps.map((step) => step.name)).toEqual([...LIVE_CHECK_STEPS]);
    expect(result.steps.every((step) => step.ok)).toBe(true);
    expect(result.steps.find((step) => step.name === 'drive')!.message).toContain(
      'went Open → Done through one answered clarification',
    );

    // The evidence: the result, the requests, the daemon's output, the report, origin and transcripts.
    expect(result.evidenceDir).toBe(path.join(evidenceRoot, result.id));
    const kept = await fs.readdir(result.evidenceDir);
    for (const file of [
      'result.json',
      'requests.jsonl',
      'daemon.log',
      'task-live-check.html',
      'git-log.txt',
      'transcripts',
    ]) {
      expect(kept).toContain(file);
    }
    const report = await fs.readFile(path.join(result.evidenceDir, 'task-live-check.html'), 'utf8');
    expect(report).toMatch(/<b>Status<\/b>\s*<span class="badge[^"]*">Done</);
    const requests = (await fs.readFile(path.join(result.evidenceDir, 'requests.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; url: string; status: number });
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        url: expect.stringMatching(/\/run\/resolve$/),
        status: 200,
      }),
    );
    const daemonLog = await fs.readFile(path.join(result.evidenceDir, 'daemon.log'), 'utf8');
    expect(daemonLog).toMatch(/listening at http:\/\/127\.0\.0\.1:\d+/);
    expect(daemonLog).not.toContain('listening at http://127.0.0.1:4000');
    expect(
      JSON.parse(await fs.readFile(path.join(result.evidenceDir, 'result.json'), 'utf8')),
    ).toMatchObject({ id: result.id, state: 'passed' });
    // The scratch daemon, home, agents home and repositories are gone.
    expect(await scratchFolders()).toEqual(before);
  }, 120_000);

  it('never touches a repository named by inherited Git variables, as in a Git hook', async () => {
    // A repository of the caller's, named the way Git names it to a hook it runs.
    const caller = path.join(evidenceRoot, 'caller');
    await fs.mkdir(caller);
    const callerGit = (...args: string[]) =>
      execFileSync('git', args, { cwd: caller, encoding: 'utf8' }).trim();
    callerGit('init', '-q', '-b', 'main');
    await fs.writeFile(path.join(caller, 'file.txt'), 'mine\n');
    callerGit('add', '.');
    callerGit(
      '-c',
      'user.name=Owner',
      '-c',
      'user.email=o@example.invalid',
      'commit',
      '-q',
      '-m',
      'mine',
    );
    const head = callerGit('rev-parse', 'HEAD');
    const config = await fs.readFile(path.join(caller, '.git', 'config'), 'utf8');
    vi.stubEnv('GIT_DIR', path.join(caller, '.git'));
    vi.stubEnv('GIT_INDEX_FILE', path.join(caller, '.git', 'index'));
    vi.stubEnv('GIT_WORK_TREE', caller);
    let result: LiveCheckResult;
    try {
      result = await runLiveCheck({ evidenceRoot });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(result.state, JSON.stringify(result.steps, null, 2)).toBe('passed');
    // The caller's repository: same commit, same config, same tree, nothing staged.
    expect(callerGit('rev-parse', 'HEAD')).toBe(head);
    expect(await fs.readFile(path.join(caller, '.git', 'config'), 'utf8')).toBe(config);
    expect(callerGit('status', '--porcelain')).toBe('');
    expect(callerGit('log', '--format=%s')).toBe('mine');
  }, 120_000);

  it('names the step that failed, keeps the evidence and still cleans up', async () => {
    const before = await scratchFolders();
    // A stand-in agent that fails every call: the daemon starts, the drive cannot finish.
    const broken = path.join(evidenceRoot, 'broken-cli.mjs');
    await fs.writeFile(broken, 'process.exit(3);\n');
    const result = await runLiveCheck({ evidenceRoot, standInCli: broken, timeoutMs: 20_000 });

    expect(result.state).toBe('failed');
    expect(result.failedStep).toBe('drive');
    expect(result.steps.map((step) => [step.name, step.ok])).toEqual([
      ['launch', true],
      ['doctor', true],
      ['drive', false],
      ['evidence', true],
      ['cleanup', true],
    ]);
    const kept = await fs.readdir(result.evidenceDir);
    for (const file of ['result.json', 'requests.jsonl', 'daemon.log'])
      expect(kept).toContain(file);
    expect(
      JSON.parse(await fs.readFile(path.join(result.evidenceDir, 'result.json'), 'utf8')),
    ).toMatchObject({ state: 'failed', failedStep: 'drive' });
    expect(await scratchFolders()).toEqual(before);
  }, 120_000);

  it.each([
    ['a hangup (a closed terminal)', ['SIGHUP']],
    ['one Ctrl-C that npm forwards a second time', ['SIGINT', 'SIGINT']],
  ] as const)(
    'stops the command on %s mid-drive, keeping the evidence and leaving nothing running',
    async (_case, signals) => {
      const before = await scratchFolders();
      const home = await fs.mkdtemp(path.join(evidenceRoot, 'home-'));
      // In a process group of its own, as a terminal's foreground job is.
      const command = spawn(
        process.execPath,
        [path.join(defaultPackageRoot(), 'dist', 'src', 'liveCheck.js')],
        {
          env: { ...process.env, BAYMAX_HOME: home },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        },
      );
      let output = '';
      let signalled = false;
      command.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        // Once drive has begun, the whole group gets the signal(s).
        if (!signalled && output.includes('ok   doctor')) {
          signalled = true;
          for (const signal of signals) process.kill(-command.pid!, signal);
        }
      });
      const code = await new Promise<number | null>((resolve) => command.once('exit', resolve));
      expect(signalled, output).toBe(true);
      expect(code, output).toBe(1);
      expect(output).toContain('FAIL drive');
      expect(output).toContain('ok   cleanup');
      const port = /listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(output)![1];
      // The scratch daemon is gone: nothing answers on its port.
      await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
      expect(await scratchFolders()).toEqual(before);
      const evidence = /Evidence: (.+)/.exec(output)![1]!.trim();
      expect(
        JSON.parse(await fs.readFile(path.join(evidence, 'result.json'), 'utf8')),
      ).toMatchObject({ state: 'failed', failedStep: 'drive' });
    },
    120_000,
  );

  it('stops when aborted mid-drive, and still keeps the evidence and cleans up', async () => {
    const before = await scratchFolders();
    const abort = new AbortController();
    const result = await runLiveCheck({
      evidenceRoot,
      standInCli: await hangingCli(evidenceRoot),
      signal: abort.signal,
      // Stopped while drive waits on the stand-in that never answers.
      onStep: (step) => {
        if (step.name === 'doctor') setTimeout(() => abort.abort(), 300);
      },
    });
    expect(result).toMatchObject({ state: 'failed', failedStep: 'drive' });
    expect(result.steps.map((step) => [step.name, step.ok])).toEqual([
      ['launch', true],
      ['doctor', true],
      ['drive', false],
      ['evidence', true],
      ['cleanup', true],
    ]);
    expect(result.steps[2]!.message.toLowerCase()).toContain('abort');
    // The request the stop cut off is in the evidence, with no answer.
    const requests = (await fs.readFile(path.join(result.evidenceDir, 'requests.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { url: string; error?: string; status?: number });
    expect(requests.some((entry) => entry.error && entry.status === undefined)).toBe(true);
    // Nothing the scratch daemon started is left running: it was killed with its process group.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(running(path.join(evidenceRoot, 'hanging-cli.mjs'))).toEqual([]);
    // Cleanup is bounded by its five-second grace before SIGKILL, never a longer wait.
    expect(result.steps[4]!.durationMs).toBeLessThan(8_000);
    expect(await scratchFolders()).toEqual(before);
  }, 120_000);

  it('exits the command as soon as the check has ended', async () => {
    const home = await fs.mkdtemp(path.join(evidenceRoot, 'home-'));
    const command = spawn(
      process.execPath,
      [path.join(defaultPackageRoot(), 'dist', 'src', 'liveCheck.js')],
      { env: { ...process.env, BAYMAX_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let printedAt = 0;
    let output = '';
    command.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (!printedAt && output.includes('Evidence: ')) printedAt = Date.now();
    });
    const code = await new Promise<number | null>((resolve) => command.once('exit', resolve));
    const exitedAt = Date.now();
    expect(code, output).toBe(0);
    expect(output).toContain('Live check passed.');
    // No timer holds the process after its last line.
    expect(exitedAt - printedAt).toBeLessThan(3_000);
  }, 120_000);

  it('fails at launch without a built daemon, and runs only evidence and cleanup after it', async () => {
    const result = await runLiveCheck({
      evidenceRoot,
      startScript: path.join(evidenceRoot, 'missing', 'start.js'),
    });
    expect(result).toMatchObject({ state: 'failed', failedStep: 'launch' });
    expect(result.steps.map((step) => step.name)).toEqual(['launch', 'evidence', 'cleanup']);
    expect(result.steps[0]!.message).toContain('run npm run build first');
    // Evidence keeps what there is, and cleanup has nothing to do: both pass.
    expect(result.steps.slice(1).map((step) => step.ok)).toEqual([true, true]);
    expect(result.steps[1]!.message).toBe(
      'kept requests.jsonl (the scratch folder was never made)',
    );
  });

  it('stops a running check when the daemon closes, within the time a stop allows', async () => {
    const dbManager = new DatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(dbManager.getDatabase()).runPendingMigrations();
    const before = await scratchFolders();
    const app = buildApp({
      db: dbManager,
      liveCheck: { evidenceRoot, standInCli: await hangingCli(evidenceRoot) },
    });
    await app.ready();
    try {
      const started = await app.inject({ method: 'POST', url: '/api/live-check' });
      const { id } = started.json().data as LiveCheckResult;
      // Closed once the check is driving.
      for (let attempt = 0; attempt < 600; attempt++) {
        const current = (await app.inject({ method: 'GET', url: `/api/live-check/${id}` })).json()
          .data as LiveCheckResult;
        if (current.steps.some((step) => step.name === 'doctor')) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const closing = Date.now();
      await app.close();
      expect(Date.now() - closing).toBeLessThan(10_000);
      expect(await scratchFolders()).toEqual(before);
      const result = JSON.parse(
        await fs.readFile(path.join(evidenceRoot, id, 'result.json'), 'utf8'),
      ) as LiveCheckResult;
      expect(result).toMatchObject({ state: 'failed', failedStep: 'drive' });
    } finally {
      dbManager.close();
    }
  }, 120_000);

  describe('the application action', () => {
    let dbManager: DatabaseManager;
    let app: FastifyInstance;

    beforeEach(async () => {
      // One level down, so the folder above the evidence root is the test's own.
      evidenceRoot = path.join(evidenceRoot, 'nested');
      await fs.mkdir(evidenceRoot);
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      new MigrationRunner(dbManager.getDatabase()).runPendingMigrations();
      app = buildApp({
        db: dbManager,
        // A missing build, so the check ends at once: the action, not the scenario, is tested here.
        liveCheck: { evidenceRoot, startScript: path.join(evidenceRoot, 'missing', 'start.js') },
      });
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
      dbManager.close();
      evidenceRoot = path.dirname(evidenceRoot);
    });

    it('starts one check at a time and answers its result and the recent ones', async () => {
      const started = await app.inject({ method: 'POST', url: '/api/live-check' });
      expect(started.statusCode).toBe(202);
      const { id, state, evidenceDir } = started.json().data as LiveCheckResult;
      expect(state).toBe('running');
      expect(evidenceDir).toBe(path.join(evidenceRoot, id));
      const second = await app.inject({ method: 'POST', url: '/api/live-check' });
      expect(second.statusCode).toBe(409);
      expect(second.json().error.message).toContain(id);

      let result: LiveCheckResult | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        const answer = await app.inject({ method: 'GET', url: `/api/live-check/${id}` });
        expect(answer.statusCode).toBe(200);
        result = answer.json().data as LiveCheckResult;
        if (result.state !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(result).toMatchObject({ id, state: 'failed', failedStep: 'launch', evidenceDir });

      const listed = await app.inject({ method: 'GET', url: '/api/live-check' });
      expect((listed.json().data as LiveCheckResult[]).map((entry) => entry.id)).toContain(id);
      // A new check may start once the last one ended.
      const again = await app.inject({ method: 'POST', url: '/api/live-check' });
      expect(again.statusCode).toBe(202);
    });

    it('answers a check that failed outside its steps as failed, with the error', async () => {
      const blocked = path.join(evidenceRoot, 'not-a-folder');
      await fs.writeFile(blocked, 'a file where the evidence root should be');
      const local = buildApp({ db: dbManager, liveCheck: { evidenceRoot: blocked } });
      await local.ready();
      try {
        const started = await local.inject({ method: 'POST', url: '/api/live-check' });
        expect(started.statusCode).toBe(202);
        const { id } = started.json().data as LiveCheckResult;
        let result: LiveCheckResult | undefined;
        for (let attempt = 0; attempt < 100; attempt++) {
          const answer = await local.inject({ method: 'GET', url: `/api/live-check/${id}` });
          expect(answer.statusCode).toBe(200);
          result = answer.json().data as LiveCheckResult;
          if (result.state !== 'running') break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(result).toMatchObject({ id, state: 'failed' });
        expect(result!.error).toBeTruthy();
      } finally {
        await local.close();
      }
    });

    it('answers 404 for an unknown check, and for an ID that is not one folder name', async () => {
      // A valid result where an escaping or hidden ID would find one: only the guard refuses it.
      const fake = JSON.stringify({ id: 'x', state: 'passed', steps: [] });
      await fs.writeFile(path.join(path.dirname(evidenceRoot), 'result.json'), fake);
      await fs.mkdir(path.join(evidenceRoot, '.hidden'), { recursive: true });
      await fs.writeFile(path.join(evidenceRoot, '.hidden', 'result.json'), fake);
      for (const id of ['nope', '%2E%2E', '.hidden']) {
        const answer = await app.inject({ method: 'GET', url: `/api/live-check/${id}` });
        expect(answer.statusCode, id).toBe(404);
      }
    });
  });
});
