// @vitest-environment happy-dom
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  RunDetailsView,
  commandLine,
  continuedTurns,
  executionOutcome,
  formatRunDuration,
  formatRunTokens,
  shellQuote,
  type ExecutionView,
} from '../ui/src/components/RunDetailsView.js';
import {
  FakeWebSocket,
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

const TASK = 'M4.2·1';

/** An execution record as `GET /api/executions` returns it. */
function execution(
  overrides: Partial<ExecutionView> & { id: string; projectId?: string; taskId?: string },
): ExecutionView & { projectId: string; taskId: string } {
  return {
    projectId: 'p1',
    taskId: TASK,
    phase: 'review',
    harness: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'high',
    command: 'codex',
    args: ['exec', '--model', 'gpt-6.1-sol', '--json', '/review-report docs/tasks/a.html'],
    cwd: '/repo/p1',
    env: {},
    state: 'finished',
    startedAt: '2026-10-06T10:00:00.000Z',
    endedAt: '2026-10-06T10:02:03.000Z',
    durationMs: 123_000,
    exitCode: 0,
    signal: null,
    timedOut: false,
    haltReason: null,
    sessionId: 'thread-1',
    tokens: { inputTokens: 5935, outputTokens: 56, cacheTokens: 31744, isEstimated: false },
    ...overrides,
  };
}

const REVIEW = execution({ id: 'e-review' });
const IMPLEMENT = execution({
  id: 'e-implement',
  phase: 'implement',
  startedAt: '2026-10-06T09:50:00.000Z',
  exitCode: 1,
  haltReason: 'HARNESS_EXECUTION_FAILED',
  sessionId: null,
  tokens: { inputTokens: 12, outputTokens: 34, cacheTokens: 0, isEstimated: true },
});
const REFINE = execution({
  id: 'e-refine',
  phase: 'refine',
  harness: 'claude',
  model: 'claude-opus-5-5',
  command: 'claude',
  args: ['--model', 'claude-opus-5-5', '-p', "/refine-report docs/tasks/it's here.html"],
  env: { BASH_MAX_TIMEOUT_MS: '3600000', OPENAI_API_KEY: '[redacted]' },
  startedAt: '2026-10-06T09:40:00.000Z',
});
const RUNNING = execution({
  id: 'e-running',
  phase: 'rework',
  state: 'running',
  startedAt: '2026-10-06T10:05:00.000Z',
  endedAt: null,
  durationMs: null,
  exitCode: null,
  tokens: null,
});

const text = (testId: string) => screen.getByTestId(testId).textContent;
const rowOrder = () =>
  screen
    .getAllByTestId(/^run-row-/)
    .map((row) => row.getAttribute('data-testid')!.replace('run-row-', ''));

describe('run details page (M8.2·1)', () => {
  afterEach(() => resetFakeDaemon());

  describe('the command line', () => {
    /**
     * The words a POSIX shell reads from a line, exactly as a pasted command would run. The shell
     * runs in an empty throwaway directory: if a line were quoted wrongly, whatever it then did
     * (a redirect, a substitution) stays in there, where the test can see it.
     */
    const wordsFromShell = (line: string) => {
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-shell-quote-'));
      try {
        const words = execFileSync('sh', ['-c', `printf '%s\\0' ${line}`], {
          encoding: 'utf8',
          cwd: sandbox,
        })
          .split('\0')
          .slice(0, -1);
        // Nothing in the line was run: the directory is still empty.
        expect(fs.readdirSync(sandbox)).toEqual([]);
        return words;
      } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
      }
    };

    it('leaves safe words as they are and quotes everything else', () => {
      expect(shellQuote('--model')).toBe('--model');
      expect(shellQuote('gpt-6.1-sol')).toBe('gpt-6.1-sol');
      expect(shellQuote('/repo/docs/tasks/a.html')).toBe('/repo/docs/tasks/a.html');
      expect(shellQuote('model_reasoning_effort="high"')).toBe(`'model_reasoning_effort="high"'`);
      expect(shellQuote('/refine-report docs/a.html')).toBe(`'/refine-report docs/a.html'`);
      expect(shellQuote("it's")).toBe(`'it'\\''s'`);
      expect(shellQuote('')).toBe(`''`);
      expect(commandLine('codex', ['exec', '--json', '/review-report a.html'])).toBe(
        `codex exec --json '/review-report a.html'`,
      );
    });

    it('reads back through sh as exactly the stored binary and arguments', () => {
      const hard = [
        'exec',
        '--model',
        'gpt-6.1-sol',
        '-c',
        'model_reasoning_effort="high"',
        '/review-report docs/tasks/a b.html',
        "it's a 'quoted' word",
        '$(touch should-not-run) `touch backticks-ran` $HOME ${PATH}',
        'semi;colon && and || or | pipe > out < in &',
        'glob * ? [a-z] ~ {a,b}',
        'back\\slash and "double" quotes',
        'line one\nline two\ttabbed',
        '',
        '-leading-dash',
        '#not-a-comment',
        'unicode → café ·',
        '!history',
      ];
      const line = commandLine('/opt/my tools/codex', hard);
      expect(wordsFromShell(line)).toEqual(['/opt/my tools/codex', ...hard]);
      // The real recorded commands, too.
      for (const run of [REVIEW, REFINE]) {
        expect(wordsFromShell(commandLine(run.command, run.args))).toEqual([
          run.command,
          ...run.args,
        ]);
      }
    });

    it('quotes every character a shell would act on, also in a word with no space', () => {
      // One bare word per character: nothing else in the word would get it quoted.
      const bare = [
        '~',
        '~/x',
        '*',
        'a?',
        '$HOME',
        'a;b',
        'a\\b',
        'a&b',
        'a|b',
        '>x',
        '<x',
        '(x)',
        '[x]',
        '{a,b}',
        '^x',
        '`x`',
        'a\nb',
        'a\tb',
        '!x',
        'a"b',
        "a'b",
        '#x',
        'café',
        // zsh expands a word that begins with = to a command's path.
        '=equals-first',
      ];
      for (const word of bare) {
        expect(shellQuote(word).startsWith("'")).toBe(true);
      }
      expect(wordsFromShell(commandLine('tool', bare))).toEqual(['tool', ...bare]);
      // An = inside a word is an ordinary character, as in the adapters' own arguments.
      expect(shellQuote('--flag=value')).toBe('--flag=value');
      expect(shellQuote('KEY=value')).toBe('KEY=value');
    });
  });

  describe('row text', () => {
    it('says how an execution ended, or that it has not', () => {
      expect(executionOutcome(REVIEW)).toBe('exit 0');
      expect(executionOutcome(IMPLEMENT)).toBe('exit 1');
      expect(executionOutcome(RUNNING)).toBe('running');
      expect(executionOutcome({ ...REVIEW, timedOut: true })).toBe('timed out (exit 0)');
      expect(
        executionOutcome({ ...REVIEW, timedOut: true, exitCode: null, signal: 'SIGKILL' }),
      ).toBe('timed out');
      expect(executionOutcome({ ...REVIEW, exitCode: null, signal: 'SIGTERM' })).toBe(
        'killed by SIGTERM',
      );
      expect(
        executionOutcome({ ...REVIEW, state: 'interrupted', exitCode: null, endedAt: null }),
      ).toBe('interrupted');
    });

    it('formats durations and token counts, marking estimates', () => {
      expect(formatRunDuration(null)).toBe('—');
      expect(formatRunDuration(850)).toBe('850ms');
      expect(formatRunDuration(4_200)).toBe('4.2s');
      expect(formatRunDuration(123_000)).toBe('2m 03s');
      expect(formatRunDuration(3_723_000)).toBe('1h 02m 03s');
      expect(formatRunTokens(null)).toBe('—');
      expect(formatRunTokens(REVIEW.tokens)).toBe('5,935 in · 56 out · 31,744 cache');
      expect(formatRunTokens(IMPLEMENT.tokens)).toBe('12 in · 34 out · 0 cache (estimate)');
      expect(formatRunTokens({ ...REVIEW.tokens!, isEstimated: null })).toBe(
        '5,935 in · 56 out · 31,744 cache',
      );
    });
  });

  describe('opening the page', () => {
    it('opens from a queue row, lists the task’s runs newest first, and goes back to the queue', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(2),
        executions: [
          REVIEW,
          IMPLEMENT,
          REFINE,
          execution({ id: 'other-task', taskId: 'M4.2·2' }),
          execution({ id: 'other-project', projectId: 'p2' }),
        ],
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });

      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));

      await screen.findByTestId('run-details-table');
      expect(text('run-details-title')).toBe(`Runs of ${TASK} — Staged Task 1`);
      // Only this task's runs in this project, in the order the daemon gave: newest first.
      expect(rowOrder()).toEqual(['e-review', 'e-implement', 'e-refine']);
      expect(screen.queryByTestId('view-queue')).toBeNull();
      const asked = daemon.calls.filter((call) => call.includes('/api/executions'));
      expect(asked).toEqual([
        `GET /api/executions?taskId=${encodeURIComponent(TASK)}&limit=500&projectId=p1`,
      ]);

      fireEvent.click(screen.getByTestId('run-details-back'));
      expect(screen.queryByTestId('view-run-details')).toBeNull();
      expect(screen.getByTestId('view-queue')).toBeTruthy();
    });

    it('opens from the cockpit’s active task, and a tab click leaves the page', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(1),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: TASK },
        executions: [RUNNING, REVIEW],
      });
      await renderLiveApp(daemon, { initialTab: 'cockpit' });

      fireEvent.click(await screen.findByTestId('cockpit-open-runs-btn'));
      await screen.findByTestId('run-details-table');
      expect(rowOrder()).toEqual(['e-running', 'e-review']);
      expect(screen.queryByTestId('view-cockpit')).toBeNull();

      fireEvent.click(screen.getByTestId('nav-tab-queue'));
      expect(screen.queryByTestId('view-run-details')).toBeNull();
      expect(screen.getByTestId('view-queue')).toBeTruthy();
    });

    it('lets the review history drawer fetch the history when the App is given none (#M9.3·3)', async () => {
      // The queue on a task, so the drawer has one to show.
      const daemon = installFakeDaemon({
        items: stagedItems(1),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: TASK },
      });
      await renderLiveApp(daemon, { initialTab: 'cockpit', initialReviewHistoryOpen: true });
      // App used to hand the drawer `null`, which it shows as given: it never asked the route.
      await waitFor(() =>
        expect(daemon.calls.some((call) => /^GET \/api\/tasks\/[^/]+\/history\?/.test(call))).toBe(
          true,
        ),
      );
    });

    it('shows how each review was verified, marking a pass that ran no live check (#M9.3·3)', async () => {
      installFakeDaemon({
        executions: [
          execution({ id: 'v-live', reviewVerdict: 'promoted', reviewVerification: 'live' }),
          execution({ id: 'v-ci', reviewVerdict: 'promoted', reviewVerification: 'ci-only' }),
          execution({
            id: 'v-none',
            reviewVerdict: 'promoted',
            reviewVerification: 'could-not-run',
          }),
          execution({ id: 'v-failed', reviewVerdict: 'failed', reviewVerification: 'ci-only' }),
          execution({ id: 'v-old', reviewVerdict: 'promoted', reviewVerification: null }),
        ],
      });
      render(<RunDetailsView projectId="p1" task={{ id: TASK }} onBack={() => {}} />);
      await screen.findByTestId('run-row-v-live');
      const level = (id: string) => screen.queryByTestId(`run-verification-${id}`);
      expect(level('v-live')!.textContent).toBe('Live check');
      expect(level('v-live')!.getAttribute('data-warning')).toBeNull();
      expect(level('v-ci')!.textContent).toBe('⚠ CI only');
      expect(level('v-ci')!.getAttribute('data-warning')).toBe('true');
      expect(level('v-none')!.textContent).toBe('⚠ Live check could not run');
      expect(level('v-failed')!.textContent).toBe('CI only');
      expect(level('v-failed')!.getAttribute('data-warning')).toBeNull();
      // A review from before levels were kept shows as it always did.
      expect(level('v-old')).toBeNull();
      expect(screen.getByTestId('run-outcome-v-old').textContent).not.toContain('⚠');
    });

    it('shows every field of a run on its row', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(1),
        executions: [REVIEW, IMPLEMENT],
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));

      const review = await screen.findByTestId('run-row-e-review');
      const cells = Array.from(review.querySelectorAll('td')).map((cell) => cell.textContent);
      expect(cells.slice(0, 10)).toEqual([
        'review',
        'codex',
        'gpt-6.1-sol',
        'high',
        '2026-10-06T10:00:00.000Z',
        '2m 03s',
        'exit 0',
        '—',
        'thread-1',
        '5,935 in · 56 out · 31,744 cache',
      ]);
      expect(text('run-outcome-e-implement')).toBe('exit 1');
      expect(text('run-halt-e-implement')).toBe('HARNESS_EXECUTION_FAILED');
      expect(text('run-session-e-implement')).toBe('—');
      expect(text('run-tokens-e-implement')).toBe('12 in · 34 out · 0 cache (estimate)');
    });
  });

  describe('the command of a run', () => {
    const open = async () => {
      const daemon = installFakeDaemon({ items: stagedItems(1), executions: [REVIEW, REFINE] });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await screen.findByTestId('run-details-table');
      return daemon;
    };

    it('expands to the exact command, the working directory and the added variables', async () => {
      await open();
      expect(screen.queryByTestId('run-command-e-refine')).toBeNull();

      fireEvent.click(screen.getByTestId('run-toggle-e-refine'));

      expect(text('run-command-line-e-refine')).toBe(commandLine(REFINE.command, REFINE.args));
      expect(text('run-command-line-e-refine')).toBe(
        `claude --model claude-opus-5-5 -p '/refine-report docs/tasks/it'\\''s here.html'`,
      );
      expect(text('run-cwd-e-refine')).toBe('/repo/p1');
      expect(text('run-env-e-refine')).toBe(
        'BASH_MAX_TIMEOUT_MS=3600000\nOPENAI_API_KEY=[redacted]',
      );
      // Another row stays closed, and one with no added variables says so.
      expect(screen.queryByTestId('run-command-e-review')).toBeNull();
      fireEvent.click(screen.getByTestId('run-toggle-e-review'));
      expect(text('run-env-e-review')).toBe('none');
      fireEvent.click(screen.getByTestId('run-toggle-e-refine'));
      expect(screen.queryByTestId('run-command-e-refine')).toBeNull();
    });

    it('copies the command line in one click', async () => {
      const writeText = vi.fn(async () => {});
      await open();
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });

      fireEvent.click(screen.getByTestId('run-toggle-e-refine'));
      fireEvent.click(screen.getByTestId('run-copy-e-refine'));

      await waitFor(() => expect(text('run-copy-e-refine')).toBe('Copied'));
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(commandLine(REFINE.command, REFINE.args));
    });

    it('keeps the line on the page when there is no clipboard', async () => {
      await open();
      vi.stubGlobal('navigator', {
        ...navigator,
        clipboard: { writeText: async () => Promise.reject(new Error('denied')) },
      });

      fireEvent.click(screen.getByTestId('run-toggle-e-review'));
      fireEvent.click(screen.getByTestId('run-copy-e-review'));

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(text('run-copy-e-review')).toBe('Copy');
      expect(text('run-command-line-e-review')).toBe(commandLine(REVIEW.command, REVIEW.args));
    });
  });

  describe('states', () => {
    const view = (daemon: ReturnType<typeof installFakeDaemon>, taskIsRunning = false) => {
      void daemon;
      return render(
        <RunDetailsView
          projectId="p1"
          task={{ id: TASK, title: 'Staged Task 1' }}
          taskIsRunning={taskIsRunning}
          onBack={() => {}}
          pollIntervalMs={25}
        />,
      );
    };
    const requests = (daemon: ReturnType<typeof installFakeDaemon>) =>
      daemon.calls.filter((call) => call.includes('/api/executions')).length;
    const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

    it('says it is loading until the daemon answers', async () => {
      const daemon = installFakeDaemon({ executions: [REVIEW] });
      daemon.hold('/api/executions');
      view(daemon);

      expect(text('run-details-loading')).toBe('Loading runs…');
      expect(screen.queryByTestId('run-details-table')).toBeNull();
      expect(screen.queryByTestId('run-details-empty')).toBeNull();

      daemon.release('/api/executions');
      await screen.findByTestId('run-row-e-review');
      expect(screen.queryByTestId('run-details-loading')).toBeNull();
    });

    it('says a task has never run', async () => {
      const daemon = installFakeDaemon({ executions: [] });
      view(daemon);

      expect((await screen.findByTestId('run-details-empty')).textContent).toBe(
        'This task has never run.',
      );
      expect(screen.queryByTestId('run-details-table')).toBeNull();
    });

    it('says the daemon is unreachable, and tries again when asked', async () => {
      const daemon = installFakeDaemon({ executions: [REVIEW], down: true });
      view(daemon);

      const alert = await screen.findByTestId('run-details-error');
      expect(alert.textContent).toContain('The daemon is unreachable: Failed to fetch');
      expect(screen.queryByTestId('run-details-loading')).toBeNull();
      expect(screen.queryByTestId('run-details-table')).toBeNull();

      daemon.down = false;
      fireEvent.click(screen.getByTestId('run-details-retry'));
      await screen.findByTestId('run-row-e-review');
      expect(screen.queryByTestId('run-details-error')).toBeNull();
    });

    it('shows a running execution and updates it when it ends, without a reload', async () => {
      const daemon = installFakeDaemon({ executions: [RUNNING, REVIEW] });
      view(daemon);

      await screen.findByTestId('run-row-e-running');
      expect(text('run-outcome-e-running')).toBe('running');
      expect(text('run-duration-e-running')).toBe('—');
      expect(text('run-tokens-e-running')).toBe('—');

      // The phase ends; the daemon now reports the finished record with its cost row.
      daemon.executions = [
        execution({
          ...RUNNING,
          state: 'finished',
          endedAt: '2026-10-06T10:06:10.000Z',
          durationMs: 70_000,
          exitCode: 0,
          tokens: { inputTokens: 100, outputTokens: 20, cacheTokens: 0, isEstimated: false },
        }),
        REVIEW,
      ];
      await waitFor(() => expect(text('run-outcome-e-running')).toBe('exit 0'));
      expect(text('run-duration-e-running')).toBe('1m 10s');
      expect(text('run-tokens-e-running')).toBe('100 in · 20 out · 0 cache');

      // Nothing is running any more: the page stops asking.
      await settle();
      const asked = requests(daemon);
      await settle();
      expect(requests(daemon)).toBe(asked);
    });

    it('shows a new execution that starts while the queue is on this task', async () => {
      const daemon = installFakeDaemon({ executions: [REVIEW] });
      view(daemon, true);

      await screen.findByTestId('run-row-e-review');
      daemon.executions = [RUNNING, REVIEW];
      await screen.findByTestId('run-row-e-running');
      expect(rowOrder()).toEqual(['e-running', 'e-review']);
    });

    it('asks once and no more when nothing is running', async () => {
      const daemon = installFakeDaemon({ executions: [REVIEW, IMPLEMENT] });
      view(daemon);

      await screen.findByTestId('run-row-e-review');
      await settle();
      expect(requests(daemon)).toBe(1);
    });

    it('keeps the rows it has when a refresh fails, and says the daemon is unreachable', async () => {
      const daemon = installFakeDaemon({ executions: [RUNNING, REVIEW] });
      view(daemon);
      await screen.findByTestId('run-row-e-running');

      daemon.down = true;
      const alert = await screen.findByTestId('run-details-error');
      expect(alert.textContent).toContain('The daemon is unreachable');
      expect(rowOrder()).toEqual(['e-running', 'e-review']);
      expect(within(screen.getByTestId('run-row-e-review')).getByText('exit 0')).toBeTruthy();

      // It keeps trying while a run is going, and recovers by itself.
      daemon.down = false;
      await waitFor(() => expect(screen.queryByTestId('run-details-error')).toBeNull());
      expect(rowOrder()).toEqual(['e-running', 'e-review']);
    });

    it('sends nothing but GET requests', async () => {
      const daemon = installFakeDaemon({ items: stagedItems(1), executions: [RUNNING, REVIEW] });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      const before = daemon.calls.length;
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await screen.findByTestId('run-row-e-running');
      fireEvent.click(screen.getByTestId('run-toggle-e-review'));
      fireEvent.click(screen.getByTestId('run-details-back'));

      const sent = daemon.calls.slice(before);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((call) => call.startsWith('GET '))).toBe(true);
    });
  });
  describe('leaving the page when the project changes', () => {
    const TWO_PROJECTS = [
      { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true },
      { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: false },
    ];
    const pickProject = (id: string) =>
      fireEvent.change(screen.getByTestId('project-selector'), { target: { value: id } });
    const executionRequests = (daemon: ReturnType<typeof installFakeDaemon>) =>
      daemon.calls.filter((call) => call.includes('/api/executions'));

    it('closes the page when another project is selected, and asks nothing for it', async () => {
      const daemon = installFakeDaemon({
        projects: TWO_PROJECTS,
        items: stagedItems(1),
        // The other project has a task with the same ID and runs of its own.
        executions: [REVIEW, execution({ id: 'p2-run', projectId: 'p2' })],
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await screen.findByTestId('run-row-e-review');

      pickProject('p2');

      await waitFor(() => expect(screen.queryByTestId('view-run-details')).toBeNull());
      expect(screen.getByTestId('view-queue')).toBeTruthy();
      expect(daemon.calls).toContain('POST /api/projects/p2/activate');
      // The page never showed, or asked for, the other project's runs under this task's title.
      expect(executionRequests(daemon).every((call) => call.endsWith('projectId=p1'))).toBe(true);
      expect(screen.queryByTestId('run-row-p2-run')).toBeNull();
    });

    it('switches project during a run and leaves the page, keeping the run in view (M10.2·4)', async () => {
      const daemon = installFakeDaemon({
        projects: TWO_PROJECTS,
        items: stagedItems(1),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: TASK },
        executions: [RUNNING],
      });
      await renderLiveApp(daemon, { initialTab: 'cockpit' });
      fireEvent.click(await screen.findByTestId('cockpit-open-runs-btn'));
      await screen.findByTestId('run-row-e-running');

      pickProject('p2');

      // The page belonged to the project being left; the switch itself is no longer refused.
      await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p2/activate'));
      await waitFor(() => expect(screen.queryByTestId('view-run-details')).toBeNull());
      expect(
        screen.queryByText('Stop the current queue before switching repositories.'),
      ).toBeNull();
      expect(screen.getByTestId('run-chip-project').textContent).toBe('Project One');
    });

    it('shows the daemon’s refusal on Settings when it rejects the switch', async () => {
      const daemon = installFakeDaemon({
        projects: TWO_PROJECTS,
        items: stagedItems(1),
        executions: [REVIEW],
        rejectActivation: 'A queue run is already active',
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await screen.findByTestId('run-row-e-review');

      pickProject('p2');

      await screen.findByText('A queue run is already active');
      expect(screen.queryByTestId('view-run-details')).toBeNull();
      expect(screen.getByTestId('view-settings')).toBeTruthy();
    });
  });

  describe('which task a button opens', () => {
    const SECOND = 'M4.2·2';

    it('opens the runs of the row that was clicked', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(3),
        executions: [REVIEW, execution({ id: 'second-run', taskId: SECOND })],
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });

      fireEvent.click(await screen.findByTestId(`open-runs-btn-${SECOND}`));

      await screen.findByTestId('run-row-second-run');
      expect(text('run-details-title')).toBe(`Runs of ${SECOND} — Staged Task 2`);
      expect(rowOrder()).toEqual(['second-run']);
      expect(daemon.calls.filter((call) => call.includes('/api/executions'))).toEqual([
        `GET /api/executions?taskId=${encodeURIComponent(SECOND)}&limit=500&projectId=p1`,
      ]);
    });

    it('opens the runs of the task the queue is on, not of the first staged task', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(3),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: SECOND },
        executions: [REVIEW, execution({ id: 'second-run', taskId: SECOND })],
      });
      await renderLiveApp(daemon, { initialTab: 'cockpit' });

      fireEvent.click(await screen.findByTestId('cockpit-open-runs-btn'));

      await screen.findByTestId('run-row-second-run');
      expect(text('run-details-title')).toBe(`Runs of ${SECOND} — Staged Task 2`);
    });
  });

  describe('refreshing through the app', () => {
    const executionRequests = (daemon: ReturnType<typeof installFakeDaemon>) =>
      daemon.calls.filter((call) => call.includes('/api/executions')).length;
    const SECOND = 'M4.2·2';

    it('asks again about every 2 seconds while the queue is on the page’s task', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(2),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: TASK },
        // Nothing in the list is running: only the queue being on this task keeps the page asking.
        executions: [REVIEW],
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      const opened = Date.now();
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await screen.findByTestId('run-row-e-review');
      expect(executionRequests(daemon)).toBe(1);

      await waitFor(() => expect(executionRequests(daemon)).toBe(2), { timeout: 8_000 });
      // The second request came from the 2-second timer, not sooner.
      expect(Date.now() - opened).toBeGreaterThanOrEqual(1_900);
    }, 15_000);

    it('asks once when the queue is on another task', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(2),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: SECOND },
        executions: [REVIEW],
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await screen.findByTestId('run-row-e-review');

      await new Promise((resolve) => setTimeout(resolve, 2_600));
      expect(executionRequests(daemon)).toBe(1);
    }, 15_000);
  });

  describe('answers that arrive late, wrong, or after the last change', () => {
    const view = (props: { taskIsRunning: boolean; pollIntervalMs: number }) =>
      render(<RunDetailsView projectId="p1" task={{ id: TASK }} onBack={() => {}} {...props} />);
    const executionRequests = (daemon: ReturnType<typeof installFakeDaemon>) =>
      daemon.calls.filter((call) => call.includes('/api/executions')).length;
    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it('says what the daemon answered when it answers with an error', async () => {
      const daemon = installFakeDaemon({
        executions: [REVIEW],
        executionsError: { status: 503, message: 'Execution records are unavailable' },
      });
      view({ taskIsRunning: false, pollIntervalMs: 25 });

      const alert = await screen.findByTestId('run-details-error');
      expect(alert.textContent).toContain(
        'The daemon answered with an error: Execution records are unavailable',
      );
      // An error answer is not a list of runs.
      expect(screen.queryByTestId('run-details-table')).toBeNull();
      expect(screen.queryByTestId('run-details-empty')).toBeNull();

      daemon.executionsError = null;
      fireEvent.click(screen.getByTestId('run-details-retry'));
      await screen.findByTestId('run-row-e-review');
    });

    it('never replaces what it shows with an older answer', async () => {
      const older = [execution({ ...RUNNING })];
      const newer = [execution({ ...RUNNING, state: 'finished', exitCode: 0, durationMs: 1_000 })];
      const daemon = installFakeDaemon({ executions: older, executionsDelayMs: 300 });
      // An interval long enough that no timer fires: every request here is asked for on purpose.
      const page = view({ taskIsRunning: true, pollIntervalMs: 60_000 });
      // The first request is on its way with the older list. The daemon moves on and gets fast,
      // and the queue leaves the task, which makes the page read once more.
      await settle(10);
      daemon.executions = newer;
      daemon.executionsDelayMs = 0;
      page.rerender(
        <RunDetailsView
          projectId="p1"
          task={{ id: TASK }}
          onBack={() => {}}
          taskIsRunning={false}
          pollIntervalMs={60_000}
        />,
      );

      await waitFor(() => expect(text('run-outcome-e-running')).toBe('exit 0'));
      expect(executionRequests(daemon)).toBe(2);
      // The slow first answer arrives now, with the run still "running". Nothing asks again
      // after it, so if it were shown it would stay.
      await settle(500);
      expect(text('run-outcome-e-running')).toBe('exit 0');
      expect(executionRequests(daemon)).toBe(2);
    });

    it('shows a daemon’s answers even when each takes longer than the interval', async () => {
      installFakeDaemon({ executions: [RUNNING], executionsDelayMs: 90 });
      view({ taskIsRunning: true, pollIntervalMs: 25 });

      // Every answer is older than the newest request; the page still shows them.
      await screen.findByTestId('run-row-e-running', {}, { timeout: 5_000 });
    });

    it('reads once more when the queue leaves the task, for what was written last', async () => {
      const ended = execution({ id: 'e-halted', haltReason: null, tokens: null });
      const daemon = installFakeDaemon({ executions: [ended] });
      // An interval long enough that no timer fires during the test.
      const page = view({ taskIsRunning: true, pollIntervalMs: 60_000 });
      await screen.findByTestId('run-row-e-halted');
      expect(text('run-tokens-e-halted')).toBe('—');
      expect(executionRequests(daemon)).toBe(1);

      // The daemon writes the cost row and the halt reason, and the run halts.
      daemon.executions = [
        execution({
          id: 'e-halted',
          haltReason: 'STATUS_UNCHANGED',
          tokens: { inputTokens: 7, outputTokens: 8, cacheTokens: 9, isEstimated: false },
        }),
      ];
      page.rerender(
        <RunDetailsView
          projectId="p1"
          task={{ id: TASK }}
          onBack={() => {}}
          taskIsRunning={false}
          pollIntervalMs={60_000}
        />,
      );

      await waitFor(() => expect(text('run-halt-e-halted')).toBe('STATUS_UNCHANGED'));
      expect(text('run-tokens-e-halted')).toBe('7 in · 8 out · 9 cache');
      expect(executionRequests(daemon)).toBe(2);
      // And then it is quiet.
      await settle(150);
      expect(executionRequests(daemon)).toBe(2);
    });

    it('names the run on its buttons, and forgets “Copied” when the row is closed', async () => {
      const writeText = vi.fn(async () => {});
      installFakeDaemon({ executions: [REVIEW] });
      view({ taskIsRunning: false, pollIntervalMs: 25 });
      await screen.findByTestId('run-row-e-review');
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });

      const toggle = screen.getByTestId('run-toggle-e-review');
      expect(toggle.getAttribute('aria-label')).toBe(
        'Show the command of the review run started 2026-10-06T10:00:00.000Z',
      );
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-label')).toMatch(/^Hide the command of the review run/);
      expect(screen.getByTestId('run-copy-e-review').getAttribute('aria-label')).toBe(
        'Copy the command of the review run started 2026-10-06T10:00:00.000Z',
      );
      fireEvent.click(screen.getByTestId('run-copy-e-review'));
      await waitFor(() => expect(text('run-copy-e-review')).toBe('Copied'));

      fireEvent.click(toggle);
      fireEvent.click(toggle);
      expect(text('run-copy-e-review')).toBe('Copy');
    });
  });
});

describe('replying to a halted agent from the run details page (M8.4·2)', () => {
  afterEach(() => resetFakeDaemon());

  const OUTCOME = 'End with the outcome report.';
  /** The implement run that halted asking the owner: the task's newest execution. */
  const HALTED = execution({
    id: 'e-halted',
    phase: 'implement',
    harness: 'claude',
    command: 'claude',
    args: ['--model', 'claude-opus-5-5', '-p', '/implement-report docs/tasks/a.html'],
    startedAt: '2026-10-07T09:50:00.000Z',
    haltReason: 'NEEDS_OWNER_DECISION',
    sessionId: 'session-1',
  });
  const OLDER = execution({
    id: 'e-older',
    phase: 'refine',
    harness: 'claude',
    startedAt: '2026-10-07T09:40:00.000Z',
    sessionId: 'session-0',
  });
  /** A reply turn: its record names the execution whose session it continued. */
  const replyTurn = (
    id: string,
    continues: string,
    message: string,
    overrides: Partial<ExecutionView> = {},
  ) =>
    execution({
      id,
      phase: 'implement',
      harness: 'claude',
      command: 'claude',
      args: ['--model', 'claude-opus-5-5', '--resume', 'session-1', '-p', '--', message],
      sessionId: 'session-1',
      continuesExecutionId: continues,
      ...overrides,
    });
  const halt = { taskId: TASK, reason: 'NEEDS_OWNER_DECISION', executionId: 'e-halted' };

  const view = (props: Partial<React.ComponentProps<typeof RunDetailsView>> = {}) =>
    render(
      <RunDetailsView
        projectId="p1"
        task={{ id: TASK, title: 'Staged Task 1' }}
        onBack={() => {}}
        pollIntervalMs={25}
        halt={halt}
        onReply={async () => ({ ok: true })}
        {...props}
      />,
    );
  const openOutput = async (id: string) =>
    fireEvent.click(await screen.findByTestId(`run-output-toggle-${id}`));
  const field = () => screen.getByTestId('run-reply-input') as HTMLTextAreaElement;

  describe('which turns continued an execution', () => {
    it('follows the records’ own links, in the order the replies were sent', () => {
      const first = replyTurn('e-reply-1', 'e-halted', 'one', {
        startedAt: '2026-10-07T10:10:00.000Z',
      });
      const second = replyTurn('e-reply-2', 'e-reply-1', 'two', {
        startedAt: '2026-10-07T10:30:00.000Z',
      });
      // A review ran between the two replies, and a later refine after them: neither is a turn
      // of this session, whatever its time.
      const between = execution({ id: 'e-between', startedAt: '2026-10-07T10:20:00.000Z' });
      const after = execution({ id: 'e-after', startedAt: '2026-10-07T10:40:00.000Z' });
      const all = [after, second, between, first, HALTED, OLDER];

      expect(continuedTurns(HALTED, all).map((turn) => turn.id)).toEqual([
        'e-reply-1',
        'e-reply-2',
      ]);
      expect(continuedTurns(first, all).map((turn) => turn.id)).toEqual(['e-reply-2']);
      expect(continuedTurns(second, all)).toEqual([]);
      expect(continuedTurns(OLDER, all)).toEqual([]);
      expect(continuedTurns(between, all)).toEqual([]);
    });

    it('ends on records that name each other', () => {
      const a = replyTurn('e-a', 'e-b', 'a');
      const b = replyTurn('e-b', 'e-a', 'b');
      expect(continuedTurns(a, [a, b]).map((turn) => turn.id)).toEqual(['e-b']);
    });
  });

  describe('where the reply box is', () => {
    it('sits under the transcript of the task’s newest execution, and under no other', async () => {
      installFakeDaemon({ executions: [HALTED, OLDER] });
      view();

      await openOutput('e-halted');
      const row = await screen.findByTestId('run-output-e-halted');
      expect(within(row).getByTestId('transcript-e-halted')).toBeTruthy();
      expect(within(row).getByTestId('run-reply-box')).toBeTruthy();
      expect(within(row).queryByTestId('run-reply-unavailable')).toBeNull();
      // The transcript comes first; the box is a separate field below it.
      const order = within(row).getByTestId('transcript-e-halted').compareDocumentPosition(field());
      expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      await openOutput('e-older');
      await screen.findByTestId('run-output-e-older');
      expect(screen.queryByTestId('run-reply-box')).toBeNull();
      expect(screen.queryByTestId('run-reply-unavailable')).toBeNull();
    });

    it('is there only while the run is halted on this task', async () => {
      for (const current of [null, undefined, { ...halt, taskId: 'M4.2·2' }]) {
        installFakeDaemon({ executions: [HALTED, OLDER] });
        const page = view({ halt: current });
        await openOutput('e-halted');
        await screen.findByTestId('transcript-e-halted');
        expect(screen.queryByTestId('run-reply-box')).toBeNull();
        expect(screen.queryByTestId('run-reply-unavailable')).toBeNull();
        page.unmount();
        resetFakeDaemon();
      }
    });

    it('is not there for a halt that a reply does not answer', async () => {
      installFakeDaemon({ executions: [HALTED] });
      view({ halt: { ...halt, reason: 'REVIEW_GATE_FAILED' } });
      await openOutput('e-halted');
      await screen.findByTestId('transcript-e-halted');
      expect(screen.queryByTestId('run-reply-box')).toBeNull();
      expect(screen.queryByTestId('run-reply-unavailable')).toBeNull();
    });

    it('gives way to the reason when a reply is not possible', async () => {
      installFakeDaemon({ executions: [execution({ ...HALTED, sessionId: null }), OLDER] });
      view();
      await openOutput('e-halted');
      expect((await screen.findByTestId('run-reply-unavailable')).textContent).toBe(
        'A reply is not possible: the halted run stored no session ID. A retry starts the phase again in a new session, without this conversation.',
      );
      expect(screen.queryByTestId('run-reply-box')).toBeNull();
    });

    it('gives way to the explanation of a lost session', async () => {
      installFakeDaemon({ executions: [execution({ ...HALTED, haltReason: 'SESSION_LOST' })] });
      view({ halt: { ...halt, reason: 'SESSION_LOST' } });
      await openOutput('e-halted');
      const notice = (await screen.findByTestId('run-reply-unavailable')).textContent ?? '';
      expect(notice).toContain("The agent's session could not be continued");
      expect(notice).toContain('Nothing further ran.');
      expect(screen.queryByTestId('run-reply-box')).toBeNull();
    });

    it('opens on the output it is told to', async () => {
      installFakeDaemon({ executions: [HALTED, OLDER] });
      view({ openOutputOf: 'e-halted' });
      await screen.findByTestId('run-output-e-halted');
      expect(screen.queryByTestId('run-output-e-older')).toBeNull();
      expect(await screen.findByTestId('run-reply-box')).toBeTruthy();
    });
  });

  describe('sending', () => {
    it('sends the trimmed text once, and empties the field when it was sent', async () => {
      installFakeDaemon({ executions: [HALTED] });
      const onReply = vi.fn(async () => ({ ok: true as const }));
      view({ onReply, openOutputOf: 'e-halted' });

      const send = (await screen.findByTestId('run-reply-send')) as HTMLButtonElement;
      expect(send.disabled).toBe(true);
      fireEvent.change(field(), { target: { value: '  \n ' } });
      expect(send.disabled).toBe(true);
      fireEvent.change(field(), { target: { value: ' Drop it.\nKeep the index. ' } });
      expect(send.disabled).toBe(false);
      fireEvent.click(send);
      await waitFor(() => expect(onReply).toHaveBeenCalledTimes(1));
      expect(onReply).toHaveBeenCalledWith('Drop it.\nKeep the index.');
      await waitFor(() => expect(field().value).toBe(''));
      expect(screen.queryByTestId('run-reply-error')).toBeNull();
    });

    it('shows the daemon’s refusal and keeps the text', async () => {
      installFakeDaemon({ executions: [HALTED] });
      const refusal = 'Reply preflight failed: codex exec resume no longer lists --json';
      view({ onReply: async () => ({ ok: false, message: refusal }), openOutputOf: 'e-halted' });

      fireEvent.change(await screen.findByTestId('run-reply-input'), {
        target: { value: 'Drop it.' },
      });
      fireEvent.click(screen.getByTestId('run-reply-send'));
      const alert = await screen.findByTestId('run-reply-error');
      expect(alert.textContent).toBe(refusal);
      expect(alert.getAttribute('role')).toBe('alert');
      expect(field().value).toBe('Drop it.');
      expect((screen.getByTestId('run-reply-send') as HTMLButtonElement).disabled).toBe(false);
    });

    it('keeps the text when the send fails with no answer', async () => {
      installFakeDaemon({ executions: [HALTED] });
      view({
        onReply: async () => {
          throw new Error('Failed to fetch');
        },
        openOutputOf: 'e-halted',
      });

      fireEvent.change(await screen.findByTestId('run-reply-input'), {
        target: { value: 'Drop it.' },
      });
      fireEvent.click(screen.getByTestId('run-reply-send'));
      expect((await screen.findByTestId('run-reply-error')).textContent).toBe('Failed to fetch');
      expect(field().value).toBe('Drop it.');
    });
  });

  describe('the turns that continued an execution', () => {
    it('shows each reply as an operator entry with its turn’s output below, in order', async () => {
      const first = replyTurn('e-reply-1', 'e-halted', `Drop it.\n\n${OUTCOME}`, {
        startedAt: '2026-10-07T10:10:00.000Z',
        haltReason: 'NEEDS_OWNER_DECISION',
      });
      const second = replyTurn('e-reply-2', 'e-reply-1', `And the index?\n\n${OUTCOME}`, {
        startedAt: '2026-10-07T10:30:00.000Z',
        haltReason: 'NEEDS_OWNER_DECISION',
      });
      const between = execution({ id: 'e-between', startedAt: '2026-10-07T10:20:00.000Z' });
      installFakeDaemon({
        executions: [second, between, first, HALTED, OLDER],
        transcripts: {
          'e-halted': [
            {
              seq: 1,
              ts: HALTED.startedAt,
              stream: 'event',
              event: { kind: 'text', text: 'asked' },
            },
          ],
          'e-reply-1': [
            {
              seq: 1,
              ts: first.startedAt,
              stream: 'event',
              event: { kind: 'text', text: 'dropped' },
            },
          ],
          'e-reply-2': [
            {
              seq: 1,
              ts: second.startedAt,
              stream: 'event',
              event: { kind: 'text', text: 'kept' },
            },
          ],
        },
      });
      view({ halt: { ...halt, executionId: 'e-reply-2' } });

      await openOutput('e-halted');
      const row = await screen.findByTestId('run-output-e-halted');
      await waitFor(() =>
        expect(
          within(within(row).getByTestId('transcript-e-reply-2')).getByTestId('transcript-entry-1')
            .textContent,
        ).toBe('kept'),
      );
      expect(
        within(within(row).getByTestId('transcript-e-halted')).getByTestId('transcript-entry-1')
          .textContent,
      ).toBe('asked');
      expect(
        within(within(row).getByTestId('transcript-e-reply-1')).getByTestId('transcript-entry-1')
          .textContent,
      ).toBe('dropped');
      // The message as it was sent, the owner's words first.
      expect(text('run-reply-text-e-reply-1')).toBe(`Drop it.\n\n${OUTCOME}`);
      expect(text('run-reply-text-e-reply-2')).toBe(`And the index?\n\n${OUTCOME}`);
      expect(text('run-reply-e-reply-1')).toContain('Reply sent to the agent');
      // Only the turns of this session, oldest first, each entry above its own output.
      const shown = Array.from(row.querySelectorAll('[data-testid^="run-reply-turn-"]')).map(
        (turn) => turn.getAttribute('data-testid'),
      );
      expect(shown).toEqual(['run-reply-turn-e-reply-1', 'run-reply-turn-e-reply-2']);
      expect(within(row).queryByTestId('transcript-e-between')).toBeNull();
      const turn = within(row).getByTestId('run-reply-turn-e-reply-1');
      const entryBeforeOutput = within(turn)
        .getByTestId('run-reply-e-reply-1')
        .compareDocumentPosition(within(turn).getByTestId('transcript-e-reply-1'));
      expect(entryBeforeOutput & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // The newest turn is the last of them, so the next reply is written under it.
      expect(within(row).getByTestId('run-reply-box')).toBeTruthy();
      // A reply turn keeps its own row in the list.
      expect(rowOrder()).toEqual(['e-reply-2', 'e-between', 'e-reply-1', 'e-halted', 'e-older']);
    });

    it('explains the message truthfully for every harness, and shows the recorded argument', async () => {
      // OpenCode and home-lab are sent the reply alone; Claude Code is sent the instruction too.
      const openCodeArgs = (model: string, message: string) => [
        'run',
        '--model',
        model,
        '--session',
        'session-1',
        '--format',
        'json',
        '--',
        message,
      ];
      const asked = replyTurn('e-reply-1', 'e-halted', `Drop it.\n\n${OUTCOME}`);
      const openCode = replyTurn('e-reply-2', 'e-reply-1', 'And the index?', {
        harness: 'opencode',
        command: 'opencode',
        args: openCodeArgs('opencode/qwen3-coder', 'And the index?'),
      });
      const homeLab = replyTurn('e-reply-3', 'e-reply-2', 'Keep the column.', {
        harness: 'homelab',
        command: 'opencode',
        args: openCodeArgs('baymax-local/qwen3-coder', 'Keep the column.'),
      });
      installFakeDaemon({ executions: [homeLab, openCode, asked, HALTED] });
      view({ halt: null });
      await openOutput('e-halted');
      await screen.findByTestId('run-reply-text-e-reply-3');

      // The message is the last recorded argument, byte for byte, whatever the harness.
      expect(text('run-reply-text-e-reply-1')).toBe(`Drop it.\n\n${OUTCOME}`);
      expect(text('run-reply-text-e-reply-2')).toBe('And the index?');
      expect(text('run-reply-text-e-reply-3')).toBe('Keep the column.');
      // One note, true of all three: the instruction is there only when a report was asked for.
      for (const id of ['e-reply-1', 'e-reply-2', 'e-reply-3']) {
        const note = text(`run-reply-note-${id}`);
        expect(note).toBe(
          'The message as Baymax sent it: the owner’s reply, followed by the outcome instruction only when the harness was asked for an outcome report. OpenCode and home-lab turns are sent the reply alone.',
        );
        expect(note).not.toContain('every prompt');
      }
    });

    it('says so when a reply turn’s record holds no message', async () => {
      const bare = replyTurn('e-reply-1', 'e-halted', 'x', { args: [] });
      installFakeDaemon({ executions: [bare, HALTED] });
      view({ halt: null });
      await openOutput('e-halted');
      expect((await screen.findByTestId('run-reply-text-e-reply-1')).textContent).toBe(
        'The message is not in this record.',
      );
    });
  });

  describe('through the app', () => {
    const haltedDaemon = () =>
      installFakeDaemon({
        items: stagedItems(2),
        run: {
          ...IDLE_RUN,
          state: 'halted',
          runId: 'r1',
          projectId: 'p1',
          taskId: TASK,
          phase: 'implement',
          haltReason: 'NEEDS_OWNER_DECISION',
        },
        halt: {
          ...halt,
          message: 'Halted: the agent needs a decision from the owner.',
          agentQuestions: ['Keep the old column, or drop it?'],
          timestamp: '2026-10-07T10:00:00.000Z',
        },
        executions: [HALTED, OLDER],
        transcripts: {
          'e-halted': [
            {
              seq: 1,
              ts: HALTED.startedAt,
              stream: 'event',
              event: { kind: 'text', text: 'asked' },
            },
          ],
        },
      });

    it('after sending, the continued turn’s output streams under the reply in the same view', async () => {
      const daemon = haltedDaemon();
      daemon.resolve = { accept: true };
      await renderLiveApp(daemon, { initialTab: 'queue' });
      const socket = FakeWebSocket.latest()!;
      act(() => socket.open());
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await openOutput('e-halted');

      fireEvent.change(await screen.findByTestId('run-reply-input'), {
        target: { value: 'Drop it.' },
      });
      fireEvent.click(screen.getByTestId('run-reply-send'));
      await waitFor(() =>
        expect(daemon.bodies['POST /api/projects/p1/run/resolve']).toHaveLength(1),
      );
      // The same request the modal sends.
      expect(daemon.bodies['POST /api/projects/p1/run/resolve']![0]).toEqual({
        action: 'reply',
        taskId: TASK,
        reply: 'Drop it.',
      });
      // The run goes on: nothing is halted, so there is nothing to answer.
      await waitFor(() => expect(screen.queryByTestId('run-reply-box')).toBeNull());

      // The daemon starts the reply turn on this task; its record names the halted execution.
      const turn = replyTurn('e-reply-1', 'e-halted', `Drop it.\n\n${OUTCOME}`, {
        state: 'running',
        startedAt: '2026-10-07T10:10:00.000Z',
        endedAt: null,
        durationMs: null,
        exitCode: null,
        tokens: null,
      });
      daemon.run = { ...daemon.run, state: 'running', taskId: TASK };
      daemon.executions = [turn, HALTED, OLDER];
      const row = screen.getByTestId('run-output-e-halted');
      await waitFor(() => expect(within(row).getByTestId('run-reply-e-reply-1')).toBeTruthy(), {
        timeout: 8_000,
      });
      expect(text('run-reply-text-e-reply-1')).toBe(`Drop it.\n\n${OUTCOME}`);
      const output = within(row).getByTestId('transcript-e-reply-1');
      await waitFor(() =>
        expect(within(output).getByTestId('transcript-status').textContent).toContain('live'),
      );

      // A line of the running turn arrives on the socket and is shown under the reply.
      act(() =>
        socket.push({
          type: 'task:event',
          timestamp: '2026-10-07T10:10:05.000Z',
          taskId: TASK,
          executionId: 'e-reply-1',
          seq: 1,
          data: { event: { kind: 'text', text: 'dropping the column' } },
        }),
      );
      expect(within(output).getByTestId('transcript-entry-1').textContent).toBe(
        'dropping the column',
      );
      // The halted run's own output is still above it, in the same view.
      expect(
        within(within(row).getByTestId('transcript-e-halted')).getByTestId('transcript-entry-1')
          .textContent,
      ).toBe('asked');
    }, 20_000);

    it('shows the daemon’s refusal under the box and keeps the text', async () => {
      const daemon = haltedDaemon();
      const refusal = 'Execution e-halted stored no session ID, so there is no session to reply to';
      daemon.resolve = { refuse: refusal };
      await renderLiveApp(daemon, { initialTab: 'queue' });
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await openOutput('e-halted');

      fireEvent.change(await screen.findByTestId('run-reply-input'), {
        target: { value: 'Drop it.' },
      });
      fireEvent.click(screen.getByTestId('run-reply-send'));
      expect((await screen.findByTestId('run-reply-error')).textContent).toBe(refusal);
      expect(field().value).toBe('Drop it.');
      expect(daemon.bodies['POST /api/projects/p1/run/resolve']).toHaveLength(1);
    });

    it('keeps the text when the daemon does not answer the send', async () => {
      const daemon = haltedDaemon();
      await renderLiveApp(daemon, { initialTab: 'queue' });
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      await openOutput('e-halted');

      fireEvent.change(await screen.findByTestId('run-reply-input'), {
        target: { value: 'Drop it.' },
      });
      daemon.down = true;
      fireEvent.click(screen.getByTestId('run-reply-send'));
      expect((await screen.findByTestId('run-reply-error')).textContent).toBe(
        'Resolve request failed: Failed to fetch',
      );
      expect(field().value).toBe('Drop it.');
    });
  });
});
