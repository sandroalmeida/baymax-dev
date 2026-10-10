// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { RunDetailsView, type ExecutionView } from '../ui/src/components/RunDetailsView.js';
import {
  TRANSCRIPT_CATCH_UP_PAGE_SIZE,
  TRANSCRIPT_PAGE_SIZE,
  TranscriptView,
  toolInputText,
  transcriptLineOf,
  type TranscriptViewProps,
} from '../ui/src/components/TranscriptView.js';
import { MAX_TERMINAL_FRAMES, TerminalSocketManager } from '../ui/src/hooks/useTerminalSocket.js';
import type { TerminalFrame, TranscriptEvent, TranscriptLine } from '../ui/src/types/websocket.js';
import {
  FakeWebSocket,
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
  type FakeDaemon,
} from './helpers/fakeDaemon.js';

const TASK = 'M4.2·1';
const RUN = 'e-run';
const TS = '2026-10-06T10:00:00.000Z';
const LABEL = 'the refine run started 2026-10-06T10:00:00.000Z';

const eventLine = (seq: number, event: TranscriptEvent): TranscriptLine => ({
  seq,
  ts: TS,
  stream: 'event',
  event,
});
const text = (seq: number, words = `line ${seq}`): TranscriptLine =>
  eventLine(seq, { kind: 'text', text: words, raw: { type: 'text', text: words } });
const texts = (from: number, to: number): TranscriptLine[] =>
  Array.from({ length: to - from + 1 }, (_, index) => text(from + index));

/** The socket frame the daemon sends for a transcript line, right after it has saved it. */
function frameOf(line: TranscriptLine, executionId = RUN): TerminalFrame {
  const base = { timestamp: line.ts, taskId: TASK, executionId, seq: line.seq };
  if (line.stream === 'event') return { ...base, type: 'task:event', data: { event: line.event } };
  return {
    ...base,
    type: line.stream === 'stdout' ? 'task:stdout' : 'task:stderr',
    chunk: line.chunk,
    data: { chunk: line.chunk },
  };
}

function execution(
  overrides: Partial<ExecutionView> & { id: string },
): ExecutionView & { projectId: string; taskId: string } {
  return {
    projectId: 'p1',
    taskId: TASK,
    phase: 'refine',
    harness: 'claude',
    model: 'claude-opus-5-5',
    effort: null,
    command: 'claude',
    args: ['-p', '/refine-report docs/tasks/a.html'],
    cwd: '/repo/p1',
    env: {},
    state: 'finished',
    startedAt: TS,
    endedAt: '2026-10-06T10:02:03.000Z',
    durationMs: 123_000,
    exitCode: 0,
    signal: null,
    timedOut: false,
    haltReason: null,
    sessionId: 's-1',
    tokens: null,
    ...overrides,
  };
}

const transcriptCalls = (daemon: FakeDaemon) =>
  daemon.calls.filter((call) => call.includes('/transcript'));

/** The sequence numbers of the readable entries, in the order they are on the page. */
const shownSeqs = () =>
  Array.from(
    screen.getByTestId('transcript-entries').querySelectorAll('[data-testid^="transcript-entry-"]'),
  ).map((element) =>
    Number(element.getAttribute('data-testid')!.slice('transcript-entry-'.length)),
  );

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const managers: TerminalSocketManager[] = [];

/** The view on a connected socket, as the run details page gives it the app's. */
function mount(props: Partial<TranscriptViewProps> = {}) {
  const manager = new TerminalSocketManager({
    WebSocketClass: FakeWebSocket as unknown as typeof WebSocket,
    jitter: false,
    initialBackoffMs: 10,
  });
  managers.push(manager);
  manager.connect();
  FakeWebSocket.latest()!.open();
  const element = (extra: Partial<TranscriptViewProps> = {}) => (
    <TranscriptView
      executionId={RUN}
      running
      label={LABEL}
      socket={manager}
      {...props}
      {...extra}
    />
  );
  const view = render(element());
  return {
    manager,
    view,
    rerender: (extra: Partial<TranscriptViewProps>) => view.rerender(element(extra)),
    push: (frame: TerminalFrame) =>
      act(() => FakeWebSocket.latest()!.push(frame as unknown as Record<string, unknown>)),
  };
}

const settle = (ms = 30) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  resetFakeDaemon();
});

describe('transcript view (M8.2·2)', () => {
  describe('which socket frames are transcript lines', () => {
    it('takes an event or output frame of this execution that has a sequence number', () => {
      const event: TranscriptEvent = { kind: 'text', text: 'hi', raw: {} };
      expect(
        transcriptLineOf(
          { type: 'task:event', timestamp: TS, executionId: RUN, seq: 3, data: { event } },
          RUN,
        ),
      ).toEqual({ seq: 3, ts: TS, stream: 'event', event });
      expect(
        transcriptLineOf(
          { type: 'task:stderr', timestamp: TS, executionId: RUN, seq: 4, chunk: 'oops\n' },
          RUN,
        ),
      ).toEqual({ seq: 4, ts: TS, stream: 'stderr', chunk: 'oops\n' });
      expect(
        transcriptLineOf(
          { type: 'task:stdout', timestamp: TS, executionId: RUN, seq: 5, data: { chunk: 'a' } },
          RUN,
        ),
      ).toEqual({ seq: 5, ts: TS, stream: 'stdout', chunk: 'a' });
    });

    it('takes nothing else', () => {
      const event: TranscriptEvent = { kind: 'text', text: 'hi', raw: {} };
      const frame = { type: 'task:event', timestamp: TS, executionId: RUN, data: { event } };
      // Another execution's line.
      expect(transcriptLineOf({ ...frame, seq: 1 }, 'e-other')).toBeNull();
      // No sequence number: the readable text of an event-mode run, which repeats its events.
      expect(
        transcriptLineOf(
          { type: 'task:stdout', timestamp: TS, executionId: RUN, chunk: 'hi\n' },
          RUN,
        ),
      ).toBeNull();
      expect(transcriptLineOf({ ...frame, seq: 0 }, RUN)).toBeNull();
      expect(transcriptLineOf({ ...frame, seq: 1.5 }, RUN)).toBeNull();
      // A frame about the run, not a line of its output.
      expect(
        transcriptLineOf(
          { type: 'task:stage_complete', timestamp: TS, executionId: RUN, seq: 1 },
          RUN,
        ),
      ).toBeNull();
      expect(
        transcriptLineOf({ type: 'task:event', timestamp: TS, executionId: RUN, seq: 1 }, RUN),
      ).toBeNull();
    });

    it('writes a tool input in full', () => {
      expect(toolInputText('ls -la')).toBe('ls -la');
      expect(toolInputText({ command: 'ls', deep: { a: [1, 2] } })).toBe(
        JSON.stringify({ command: 'ls', deep: { a: [1, 2] } }, null, 2),
      );
      expect(toolInputText(undefined)).toBe('');
      expect(toolInputText(null)).toBe('');
    });
  });

  describe('a live phase', () => {
    it('renders saved and live text deltas inline while keeping complete messages as blocks', async () => {
      const delta = (seq: number, fragment: string) =>
        eventLine(seq, {
          kind: 'text',
          text: fragment,
          delta: true,
          raw: { event: 'step_update', step_update: { text_delta: fragment } },
        });
      installFakeDaemon({
        transcripts: { [RUN]: [text(1, 'Previous message'), delta(2, 'Anti')] },
      });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-2');
      push(frameOf(delta(3, 'gravity')));
      push(frameOf(delta(4, '\n')));
      expect(screen.getByTestId('transcript-entry-1').tagName).toBe('DIV');
      expect([2, 3, 4].map((seq) => screen.getByTestId(`transcript-entry-${seq}`).tagName)).toEqual(
        ['SPAN', 'SPAN', 'SPAN'],
      );
      expect(
        [2, 3, 4].map((seq) => screen.getByTestId(`transcript-entry-${seq}`).textContent).join(''),
      ).toBe('Antigravity\n');
      fireEvent.click(screen.getByRole('button', { name: /raw/i }));
      expect(screen.getByTestId('transcript-entries').textContent).toContain('step_update');
    });
    it('shows each frame as it arrives through the app’s socket, without a further request', async () => {
      const running = execution({ id: RUN, state: 'running', endedAt: null, durationMs: null });
      const daemon = installFakeDaemon({
        items: stagedItems(1),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: TASK },
        executions: [running],
        transcripts: { [RUN]: texts(1, 2) },
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      const socket = FakeWebSocket.latest()!;
      act(() => socket.open());
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      fireEvent.click(await screen.findByTestId(`run-output-toggle-${RUN}`));
      await screen.findByTestId('transcript-entry-2');
      await settle();
      const asked = transcriptCalls(daemon).length;

      act(() => socket.push(frameOf(text(3, 'third')) as unknown as Record<string, unknown>));
      expect(screen.getByTestId('transcript-entry-3').textContent).toBe('third');
      act(() => {
        // Not lines of this transcript: another execution's, and readable text with no number.
        socket.push(frameOf(text(4, 'other'), 'e-other') as unknown as Record<string, unknown>);
        socket.push({
          type: 'task:stdout',
          timestamp: TS,
          taskId: TASK,
          executionId: RUN,
          chunk: 'third\n',
        });
        socket.push(frameOf(text(4, 'fourth')) as unknown as Record<string, unknown>);
      });
      expect(screen.getByTestId('transcript-entry-4').textContent).toBe('fourth');
      expect(shownSeqs()).toEqual([1, 2, 3, 4]);
      expect(screen.getByTestId('transcript-status').textContent).toBe('4 lines · live');
      await settle();
      expect(transcriptCalls(daemon).length).toBe(asked);
    });
  });

  describe('opening the transcript of a running execution', () => {
    it('reads every saved page, then goes on with the socket: each line once, in order', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 4500) } });
      const { push } = mount();
      await waitFor(() => expect(shownSeqs().length).toBe(4500), { timeout: 10_000 });
      expect(shownSeqs()).toEqual(range(1, 4500));
      expect(transcriptCalls(daemon)).toEqual(
        [0, 2000, 4000].map(
          (after) =>
            `GET /api/executions/${RUN}/transcript?after=${after}&limit=${TRANSCRIPT_CATCH_UP_PAGE_SIZE}`,
        ),
      );
      expect(screen.getByTestId('transcript-status').textContent).toBe('4,500 lines · live');
      expect(screen.queryByTestId('transcript-load-more')).toBeNull();

      push(frameOf(text(4501)));
      expect(shownSeqs()).toEqual(range(1, 4501));
      // More than the socket hook keeps: its cap is not this view's.
      expect(shownSeqs().length).toBeGreaterThan(MAX_TERMINAL_FRAMES);
      await settle();
      expect(transcriptCalls(daemon).length).toBe(3);
    }, 30_000);

    it('holds a frame that arrives while the page is loading, and shows it once after the page', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      daemon.hold(`/api/executions/${RUN}/transcript`);
      const { push } = mount();
      // Line 3 is saved and sent after the daemon read the page, before the page arrives.
      push(frameOf(text(3)));
      expect(shownSeqs()).toEqual([]);
      daemon.release(`/api/executions/${RUN}/transcript`);
      await screen.findByTestId('transcript-entry-3');
      expect(shownSeqs()).toEqual([1, 2, 3]);
      await settle();
      expect(shownSeqs()).toEqual([1, 2, 3]);
    });

    it('shows a line once when both the page and a frame bring it', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      daemon.hold(`/api/executions/${RUN}/transcript`);
      const { push } = mount();
      // Line 1 arrives as a frame first; the page that follows holds it too.
      push(frameOf(text(1)));
      expect(shownSeqs()).toEqual([1]);
      daemon.release(`/api/executions/${RUN}/transcript`);
      await screen.findByTestId('transcript-entry-2');
      expect(shownSeqs()).toEqual([1, 2]);
    });

    it('drops a frame that repeats a line already shown', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 3) } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-3');
      await settle();
      const asked = transcriptCalls(daemon).length;
      push(frameOf(text(2, 'again')));
      push(frameOf(text(3, 'again')));
      expect(shownSeqs()).toEqual([1, 2, 3]);
      expect(screen.getByTestId('transcript-entry-2').textContent).toBe('line 2');
      await settle();
      expect(transcriptCalls(daemon).length).toBe(asked);
    });

    it('fills the gap from the API when a frame skips ahead', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-2');
      await settle();
      // Lines 3 to 5 are saved; only the frame of line 5 reaches the page.
      daemon.transcripts[RUN] = texts(1, 5);
      const before = transcriptCalls(daemon).length;
      push(frameOf(text(5)));
      // Not shown ahead of the lines before it.
      expect(shownSeqs()).toEqual([1, 2]);
      await screen.findByTestId('transcript-entry-5');
      expect(shownSeqs()).toEqual([1, 2, 3, 4, 5]);
      expect(transcriptCalls(daemon)[before]).toBe(
        `GET /api/executions/${RUN}/transcript?after=2&limit=${TRANSCRIPT_CATCH_UP_PAGE_SIZE}`,
      );
    });

    it('reads again when a frame skipped ahead while a page was on its way', async () => {
      const path = `/api/executions/${RUN}/transcript`;
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      daemon.hold(path);
      const { push } = mount();
      // The daemon reads the page (lines 1 and 2), then saves 3 to 5; only frame 5 arrives.
      push(frameOf(text(5)));
      daemon.release(path);
      daemon.hold(path);
      await screen.findByTestId('transcript-entry-2');
      // The page was too early for lines 3 and 4, so frame 5 waits for one more read.
      expect(shownSeqs()).toEqual([1, 2]);
      daemon.transcripts[RUN] = texts(1, 5);
      daemon.release(path);
      await screen.findByTestId('transcript-entry-5');
      expect(shownSeqs()).toEqual([1, 2, 3, 4, 5]);
      expect(transcriptCalls(daemon).length).toBe(2);
    });

    it('reads the next page by itself while catching up, and offers no Load more', async () => {
      const path = `/api/executions/${RUN}/transcript`;
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2500) } });
      daemon.hold(path);
      mount();
      daemon.release(path);
      daemon.hold(path);
      await waitFor(() => expect(shownSeqs().length).toBe(2000), { timeout: 10_000 });
      expect(screen.getByTestId('transcript-status').textContent).toBe(
        '2,000 lines · live · more to load · loading…',
      );
      expect(screen.queryByTestId('transcript-load-more')).toBeNull();
      daemon.release(path);
      await waitFor(() => expect(shownSeqs().length).toBe(2500), { timeout: 10_000 });
      expect(screen.getByTestId('transcript-status').textContent).toBe('2,500 lines · live');
    }, 20_000);

    it('keeps a frame held while a catch-up of several pages is under way', async () => {
      const path = `/api/executions/${RUN}/transcript`;
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 4501) } });
      daemon.hold(path);
      const { push } = mount();
      // The last line arrives as a frame while the first of three pages is on its way.
      push(frameOf(text(4501)));
      daemon.release(path);
      await waitFor(() => expect(shownSeqs().length).toBe(4501), { timeout: 10_000 });
      expect(shownSeqs()).toEqual(range(1, 4501));
      await settle();
      expect(transcriptCalls(daemon)).toEqual(
        [0, 2000, 4000].map(
          (after) =>
            `GET /api/executions/${RUN}/transcript?after=${after}&limit=${TRANSCRIPT_CATCH_UP_PAGE_SIZE}`,
        ),
      );
      expect(screen.getByTestId('transcript-status').textContent).toBe('4,501 lines · live');
    }, 30_000);

    it('shows a held frame after a read that brings nothing, and goes on from it', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-2');
      await settle();
      const before = transcriptCalls(daemon).length;
      // The transcript holds neither line 3 nor line 4 (the file is gone, say): only the frame.
      push(frameOf(text(4)));
      expect(shownSeqs()).toEqual([1, 2]);
      await screen.findByTestId('transcript-entry-4');
      expect(shownSeqs()).toEqual([1, 2, 4]);
      await settle();
      expect(transcriptCalls(daemon).length).toBe(before + 1);
      // The view goes on from line 4: the next frame needs no request.
      push(frameOf(text(5)));
      expect(shownSeqs()).toEqual([1, 2, 4, 5]);
      await settle();
      expect(transcriptCalls(daemon).length).toBe(before + 1);
    });

    it('goes on past a line the transcript skipped, after asking for it', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-2');
      await settle();
      const before = transcriptCalls(daemon).length;
      // Line 3 was never saved (a line cut off is skipped by the reader); line 4 was.
      daemon.transcripts[RUN] = [...texts(1, 2), text(4)];
      push(frameOf(text(4)));
      await screen.findByTestId('transcript-entry-4');
      expect(shownSeqs()).toEqual([1, 2, 4]);
      await settle();
      // It asked, and did not go on asking.
      expect(transcriptCalls(daemon).length).toBe(before + 1);
    });

    it('reads from the API when the socket connects again', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      mount();
      await screen.findByTestId('transcript-entry-2');
      await settle();
      const first = FakeWebSocket.latest()!;
      act(() => first.drop());
      // Saved while the socket was down: no frame brings these.
      daemon.transcripts[RUN] = texts(1, 4);
      await waitFor(() => expect(FakeWebSocket.latest()).not.toBe(first));
      expect(shownSeqs()).toEqual([1, 2]);
      act(() => FakeWebSocket.latest()!.open());
      await screen.findByTestId('transcript-entry-4');
      expect(shownSeqs()).toEqual([1, 2, 3, 4]);
    });

    it('reads once more when the run ends, for lines no frame brought', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      const { rerender } = mount();
      await screen.findByTestId('transcript-entry-2');
      await settle();
      const before = transcriptCalls(daemon).length;
      daemon.transcripts[RUN] = texts(1, 3);
      rerender({ running: false });
      await screen.findByTestId('transcript-entry-3');
      expect(transcriptCalls(daemon).length).toBe(before + 1);
      expect(screen.getByTestId('transcript-status').textContent).toBe('3 lines');
    });

    it('says a running execution has no output yet', async () => {
      installFakeDaemon({ transcripts: {} });
      mount();
      expect((await screen.findByTestId('transcript-empty')).textContent).toBe('No output yet.');
    });
  });

  describe('the transcript of a run that has ended', () => {
    it('reads in full from the API, a page at a time on demand, with no socket', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 1200) } });
      render(<TranscriptView executionId={RUN} running={false} label={LABEL} />);
      await waitFor(() => expect(shownSeqs().length).toBe(TRANSCRIPT_PAGE_SIZE));
      expect(screen.getByTestId('transcript-status').textContent).toBe('500 lines · more to load');
      await settle();
      // Nothing more is read until it is asked for.
      expect(transcriptCalls(daemon).length).toBe(1);

      fireEvent.click(screen.getByTestId('transcript-load-more'));
      await waitFor(() => expect(shownSeqs().length).toBe(1000));
      await settle();
      expect(transcriptCalls(daemon).length).toBe(2);
      fireEvent.click(screen.getByTestId('transcript-load-more'));
      await waitFor(() => expect(shownSeqs().length).toBe(1200));

      expect(shownSeqs()).toEqual(range(1, 1200));
      expect(shownSeqs().length).toBeGreaterThan(MAX_TERMINAL_FRAMES);
      expect(screen.queryByTestId('transcript-load-more')).toBeNull();
      expect(screen.getByTestId('transcript-status').textContent).toBe('1,200 lines');
      expect(transcriptCalls(daemon)).toEqual(
        [0, 500, 1000].map(
          (after) =>
            `GET /api/executions/${RUN}/transcript?after=${after}&limit=${TRANSCRIPT_PAGE_SIZE}`,
        ),
      );
    }, 20_000);

    it('says nothing was saved for a run with no transcript', async () => {
      installFakeDaemon({ transcripts: {} });
      render(<TranscriptView executionId={RUN} running={false} label={LABEL} />);
      expect((await screen.findByTestId('transcript-empty')).textContent).toBe(
        'No output was saved for this run.',
      );
      expect(screen.queryByTestId('transcript-load-more')).toBeNull();
    });

    it('says it is loading until the first page arrives', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 1) } });
      daemon.hold(`/api/executions/${RUN}/transcript`);
      render(<TranscriptView executionId={RUN} running={false} label={LABEL} />);
      expect(screen.getByTestId('transcript-status').textContent).toBe('Loading output…');
      expect(screen.queryByTestId('transcript-empty')).toBeNull();
      daemon.release(`/api/executions/${RUN}/transcript`);
      await screen.findByTestId('transcript-entry-1');
      expect(screen.getByTestId('transcript-status').textContent).toBe('1 line');
    });
  });

  describe('entries', () => {
    const LINES: TranscriptLine[] = [
      eventLine(1, { kind: 'session', sessionId: 's-42', raw: { type: 'system' } }),
      text(2, 'I will list the files.'),
      eventLine(3, {
        kind: 'tool_call',
        id: 't1',
        name: 'Bash',
        input: { command: 'ls -la', description: 'List files' },
        raw: { type: 'tool_use' },
      }),
      eventLine(4, {
        kind: 'tool_result',
        id: 't1',
        output: 'a.txt\nb.txt\n',
        isError: false,
        raw: { type: 'tool_result' },
      }),
      eventLine(5, {
        kind: 'tool_result',
        id: 't2',
        output: 'No such file',
        isError: true,
        raw: { type: 'tool_result' },
      }),
      eventLine(6, { kind: 'error', message: 'rate limited', raw: { type: 'result' } }),
      eventLine(7, { kind: 'unknown', raw: { type: 'rate_limit_event', left: 3 } }),
      eventLine(8, { kind: 'raw_text', text: 'Reading additional input from stdin...\n' }),
      { seq: 9, ts: TS, stream: 'stdout', chunk: 'half a li' },
      { seq: 10, ts: TS, stream: 'stderr', chunk: 'warning: slow\n' },
      eventLine(11, {
        kind: 'turn_completed',
        usage: {
          inputTokens: 5935,
          cachedInputTokens: 31744,
          cacheWriteTokens: 1200,
          outputTokens: 56,
        },
        raw: { type: 'result' },
      }),
      eventLine(12, { kind: 'turn_completed', raw: { type: 'turn.completed' } }),
    ];

    const open = async () => {
      installFakeDaemon({ transcripts: { [RUN]: LINES } });
      render(<TranscriptView executionId={RUN} running={false} label={LABEL} />);
      await screen.findByTestId('transcript-entry-12');
    };
    const kind = (seq: number) =>
      screen.getByTestId(`transcript-entry-${seq}`).getAttribute('data-kind');

    it('shows text, tool calls, tool results and errors as distinct entries', async () => {
      await open();
      // The unknown event has no readable entry.
      expect(shownSeqs()).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12]);
      expect(range(1, 6).map(kind)).toEqual([
        'session',
        'text',
        'tool_call',
        'tool_result',
        'tool_result',
        'error',
      ]);
      expect(screen.getByTestId('transcript-entry-1').textContent).toBe('Session s-42');
      expect(screen.getByTestId('transcript-entry-2').textContent).toBe('I will list the files.');
      const call = screen.getByTestId('transcript-entry-3');
      expect(call.querySelector('.transcript-tool-name')!.textContent).toBe('→ Bash');
      // The whole input, not the one-line summary the console prints.
      expect(call.querySelector('pre')!.textContent).toBe(
        JSON.stringify({ command: 'ls -la', description: 'List files' }, null, 2),
      );
      expect(screen.getByTestId('transcript-entry-6').textContent).toBe('error: rate limited');
      expect(screen.getByTestId('transcript-entry-8').textContent).toBe(
        'Reading additional input from stdin...\n',
      );
      expect(kind(9)).toBe('stdout');
      expect(screen.getByTestId('transcript-entry-9').textContent).toBe('half a li');
      expect(kind(10)).toBe('stderr');
      expect(screen.getByTestId('transcript-entry-10').className).toContain(
        'transcript-chunk--stderr',
      );
      expect(screen.getByTestId('transcript-entry-11').textContent).toBe(
        'Turn completed · 5,935 in · 31,744 cached · 1,200 cache write · 56 out',
      );
      expect(screen.getByTestId('transcript-entry-12').textContent).toBe('Turn completed');
    });

    it('keeps a tool result collapsed until it is opened, and marks a failed one', async () => {
      await open();
      expect(screen.queryByTestId('transcript-result-4')).toBeNull();
      expect(screen.getByTestId('transcript-entries').textContent).not.toContain('a.txt');
      const toggle = screen.getByTestId('transcript-result-toggle-4');
      expect(toggle.textContent).toBe('Tool result · 2 lines');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(toggle);
      expect(screen.getByTestId('transcript-result-4').textContent).toBe('a.txt\nb.txt\n');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      // Opening one result opens that one only.
      expect(screen.queryByTestId('transcript-result-5')).toBeNull();
      fireEvent.click(toggle);
      expect(screen.queryByTestId('transcript-result-4')).toBeNull();

      const failed = screen.getByTestId('transcript-result-toggle-5');
      expect(failed.textContent).toBe('Tool result (failed) · 1 line');
      expect(screen.getByTestId('transcript-entry-5').className).toContain(
        'transcript-entry--failed',
      );
      expect(screen.getByTestId('transcript-entry-4').className).not.toContain(
        'transcript-entry--failed',
      );
    });

    it('shows the saved lines when Raw is on, and the entries again when it is off', async () => {
      await open();
      const toggle = screen.getByTestId('transcript-raw-toggle');
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(screen.queryByTestId('transcript-raw-1')).toBeNull();

      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      expect(shownSeqs()).toEqual([]);
      // Every line, the unknown one included, exactly as the transcript holds it.
      for (const line of LINES) {
        expect(screen.getByTestId(`transcript-raw-${line.seq}`).textContent).toBe(
          JSON.stringify(line),
        );
      }
      expect(screen.getByTestId('transcript-raw-7').textContent).toContain('rate_limit_event');

      fireEvent.click(toggle);
      expect(screen.queryByTestId('transcript-raw-1')).toBeNull();
      expect(shownSeqs()).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12]);
    });

    it('shows text that looks like HTML as text', async () => {
      const markup =
        '<img src=x onerror="window.pwned=1"><b>bold</b><script>window.pwned=1</script>';
      installFakeDaemon({
        transcripts: {
          [RUN]: [
            text(1, markup),
            eventLine(2, { kind: 'tool_call', name: markup, input: markup, raw: {} }),
            eventLine(3, { kind: 'tool_result', output: markup, isError: false, raw: {} }),
            eventLine(4, { kind: 'error', message: markup, raw: {} }),
            { seq: 5, ts: TS, stream: 'stdout', chunk: markup },
          ],
        },
      });
      render(<TranscriptView executionId={RUN} running={false} label={LABEL} />);
      await screen.findByTestId('transcript-entry-5');
      fireEvent.click(screen.getByTestId('transcript-result-toggle-3'));
      const entries = screen.getByTestId('transcript-entries');
      expect(screen.getByTestId('transcript-entry-1').textContent).toBe(markup);
      expect(screen.getByTestId('transcript-result-3').textContent).toBe(markup);
      expect(screen.getByTestId('transcript-entry-5').textContent).toBe(markup);
      expect(entries.querySelectorAll('img, b, script').length).toBe(0);
      fireEvent.click(screen.getByTestId('transcript-raw-toggle'));
      expect(entries.querySelectorAll('img, b, script').length).toBe(0);
      expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
    });
  });

  describe('following new output', () => {
    const ENTRY_PX = 100;
    const RESULT_PX = 300;
    const VISIBLE_PX = 200;

    /**
     * Gives the scroll area a size, which the test environment does not lay out. As in a browser,
     * the height comes from what is drawn (each entry 100 px, an opened tool result 300 px more)
     * and the scroll position cannot pass the end.
     */
    function layout(element: HTMLElement) {
      let top = 0;
      const height = () =>
        element.querySelectorAll('[data-testid^="transcript-entry-"]').length * ENTRY_PX +
        element.querySelectorAll('pre[data-testid^="transcript-result-"]').length * RESULT_PX;
      Object.defineProperty(element, 'scrollHeight', { configurable: true, get: height });
      Object.defineProperty(element, 'clientHeight', {
        configurable: true,
        get: () => VISIBLE_PX,
      });
      Object.defineProperty(element, 'scrollTop', {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.max(0, Math.min(value, height() - VISIBLE_PX));
        },
      });
    }

    /** The scroll position that is the end, for the entries drawn now. */
    const end = (scroller: HTMLElement) => scroller.scrollHeight - VISIBLE_PX;

    /** The scroll area laid out, with the reader at the end, where a browser leaves a live view. */
    function laidOut(): HTMLElement {
      const scroller = screen.getByTestId('transcript-entries');
      layout(scroller);
      scroller.scrollTop = scroller.scrollHeight;
      fireEvent.scroll(scroller);
      return scroller;
    }

    const result = (seq: number): TranscriptLine =>
      eventLine(seq, { kind: 'tool_result', output: 'a\nb\n', isError: false, raw: {} });

    it('stays at the end until the reader scrolls up, and Jump to end starts it again', async () => {
      installFakeDaemon({ transcripts: { [RUN]: texts(1, 10) } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-10');
      const scroller = laidOut();
      expect(scroller.scrollTop).toBe(800);

      push(frameOf(text(11)));
      expect(scroller.scrollTop).toBe(900);
      expect(screen.queryByTestId('transcript-jump')).toBeNull();

      // The reader scrolls up.
      scroller.scrollTop = 300;
      fireEvent.scroll(scroller);
      expect(screen.getByTestId('transcript-jump')).toBeTruthy();
      push(frameOf(text(12)));
      expect(scroller.scrollTop).toBe(300);
      expect(screen.getByTestId('transcript-jump')).toBeTruthy();

      fireEvent.click(screen.getByTestId('transcript-jump'));
      expect(scroller.scrollTop).toBe(1000);
      expect(screen.queryByTestId('transcript-jump')).toBeNull();
      push(frameOf(text(13)));
      expect(scroller.scrollTop).toBe(1100);
      expect(scroller.scrollTop).toBe(end(scroller));
    });

    it('does not pull the reader back when a line arrives in the same moment as the scroll', async () => {
      installFakeDaemon({ transcripts: { [RUN]: texts(1, 10) } });
      mount();
      await screen.findByTestId('transcript-entry-10');
      const scroller = laidOut();
      act(() => {
        scroller.scrollTop = 300;
        fireEvent.scroll(scroller);
        FakeWebSocket.latest()!.push(frameOf(text(11)) as unknown as Record<string, unknown>);
      });
      expect(screen.getByTestId('transcript-entry-11')).toBeTruthy();
      expect(scroller.scrollTop).toBe(300);
    });

    it('starts following again when the reader scrolls back to the end', async () => {
      installFakeDaemon({ transcripts: { [RUN]: texts(1, 10) } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-10');
      const scroller = laidOut();
      scroller.scrollTop = 100;
      fireEvent.scroll(scroller);
      expect(screen.getByTestId('transcript-jump')).toBeTruthy();

      scroller.scrollTop = 800;
      fireEvent.scroll(scroller);
      expect(screen.queryByTestId('transcript-jump')).toBeNull();
      push(frameOf(text(11)));
      expect(scroller.scrollTop).toBe(900);
    });

    it('leaves a reader who opened a tool result where they are when the next line arrives', async () => {
      installFakeDaemon({ transcripts: { [RUN]: [...texts(1, 9), result(10)] } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-10');
      const scroller = laidOut();
      expect(scroller.scrollTop).toBe(800);

      // The content gets longer under the reader: no scroll event, and no draw of the view.
      fireEvent.click(screen.getByTestId('transcript-result-toggle-10'));
      expect(scroller.scrollHeight).toBe(1300);
      expect(scroller.scrollTop).toBe(800);

      push(frameOf(text(11)));
      expect(screen.getByTestId('transcript-entry-11')).toBeTruthy();
      expect(scroller.scrollTop).toBe(800);
      expect(screen.getByTestId('transcript-jump')).toBeTruthy();
      push(frameOf(text(12)));
      expect(scroller.scrollTop).toBe(800);

      fireEvent.click(screen.getByTestId('transcript-jump'));
      expect(scroller.scrollTop).toBe(end(scroller));
      expect(screen.queryByTestId('transcript-jump')).toBeNull();
      push(frameOf(text(13)));
      expect(scroller.scrollTop).toBe(end(scroller));
      expect(scroller.scrollTop).toBe(1400);
    });

    it('leaves that reader where they are when the view is drawn again with no new line', async () => {
      installFakeDaemon({ transcripts: { [RUN]: [...texts(1, 9), result(10)] } });
      const { rerender } = mount();
      await screen.findByTestId('transcript-entry-10');
      await settle();
      const scroller = laidOut();
      fireEvent.click(screen.getByTestId('transcript-result-toggle-10'));
      expect(screen.queryByTestId('transcript-jump')).toBeNull();

      // The run details page draws its rows again every time it refreshes the list.
      rerender({});
      expect(scroller.scrollTop).toBe(800);
      expect(screen.getByTestId('transcript-jump')).toBeTruthy();
    });

    it('leaves that reader where they are when the next lines come as a page', async () => {
      const path = `/api/executions/${RUN}/transcript`;
      const daemon = installFakeDaemon({ transcripts: { [RUN]: [...texts(1, 9), result(10)] } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-10');
      await settle();
      const scroller = laidOut();

      // A frame skips ahead, and the reader opens the result while the lines between are read.
      daemon.transcripts[RUN] = [...texts(1, 9), result(10), ...texts(11, 13)];
      daemon.hold(path);
      push(frameOf(text(13)));
      fireEvent.click(screen.getByTestId('transcript-result-toggle-10'));
      expect(scroller.scrollTop).toBe(800);
      daemon.release(path);
      await screen.findByTestId('transcript-entry-13');
      expect(scroller.scrollTop).toBe(800);
      expect(screen.getByTestId('transcript-jump')).toBeTruthy();
    });

    it('leaves the reader where they are when a page of an ended run is added', async () => {
      installFakeDaemon({ transcripts: { [RUN]: texts(1, 700) } });
      render(<TranscriptView executionId={RUN} running={false} label={LABEL} />);
      await waitFor(() => expect(shownSeqs().length).toBe(500));
      const scroller = laidOut();
      expect(scroller.scrollTop).toBe(49_800);
      expect(screen.queryByTestId('transcript-jump')).toBeNull();

      // The content gets longer when the page is drawn, not before.
      fireEvent.click(screen.getByTestId('transcript-load-more'));
      await waitFor(() => expect(shownSeqs().length).toBe(700));
      expect(scroller.scrollHeight).toBe(70_000);
      expect(scroller.scrollTop).toBe(49_800);
      expect(screen.getByTestId('transcript-jump')).toBeTruthy();
    });
  });

  describe('when a read fails', () => {
    it('says what the daemon answered, and reads again when asked', async () => {
      const daemon = installFakeDaemon({
        transcripts: { [RUN]: texts(1, 2) },
        transcriptError: { status: 500, message: 'transcript directory is gone' },
      });
      render(<TranscriptView executionId={RUN} running={false} label={LABEL} />);
      const alert = await screen.findByTestId('transcript-error');
      expect(alert.getAttribute('role')).toBe('alert');
      expect(alert.textContent).toContain(
        'The daemon answered with an error: transcript directory is gone.',
      );
      expect(screen.queryByTestId('transcript-empty')).toBeNull();

      daemon.transcriptError = null;
      fireEvent.click(screen.getByTestId('transcript-retry'));
      await screen.findByTestId('transcript-entry-2');
      expect(screen.queryByTestId('transcript-error')).toBeNull();
    });

    it('says the daemon is unreachable, keeps what it shows, and catches up on the next try', async () => {
      const daemon = installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      const { push } = mount();
      await screen.findByTestId('transcript-entry-2');
      await settle();

      daemon.down = true;
      daemon.transcripts[RUN] = texts(1, 5);
      push(frameOf(text(4)));
      expect((await screen.findByTestId('transcript-error')).textContent).toContain(
        'The daemon is unreachable: Failed to fetch.',
      );
      expect(shownSeqs()).toEqual([1, 2]);
      // While the read has failed, frames ahead do not start requests of their own.
      const failedCalls = transcriptCalls(daemon).length;
      push(frameOf(text(5)));
      await settle();
      expect(transcriptCalls(daemon).length).toBe(failedCalls);
      expect(shownSeqs()).toEqual([1, 2]);

      daemon.down = false;
      fireEvent.click(screen.getByTestId('transcript-retry'));
      await screen.findByTestId('transcript-entry-5');
      expect(shownSeqs()).toEqual([1, 2, 3, 4, 5]);
      expect(screen.queryByTestId('transcript-error')).toBeNull();

      // The failure is over: a later frame that skips ahead is filled from the API again.
      daemon.transcripts[RUN] = texts(1, 8);
      push(frameOf(text(8)));
      await screen.findByTestId('transcript-entry-8');
      expect(shownSeqs()).toEqual(range(1, 8));
    });

    it('does not say a transcript is empty beside the error of a failed read', async () => {
      const daemon = installFakeDaemon({ transcripts: {} });
      const { rerender } = mount();
      await screen.findByTestId('transcript-empty');
      daemon.down = true;
      // The run ends, and the read that follows fails.
      rerender({ running: false });
      await screen.findByTestId('transcript-error');
      expect(screen.queryByTestId('transcript-empty')).toBeNull();
    });
  });

  describe('on the run details page', () => {
    const FIRST = execution({ id: 'e-first', phase: 'refine' });
    const SECOND = execution({
      id: 'e-second',
      phase: 'implement',
      startedAt: '2026-10-06T10:05:00.000Z',
    });
    const page = () =>
      render(<RunDetailsView projectId="p1" task={{ id: TASK }} onBack={() => {}} />);

    it('opens a run’s output under its row, one run at a time, and closes it again', async () => {
      installFakeDaemon({
        executions: [SECOND, FIRST],
        transcripts: {
          'e-first': [text(1, 'from refine')],
          'e-second': [text(1, 'from implement')],
        },
      });
      page();
      const first = await screen.findByTestId('run-output-toggle-e-first');
      expect(first.textContent).toBe('Output');
      expect(first.getAttribute('aria-expanded')).toBe('false');
      expect(first.getAttribute('aria-label')).toBe(
        `Show the output of the refine run started ${TS}`,
      );
      expect(screen.queryByTestId('run-output-e-first')).toBeNull();

      fireEvent.click(first);
      const row = screen.getByTestId('run-output-e-first');
      expect(screen.getByTestId('run-row-e-first').nextElementSibling).toBe(row);
      expect((await within(row).findByTestId('transcript-entry-1')).textContent).toBe(
        'from refine',
      );
      expect(first.textContent).toBe('Hide output');
      expect(first.getAttribute('aria-expanded')).toBe('true');
      expect(within(row).getByTestId('transcript-entries').getAttribute('aria-label')).toBe(
        `Output of the refine run started ${TS}`,
      );

      fireEvent.click(screen.getByTestId('run-output-toggle-e-second'));
      expect(screen.queryByTestId('run-output-e-first')).toBeNull();
      const second = screen.getByTestId('run-output-e-second');
      expect((await within(second).findByTestId('transcript-entry-1')).textContent).toBe(
        'from implement',
      );

      fireEvent.click(screen.getByTestId('run-output-toggle-e-second'));
      expect(screen.queryByTestId('run-output-e-second')).toBeNull();
    });

    it('drops the answer for a run whose output was closed before it arrived', async () => {
      const daemon = installFakeDaemon({
        executions: [SECOND, FIRST],
        transcripts: {
          'e-first': [text(1, 'from refine')],
          'e-second': [text(1, 'from implement')],
        },
      });
      daemon.hold('/api/executions/e-first/transcript');
      page();
      fireEvent.click(await screen.findByTestId('run-output-toggle-e-first'));
      fireEvent.click(screen.getByTestId('run-output-toggle-e-second'));
      const second = screen.getByTestId('run-output-e-second');
      await within(second).findByTestId('transcript-entry-1');
      daemon.release('/api/executions/e-first/transcript');
      await settle();
      expect(screen.getByTestId('transcript-entries').textContent).toBe('from implement');
    });

    it('keeps the command view working beside the output', async () => {
      installFakeDaemon({ executions: [FIRST], transcripts: { 'e-first': [text(1)] } });
      page();
      fireEvent.click(await screen.findByTestId('run-toggle-e-first'));
      fireEvent.click(screen.getByTestId('run-output-toggle-e-first'));
      expect(screen.getByTestId('run-command-line-e-first').textContent).toBe(
        "claude -p '/refine-report docs/tasks/a.html'",
      );
      await screen.findByTestId('transcript-entry-1');
      fireEvent.click(screen.getByTestId('run-toggle-e-first'));
      expect(screen.queryByTestId('run-command-e-first')).toBeNull();
      expect(screen.getByTestId('transcript-entry-1')).toBeTruthy();
    });

    it('starts over when the view is given another execution', async () => {
      const daemon = installFakeDaemon({
        transcripts: { 'e-first': texts(1, 3), 'e-second': [text(1, 'only line')] },
      });
      daemon.hold('/api/executions/e-first/transcript');
      const view = render(<TranscriptView executionId="e-first" running={false} label={LABEL} />);
      view.rerender(<TranscriptView executionId="e-second" running={false} label={LABEL} />);
      await screen.findByTestId('transcript-entry-1');
      daemon.release('/api/executions/e-first/transcript');
      await settle();
      expect(shownSeqs()).toEqual([1]);
      expect(screen.getByTestId('transcript-entry-1').textContent).toBe('only line');
    });

    it('does not show the failure of a read for an execution it has left', async () => {
      const daemon = installFakeDaemon({
        transcripts: { 'e-first': texts(1, 3), 'e-second': [text(1, 'only line')] },
      });
      daemon.hold('/api/executions/e-first/transcript');
      const view = render(<TranscriptView executionId="e-first" running={false} label={LABEL} />);
      view.rerender(<TranscriptView executionId="e-second" running={false} label={LABEL} />);
      await screen.findByTestId('transcript-entry-1');
      daemon.transcriptError = { status: 500, message: 'gone' };
      daemon.release('/api/executions/e-first/transcript');
      await settle();
      expect(screen.queryByTestId('transcript-error')).toBeNull();
      expect(shownSeqs()).toEqual([1]);
    });

    it('stops listening to the socket when the output is closed', async () => {
      installFakeDaemon({ transcripts: { [RUN]: texts(1, 2) } });
      const frames = new Set<unknown>();
      const statuses = new Set<unknown>();
      const socket: TranscriptViewProps['socket'] = {
        onFrame(listener) {
          frames.add(listener);
          return () => frames.delete(listener);
        },
        onStatusChange(listener) {
          statuses.add(listener);
          return () => statuses.delete(listener);
        },
      };
      const view = render(
        <TranscriptView executionId={RUN} running label={LABEL} socket={socket} />,
      );
      await screen.findByTestId('transcript-entry-2');
      expect([frames.size, statuses.size]).toEqual([1, 1]);
      view.unmount();
      expect([frames.size, statuses.size]).toEqual([0, 0]);
    });

    it('sends only GET requests and nothing over the socket', async () => {
      const running = execution({ id: RUN, state: 'running', endedAt: null, durationMs: null });
      const daemon = installFakeDaemon({
        items: stagedItems(1),
        run: { ...IDLE_RUN, state: 'running', runId: 'r1', projectId: 'p1', taskId: TASK },
        executions: [running],
        transcripts: { [RUN]: texts(1, 2) },
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      const socket = FakeWebSocket.latest()!;
      act(() => socket.open());
      fireEvent.click(await screen.findByTestId(`open-runs-btn-${TASK}`));
      const sentBefore = socket.sent.length;
      const callsBefore = daemon.calls.length;

      fireEvent.click(await screen.findByTestId(`run-output-toggle-${RUN}`));
      await screen.findByTestId('transcript-entry-2');
      act(() => socket.push(frameOf(text(3)) as unknown as Record<string, unknown>));
      daemon.transcripts[RUN] = texts(1, 6);
      act(() => socket.push(frameOf(text(6)) as unknown as Record<string, unknown>));
      await screen.findByTestId('transcript-entry-6');
      fireEvent.click(screen.getByTestId('transcript-raw-toggle'));
      fireEvent.click(screen.getByTestId('transcript-raw-toggle'));
      fireEvent.click(screen.getByTestId(`run-output-toggle-${RUN}`));

      const calls = daemon.calls.slice(callsBefore);
      expect(calls.some((call) => call.includes('/transcript'))).toBe(true);
      expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
      expect(socket.sent.length).toBe(sentBefore);
      expect(FakeWebSocket.instances.length).toBe(1);
    });
  });
});
