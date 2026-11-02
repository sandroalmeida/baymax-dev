import { recordedHarnessFixture } from './helpers/recordedHarnessFixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import type { ExecutionRecord } from '../src/db/executions.js';
import { DrainCoordinator } from '../src/orchestrator/drainCoordinator.js';
import { HaltSupervisor } from '../src/orchestrator/haltSupervisor.js';
import {
  TranscriptWriter,
  openTranscriptCount,
  type TranscriptLine,
} from '../src/orchestrator/transcript.js';
import { createDaemonServer } from '../src/server/index.js';
import type { TerminalFrame } from '../src/server/types.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import type { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import type { HarnessAdapter } from '../src/supervisor/types.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'harness-events');
const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-28 — confidence 95 — promoted to QA</b></div>';

function report(id: string, status: string): string {
  return `<html><body><div class="eyebrow">Issue · Task</div><h1>Task ${id}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div><!--verdict--></body></html>`;
}

/**
 * A stand-in for both CLIs that replays the recorded event stream of the CLI it stands for, one
 * line at a time, writes a line to stderr, and plays the phase's disk effect. `block` in
 * `control.json` makes one phase print all but its last event, touch `blocked`, and wait for
 * `release`.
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
const recording = args.includes('--json') ? control.codex : control.claude;
const lines = fs.readFileSync(recording, 'utf8').trimEnd().split('\\n');
const last = lines.pop();
const next = { refine: 'Ready', implement: 'In Review', review: 'QA', rework: 'In Review' }[phase];
let report = fs.readFileSync(reportPath, 'utf8');
report = report.replace(/(<b>Status<\\/b> <span class="badge">)[^<]*/, '$1' + next);
if (next === 'QA') report = report.replace('<!--verdict-->', ${JSON.stringify(PASSING_REVIEW)});
fs.writeFileSync(reportPath, report);
process.stderr.write('note on stderr from ' + phase + '\\n');
for (const line of lines) process.stdout.write(line + '\\n');
const finish = () => process.stdout.write(last + '\\n');
if (control.block === phase) {
  fs.writeFileSync(path.join(__dirname, 'blocked'), '');
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(__dirname, 'release'))) return;
    clearInterval(timer);
    finish();
  }, 20);
  // A test that fails before releasing must not leave this process running for good.
  setTimeout(() => process.exit(1), 8000).unref();
} else {
  finish();
}
`;

interface TranscriptResponse {
  executionId: string;
  running: boolean;
  lines: TranscriptLine[];
  lastSeq: number;
  hasMore: boolean;
  size: number;
}

describe('Transcripts written by a queue run (M8.1·3)', () => {
  let directory: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  let coordinator: DrainCoordinator | undefined;

  afterEach(async () => {
    await coordinator?.waitForCompletion();
    await daemon?.stop();
    daemon = undefined;
    coordinator = undefined;
    vi.restoreAllMocks();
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

  interface SetupOptions {
    block?: string;
    /** Where transcripts go; the default is beside the database file. */
    transcriptsDir?: (paths: { root: string; directory: string }) => string;
    /** A harness with no event mode: raw chunks on stdout and stderr. */
    rawHarness?: boolean;
    /**
     * Runs when the coordinator builds a phase's adapter, before the phase runner starts. It is
     * called from a synchronous factory and cannot be awaited, so it must finish before it returns.
     */
    beforeRunner?: (phase: string, taskFile: string) => void;
  }

  async function setup(options: SetupOptions = {}) {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-transcripts-')));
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
    const transcriptsDir = options.transcriptsDir?.({ root, directory });
    const finalize = async (taskFile: string) => {
      await fs.writeFile(taskFile, report('A1', 'Done'));
      git(root, ['add', '.']);
      git(root, ['commit', '-q', '-m', 'finalize A1']);
    };
    const adapterFactory = (
      phase: string,
      stage: { harness: string; model: string },
      supervisor: ProcessSupervisor,
    ): HarnessAdapter => {
      options.beforeRunner?.(phase, path.join(tasks, 'A1.html'));
      if (options.rawHarness) {
        // No event mode: whatever it prints is raw output, in the order it arrives.
        return {
          kind: 'opencode',
          name: 'raw harness',
          async execute(prompt, cwd, executeOptions) {
            const taskFile = prompt.split('\n')[0]!.slice(prompt.indexOf(' ') + 1);
            executeOptions?.onInvocation?.({
              command: 'opencode',
              args: ['run', prompt],
              cwd,
              env: {},
            });
            executeOptions?.onStdoutChunk?.(`starting ${phase}\n`);
            executeOptions?.onStderrChunk?.('a warning\n');
            executeOptions?.onStdoutChunk?.('{"type":"looks.like.an.event"}\n');
            const next = phase === 'refine' ? 'Ready' : phase === 'review' ? 'QA' : 'In Review';
            const html = report('A1', next);
            await fs.writeFile(
              taskFile,
              next === 'QA' ? html.replace('<!--verdict-->', PASSING_REVIEW) : html,
            );
            executeOptions?.onStdoutChunk?.('done\n');
            return { exitCode: 0, stdout: 'done\n', stderr: 'a warning\n', durationMs: 1 };
          },
        };
      }
      const adapterOptions = { binaryPath: binary, model: stage.model, supervisor };
      return recordedHarnessFixture(
        stage.harness === 'claude'
          ? new ClaudeCodeAdapter({ ...adapterOptions, connectionRegistry: null })
          : new CodexAdapter(adapterOptions),
      );
    };

    const frames: TerminalFrame[] = [];
    const boot = async () => {
      const db = createDatabaseManager({ dbPath });
      const multiplexer = new TerminalMultiplexer();
      const broadcast = multiplexer.broadcast.bind(multiplexer);
      multiplexer.broadcast = ((frame: TerminalFrame) => {
        frames.push(frame);
        return broadcast(frame);
      }) as typeof multiplexer.broadcast;
      const haltSupervisor = new HaltSupervisor({ multiplexer });
      coordinator = new DrainCoordinator({
        db,
        multiplexer,
        haltSupervisor,
        adapterFactory,
        finalize,
        ...(transcriptsDir ? { transcriptsDir } : {}),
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
    };
    await boot();
    const registered = await daemon!.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { path: root },
    });
    const projectId = registered.json().data.id as string;
    const staged = await daemon!.app.inject({
      method: 'POST',
      url: '/api/queue/stage',
      payload: {
        projectId,
        tasks: [{ id: 'A1', href: 'A1.html', milestoneId: 'm1', milestoneTitle: 'M1' }],
      },
    });
    expect(staged.statusCode).toBe(201);
    const start = async () => {
      const started = await daemon!.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(started.statusCode).toBe(202);
    };
    const records = async (): Promise<ExecutionRecord[]> =>
      (
        await daemon!.app.inject({ method: 'GET', url: `/api/executions?projectId=${projectId}` })
      ).json().data as ExecutionRecord[];
    const transcript = async (id: string, query = ''): Promise<TranscriptResponse> => {
      const response = await daemon!.app.inject({
        method: 'GET',
        url: `/api/executions/${id}/transcript${query}`,
      });
      expect(response.statusCode).toBe(200);
      return response.json().data as TranscriptResponse;
    };
    /** Every line of a transcript, read in pages of `limit`. */
    const readAll = async (id: string, limit: number) => {
      const lines: TranscriptLine[] = [];
      let after = 0;
      // Bounded: paging that stopped advancing must fail the test, not hang it.
      for (let pages = 0; pages < 200; pages++) {
        const page = await transcript(id, `?after=${after}&limit=${limit}`);
        lines.push(...page.lines);
        if (!page.hasMore) return lines;
        after = page.lastSeq;
      }
      throw new Error(`transcript ${id} did not end within 200 pages`);
    };
    const restart = async () => {
      await daemon!.stop();
      await boot();
    };
    return {
      bin,
      root,
      frames,
      start,
      records,
      transcript,
      readAll,
      restart,
      dir: transcriptsDir ?? path.join(directory, 'transcripts'),
    };
  }

  const waitFor = async (condition: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /** The frames that are transcript lines of one execution, as a client would keep them. */
  const lineFrames = (frames: TerminalFrame[], executionId: string) =>
    frames.filter((frame) => frame.executionId === executionId && frame.seq !== undefined);

  /** What a frame says, in the shape of the transcript line with its number. */
  const asLine = (frame: TerminalFrame): TranscriptLine =>
    frame.type === 'task:event'
      ? {
          seq: frame.seq!,
          ts: frame.timestamp,
          stream: 'event',
          event: (frame.data as { event: TranscriptLine['event'] }).event,
        }
      : {
          seq: frame.seq!,
          ts: frame.timestamp,
          stream: frame.type === 'task:stdout' ? 'stdout' : 'stderr',
          chunk: frame.chunk,
        };

  it('reads a finished phase’s full output back after a daemon restart', async () => {
    const { frames, start, records, readAll, restart, dir } = await setup();

    await start();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');
    const before = await records();
    expect(before.map((record) => record.phase)).toEqual(['review', 'implement', 'refine']);
    // One file per execution, beside the database file, named by the execution ID alone.
    expect(readdirSync(dir).sort()).toEqual(before.map((record) => `${record.id}.jsonl`).sort());

    await restart();

    for (const record of before) {
      const lines = await readAll(record.id, 4);
      // Everything the socket delivered for this execution is there, in order, line for line.
      expect(lines).toEqual(lineFrames(frames, record.id).map(asLine));
      expect(lines.map((line) => line.seq)).toEqual(lines.map((_line, index) => index + 1));
      expect(lines.length).toBeGreaterThan(5);
    }
    const refine = before.find((record) => record.phase === 'refine')!;
    const page = await (async () =>
      (
        await daemon!.app.inject({ method: 'GET', url: `/api/executions/${refine.id}/transcript` })
      ).json().data as TranscriptResponse)();
    expect(page).toMatchObject({ executionId: refine.id, running: false, hasMore: false });
    expect(page.size).toBe(readFileSync(path.join(dir, `${refine.id}.jsonl`)).length);
  }, 30_000);

  it('joins a phase mid-run: the saved part from the API, the rest from the socket', async () => {
    const { bin, frames, start, records, transcript, readAll } = await setup({ block: 'refine' });

    await start();
    await waitFor(() => existsSync(path.join(bin, 'blocked')));
    await waitFor(() =>
      frames.some((frame) => frame.type === 'task:stdout' && frame.chunk === 'DONE\n'),
    );
    const [running] = await records();
    expect(running).toMatchObject({ phase: 'refine', state: 'running' });

    // The client connects now: it loads what is saved, and notes where it ends.
    const saved = await transcript(running!.id);
    expect(saved.running).toBe(true);
    expect(saved.hasMore).toBe(false);
    expect(saved.lines.length).toBeGreaterThan(5);
    const joinedAt = saved.lastSeq;
    // Everything a socket has delivered so far was already readable.
    expect(saved.lines).toEqual(lineFrames(frames, running!.id).map(asLine));

    await fs.writeFile(path.join(bin, 'release'), '');
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    // From the socket it keeps only what comes after that point.
    const later = lineFrames(frames, running!.id).filter((frame) => frame.seq! > joinedAt);
    expect(later.length).toBeGreaterThan(0);
    const joined = [...saved.lines, ...later.map(asLine)];
    // No sequence number is missing or repeated, and the result is the whole transcript.
    expect(joined.map((line) => line.seq)).toEqual(joined.map((_line, index) => index + 1));
    expect(joined).toEqual(await readAll(running!.id, 100));
    expect((await transcript(running!.id)).running).toBe(false);
  }, 30_000);

  it('leaves a readable transcript on disk while the phase is still running', async () => {
    const { bin, frames, start, records, dir } = await setup({ block: 'refine' });

    await start();
    await waitFor(() => existsSync(path.join(bin, 'blocked')));
    await waitFor(() =>
      frames.some((frame) => frame.type === 'task:stdout' && frame.chunk === 'DONE\n'),
    );
    const [running] = await records();

    // What a daemon killed at this moment would leave behind: the file as it is right now.
    const onDisk = readFileSync(path.join(dir, `${running!.id}.jsonl`), 'utf8');
    expect(onDisk.endsWith('\n')).toBe(true);
    const lines = onDisk
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as TranscriptLine);
    expect(lines).toEqual(lineFrames(frames, running!.id).map(asLine));
    expect(lines.some((line) => line.event?.kind === 'text' && line.event.text === 'DONE')).toBe(
      true,
    );

    await fs.writeFile(path.join(bin, 'release'), '');
    await coordinator!.waitForCompletion();
  }, 30_000);

  it('saves events and stderr for an event-mode run, and never its rendered text', async () => {
    const { frames, start, records, readAll } = await setup();

    await start();
    await coordinator!.waitForCompletion();

    // Refine runs on the Claude adapter, implement on the Codex adapter: both read events.
    const expected = {
      refine: '→ Bash: echo baymax-sample\nbaymax-sample\nDONE\n',
      implement:
        "I’ll run the command now.\n→ command_execution: /bin/zsh -lc 'echo baymax-sample'\nbaymax-sample\nDONE\n",
    };
    for (const [phase, text] of Object.entries(expected)) {
      const record = (await records()).find((candidate) => candidate.phase === phase)!;
      const lines = await readAll(record.id, 500);
      expect(new Set(lines.map((line) => line.stream))).toEqual(new Set(['event', 'stderr']));
      expect(lines.filter((line) => line.stream === 'stderr').map((line) => line.chunk)).toEqual([
        `note on stderr from ${phase}\n`,
      ]);
      expect(lines.filter((line) => line.stream === 'event').length).toBeGreaterThan(5);
      // The readable text went to the socket with the execution ID and no sequence number.
      const rendered = frames.filter(
        (frame) => frame.type === 'task:stdout' && frame.executionId === record.id,
      );
      expect(rendered.map((frame) => frame.chunk).join('')).toBe(text);
      expect(rendered.every((frame) => frame.seq === undefined)).toBe(true);
    }
    // Every output frame of the run names its execution.
    const output = frames.filter((frame) =>
      ['task:stdout', 'task:stderr', 'task:event'].includes(frame.type),
    );
    expect(output.every((frame) => typeof frame.executionId === 'string')).toBe(true);
    expect(output.every((frame) => frame.taskId === 'A1')).toBe(true);
  }, 30_000);

  it('saves raw stdout and stderr, in arrival order, for a harness with no event mode', async () => {
    const { frames, start, records, readAll } = await setup({ rawHarness: true });

    await start();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    const refine = (await records()).find((record) => record.phase === 'refine')!;
    const lines = await readAll(refine.id, 500);
    // A line that looks like an event is still raw output here: this harness has no event mode.
    expect(lines.map((line) => [line.seq, line.stream, line.chunk])).toEqual([
      [1, 'stdout', 'starting refine\n'],
      [2, 'stderr', 'a warning\n'],
      [3, 'stdout', '{"type":"looks.like.an.event"}\n'],
      [4, 'stdout', 'done\n'],
    ]);
    expect(lines).toEqual(lineFrames(frames, refine.id).map(asLine));
    expect(frames.some((frame) => frame.type === 'task:event')).toBe(false);
  }, 30_000);

  it('answers 404 for an unknown execution and reads no file for it', async () => {
    const { start, records, dir } = await setup();
    await start();
    await coordinator!.waitForCompletion();
    const [known] = await records();
    // A file a traversal could reach if the ID were used as a path.
    await fs.writeFile(path.join(dir, '..', 'secret.jsonl'), '{"seq":1,"stream":"stdout"}\n');
    await fs.writeFile(path.join(dir, 'stray.jsonl'), '{"seq":1,"stream":"stdout"}\n');

    for (const id of [
      'no-such-execution',
      '..%2Fsecret',
      '%2e%2e%2fsecret',
      '..%2F..%2Fbaymax.db',
      `${known!.id}%2F..%2F..%2Fsecret`,
      `${known!.id}.jsonl`,
      // A file that is in the transcripts directory but belongs to no execution.
      'stray',
    ]) {
      const response = await daemon!.app.inject({
        method: 'GET',
        url: `/api/executions/${id}/transcript`,
      });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('"seq"');
    }

    // The known one still reads.
    const ok = await daemon!.app.inject({
      method: 'GET',
      url: `/api/executions/${known!.id}/transcript?limit=1`,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.lines).toHaveLength(1);
  }, 30_000);

  it('refuses a limit or an after value it cannot use', async () => {
    const { start, records, transcript } = await setup();
    await start();
    await coordinator!.waitForCompletion();
    const [known] = await records();

    for (const query of ['limit=0', 'limit=2001', 'limit=abc', 'after=-1', 'after=1.5']) {
      const response = await daemon!.app.inject({
        method: 'GET',
        url: `/api/executions/${known!.id}/transcript?${query}`,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('BAD_REQUEST');
    }
    const page = await transcript(known!.id, '?after=2&limit=3');
    expect(page.lines.map((line) => line.seq)).toEqual([3, 4, 5]);
    expect(page).toMatchObject({ lastSeq: 5, hasMore: true });
  }, 30_000);

  it('answers a known execution that has no transcript with no lines', async () => {
    const { start, records, transcript, dir } = await setup();
    await start();
    await coordinator!.waitForCompletion();
    const [known] = await records();
    await fs.rm(path.join(dir, `${known!.id}.jsonl`));

    expect(await transcript(known!.id, '?after=3')).toEqual({
      executionId: known!.id,
      running: false,
      lines: [],
      lastSeq: 3,
      hasMore: false,
      size: 0,
    });
  }, 30_000);

  it('writes nothing inside the run’s repository, says why, and still sends the frames', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { root, frames, start } = await setup({
      transcriptsDir: ({ root: repo }) => path.join(repo, '.baymax', 'transcripts'),
    });

    await start();
    // A file there would be a foreign change: the run must finish exactly as it does without one.
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    expect(existsSync(path.join(root, '.baymax'))).toBe(false);
    const logged = errors.mock.calls.map((call) => String(call[0]));
    expect(
      logged.filter((line) => /transcript not saved .* is inside the repository/.test(line)),
    ).toHaveLength(3);
    const events = frames.filter((frame) => frame.type === 'task:event');
    expect(events.length).toBeGreaterThan(20);
    expect(events.every((frame) => frame.seq === undefined)).toBe(true);
    expect(events.every((frame) => typeof frame.executionId === 'string')).toBe(true);
  }, 30_000);

  it('logs a transcript it cannot write, once per execution, and the run is unchanged', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { frames, start, records, transcript } = await setup({
      // A file where the directory should be: every open fails.
      transcriptsDir: ({ directory: base }) => path.join(base, 'bin', 'fake-cli', 'transcripts'),
    });

    await start();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    const logged = errors.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('transcript not saved'));
    expect(logged).toHaveLength(3);
    const recorded = await records();
    expect(recorded).toHaveLength(3);
    expect(recorded.every((record) => record.state === 'finished' && record.exitCode === 0)).toBe(
      true,
    );
    expect(frames.filter((frame) => frame.type === 'task:event').length).toBeGreaterThan(20);
    expect(frames.every((frame) => frame.seq === undefined)).toBe(true);
    expect((await transcript(recorded[0]!.id)).lines).toEqual([]);
  }, 30_000);
  it('holds a transcript open only while its phase runs', async () => {
    const open = openTranscriptCount();
    const { bin, frames, start } = await setup({ block: 'refine' });

    await start();
    await waitFor(() => existsSync(path.join(bin, 'blocked')));
    await waitFor(() =>
      frames.some((frame) => frame.type === 'task:stdout' && frame.chunk === 'DONE\n'),
    );
    expect(openTranscriptCount()).toBe(open + 1);

    await fs.writeFile(path.join(bin, 'release'), '');
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');
    // Three phases ran; none of their transcripts is still open.
    expect(openTranscriptCount()).toBe(open);
  }, 30_000);

  it('leaves no file and nothing open for a phase whose runner stops before the harness runs', async () => {
    const open = openTranscriptCount();
    const { start, records, dir } = await setup({
      // The report changes between the coordinator's evaluation and the runner's own pre-check.
      // Written in one synchronous call: the runner must never read the report half-written.
      beforeRunner: (_phase, taskFile) => {
        writeFileSync(taskFile, report('A1', 'Needs clarification'));
      },
    });

    await start();
    const final = await coordinator!.waitForCompletion();

    expect(final.state).toBe('halted');
    expect(final.haltReason).toBe('NEEDS_CLARIFICATION');
    // No harness ran: no execution record, so a transcript would be a file nothing names.
    expect(await records()).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    expect(openTranscriptCount()).toBe(open);
  }, 30_000);

  it('logs a line it cannot append, once per execution, and carries on without it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const append = TranscriptWriter.prototype.append;
    const calls = new WeakMap<TranscriptWriter, number>();
    // Every transcript takes three lines; the fourth write fails, as a full disk would.
    vi.spyOn(TranscriptWriter.prototype, 'append').mockImplementation(function (
      this: TranscriptWriter,
      ...args: Parameters<TranscriptWriter['append']>
    ) {
      const count = (calls.get(this) ?? 0) + 1;
      calls.set(this, count);
      if (count === 4) throw new Error('ENOSPC: no space left on device');
      return append.apply(this, args);
    });
    const open = openTranscriptCount();
    const { frames, start, records, readAll } = await setup();

    await start();
    expect((await coordinator!.waitForCompletion()).state).toBe('completed');

    const recorded = await records();
    expect(recorded).toHaveLength(3);
    const logged = errors.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('transcript not saved'));
    expect(logged).toHaveLength(3);
    expect(logged.every((line) => line.includes('ENOSPC'))).toBe(true);
    for (const record of recorded) {
      // What was written before the failure reads back; nothing after it was saved.
      expect((await readAll(record.id, 10)).map((line) => line.seq)).toEqual([1, 2, 3]);
      const sent = frames.filter(
        (frame) =>
          frame.executionId === record.id && ['task:event', 'task:stderr'].includes(frame.type),
      );
      // Every frame was still sent; only the first three name a transcript line.
      expect(sent.length).toBeGreaterThan(5);
      expect(sent.map((frame) => frame.seq).filter((seq) => seq !== undefined)).toEqual([1, 2, 3]);
    }
    expect(openTranscriptCount()).toBe(open);
  }, 30_000);
});
