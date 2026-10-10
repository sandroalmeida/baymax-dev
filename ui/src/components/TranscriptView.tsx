import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { daemonAnswer, describeReadFailure } from '../daemonAnswer.js';
import type {
  TerminalFrame,
  TranscriptEvent,
  TranscriptLine,
  TranscriptPage,
  WebSocketConnectionStatus,
} from '../types/websocket.js';

/** Lines asked for at a time when a run that has ended is read on demand. */
export const TRANSCRIPT_PAGE_SIZE = 500;
/** Lines asked for at a time while catching up with a live run: the most the API gives. */
export const TRANSCRIPT_CATCH_UP_PAGE_SIZE = 2000;
/** Entries drawn as one unit, so a new line redraws its own unit and not the whole transcript. */
export const TRANSCRIPT_BLOCK_SIZE = 200;
/** How close to the end, in pixels, still counts as being at the end. */
const END_TOLERANCE_PX = 4;

const isAtEnd = (element: HTMLElement) =>
  element.scrollHeight - element.scrollTop - element.clientHeight <= END_TOLERANCE_PX;

/** The part of the app's socket the view uses: it listens, and sends nothing. */
export interface TranscriptSocket {
  onFrame(listener: (frame: TerminalFrame) => void): () => void;
  onStatusChange(
    listener: (status: WebSocketConnectionStatus, attempts: number) => void,
  ): () => void;
}

export interface TranscriptViewProps {
  executionId: string;
  /** True while the execution is still going: the view then follows the socket. */
  running: boolean;
  socket?: TranscriptSocket;
  /** Names the run for assistive technology, e.g. "the refine run started 2026-10-06T10:00:00Z". */
  label: string;
}

/**
 * The transcript line a socket frame carries, or null when the frame is not a line of this
 * execution's transcript. A frame without a sequence number is not one: the readable text of a
 * Claude or Codex run repeats its events.
 */
export function transcriptLineOf(frame: TerminalFrame, executionId: string): TranscriptLine | null {
  if (frame.executionId !== executionId) return null;
  const seq = frame.seq;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return null;
  if (frame.type === 'task:event') {
    const event = (frame.data as { event?: TranscriptEvent } | undefined)?.event;
    if (!event || typeof event.kind !== 'string') return null;
    return { seq, ts: frame.timestamp, stream: 'event', event };
  }
  if (frame.type === 'task:stdout' || frame.type === 'task:stderr') {
    const chunk = frame.chunk ?? (frame.data as { chunk?: unknown } | undefined)?.chunk;
    if (typeof chunk !== 'string') return null;
    return {
      seq,
      ts: frame.timestamp,
      stream: frame.type === 'task:stdout' ? 'stdout' : 'stderr',
      chunk,
    };
  }
  return null;
}

/** A tool call's input in full: text as it is, anything else as indented JSON. */
export function toolInputText(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  return JSON.stringify(input, null, 2);
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\n+$/, '').split('\n').length;
}

const count = (value: number) => value.toLocaleString('en-US');

function ToolResult({
  seq,
  output,
  isError,
}: {
  seq: number;
  output: string;
  isError: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const lines = countLines(output);
  return (
    <div
      className={`transcript-entry transcript-entry--tool-result${isError ? ' transcript-entry--failed' : ''}`}
      data-testid={`transcript-entry-${seq}`}
      data-kind="tool_result"
    >
      <button
        type="button"
        className="baymax-btn baymax-btn--sm"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        data-testid={`transcript-result-toggle-${seq}`}
      >
        {isError ? 'Tool result (failed)' : 'Tool result'} · {count(lines)}{' '}
        {lines === 1 ? 'line' : 'lines'}
      </button>
      {open && <pre data-testid={`transcript-result-${seq}`}>{output}</pre>}
    </div>
  );
}

/** One transcript line as a readable entry. Everything is text: nothing is inserted as HTML. */
function ReadableEntry({ line }: { line: TranscriptLine }): React.JSX.Element | null {
  const testId = `transcript-entry-${line.seq}`;
  if (line.stream !== 'event') {
    // Output of a harness with no event mode. A chunk can end mid-line, so chunks run on inline.
    if (typeof line.chunk !== 'string') return null;
    return (
      <span
        className={`transcript-chunk transcript-chunk--${line.stream === 'stderr' ? 'stderr' : 'stdout'}`}
        data-testid={testId}
        data-kind={line.stream}
      >
        {line.chunk}
      </span>
    );
  }
  const event = line.event;
  if (!event) return null;
  switch (event.kind) {
    case 'text':
      if (event.delta) {
        return (
          <span
            className="transcript-chunk transcript-chunk--stdout"
            data-testid={testId}
            data-kind="text"
          >
            {event.text}
          </span>
        );
      }
      return (
        <div
          className="transcript-entry transcript-entry--text"
          data-testid={testId}
          data-kind="text"
        >
          {event.text}
        </div>
      );
    case 'tool_call': {
      const input = toolInputText(event.input);
      return (
        <div
          className="transcript-entry transcript-entry--tool-call"
          data-testid={testId}
          data-kind="tool_call"
        >
          <span className="transcript-tool-name">&rarr; {event.name}</span>
          {input && <pre>{input}</pre>}
        </div>
      );
    }
    case 'tool_result':
      return <ToolResult seq={line.seq} output={event.output} isError={event.isError} />;
    case 'error':
      return (
        <div
          className="transcript-entry transcript-entry--error"
          data-testid={testId}
          data-kind="error"
        >
          error: {event.message}
        </div>
      );
    case 'raw_text':
      return (
        <span
          className="transcript-chunk transcript-chunk--stdout"
          data-testid={testId}
          data-kind="raw_text"
        >
          {event.text}
        </span>
      );
    case 'session':
      return (
        <div
          className="transcript-entry transcript-entry--note"
          data-testid={testId}
          data-kind="session"
        >
          Session {event.sessionId}
        </div>
      );
    case 'turn_completed': {
      const usage = event.usage;
      return (
        <div
          className="transcript-entry transcript-entry--note"
          data-testid={testId}
          data-kind="turn_completed"
        >
          Turn completed
          {usage
            ? ` · ${count(usage.inputTokens)} in · ${count(usage.cachedInputTokens)} cached · ${count(usage.cacheWriteTokens)} cache write · ${count(usage.outputTokens)} out`
            : ''}
        </div>
      );
    }
    default:
      // An event this version does not know: the raw view shows it.
      return null;
  }
}

/**
 * A run of consecutive lines. `count` is the unit's length: lines are added to the last unit in
 * place, so the length is what tells a unit that grew from one that did not.
 */
const TranscriptBlock = React.memo(function TranscriptBlock({
  lines,
  raw,
}: {
  lines: TranscriptLine[];
  count: number;
  raw: boolean;
}): React.JSX.Element {
  return (
    <>
      {lines.map((line) =>
        raw ? (
          <pre className="transcript-raw" key={line.seq} data-testid={`transcript-raw-${line.seq}`}>
            {JSON.stringify(line)}
          </pre>
        ) : (
          <ReadableEntry key={line.seq} line={line} />
        ),
      )}
    </>
  );
});

/** What the view holds for one execution. A new execution, or leaving, starts a new one. */
interface TranscriptState {
  blocks: TranscriptLine[][];
  count: number;
  /** The sequence number of the last line shown; 0 before the first. */
  lastSeq: number;
  /** Frames that arrived ahead of the last line shown, until the lines between are read. */
  held: Map<number, TranscriptLine>;
  fetching: boolean;
  /** A read was asked for while one was on its way. */
  again: boolean;
  hasMore: boolean;
  /** At least one page has been answered. */
  loaded: boolean;
  failed: boolean;
}

function emptyState(): TranscriptState {
  return {
    blocks: [],
    count: 0,
    lastSeq: 0,
    held: new Map(),
    fetching: false,
    again: false,
    hasMore: false,
    loaded: false,
    failed: false,
  };
}

function show(state: TranscriptState, line: TranscriptLine): void {
  let block = state.blocks[state.blocks.length - 1];
  if (!block || block.length >= TRANSCRIPT_BLOCK_SIZE) {
    block = [];
    state.blocks.push(block);
  }
  block.push(line);
  state.count += 1;
  state.lastSeq = line.seq;
}

/** Shows the held frames that now follow the last line; with `all`, every one still held. */
function settleHeld(state: TranscriptState, all: boolean): void {
  for (const seq of [...state.held.keys()].sort((a, b) => a - b)) {
    const line = state.held.get(seq)!;
    if (seq <= state.lastSeq) state.held.delete(seq);
    else if (seq === state.lastSeq + 1 || all) {
      show(state, line);
      state.held.delete(seq);
    }
  }
}

/**
 * Everything one execution output, read-only. The saved lines come from the transcript API in
 * pages; while the run is live the socket's frames go on from there by sequence number, so a line
 * is shown once and none is skipped. The view listens before it asks, and a frame that arrives
 * ahead of the last line shown is held until the API has filled the gap.
 */
export function TranscriptView({
  executionId,
  running,
  socket,
  label,
}: TranscriptViewProps): React.JSX.Element {
  const stateRef = useRef<TranscriptState>(emptyState());
  const [, redraw] = useReducer((tick: number) => tick + 1, 0);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  const runningRef = useRef(running);
  runningRef.current = running;
  /** True once the run was live while the view was open: every page is then read without asking. */
  const followedRef = useRef(running);
  if (running) followedRef.current = true;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  /** True while the reader is at the end: new lines then keep them there. */
  const followingRef = useRef(true);
  /**
   * Called before lines are added. The content can grow with no scroll event and no draw of this
   * component (a tool result the reader opened), so where the reader is gets looked at here.
   */
  const checkFollowing = useCallback(() => {
    const element = scrollerRef.current;
    if (element && !isAtEnd(element)) followingRef.current = false;
  }, []);

  const read = useCallback(async () => {
    const state = stateRef.current;
    if (state.fetching) {
      state.again = true;
      return;
    }
    state.fetching = true;
    state.again = false;
    state.failed = false;
    redraw();
    try {
      const query = new URLSearchParams({
        after: String(state.lastSeq),
        limit: String(followedRef.current ? TRANSCRIPT_CATCH_UP_PAGE_SIZE : TRANSCRIPT_PAGE_SIZE),
      });
      const response = await fetch(
        `/api/executions/${encodeURIComponent(executionId)}/transcript?${query.toString()}`,
      );
      if (!response.ok) throw await daemonAnswer(response);
      const body = (await response.json()) as { data: TranscriptPage };
      // An answer for an execution the view has left is dropped.
      if (stateRef.current !== state) return;
      checkFollowing();
      for (const line of body.data.lines) {
        // A frame may have brought the line while the page was on its way.
        if (line.seq > state.lastSeq) show(state, line);
      }
      state.hasMore = body.data.hasMore;
      state.loaded = true;
      setError(null);
    } catch (err) {
      if (stateRef.current !== state) return;
      state.failed = true;
      setError(describeReadFailure(err));
    } finally {
      if (stateRef.current === state) {
        state.fetching = false;
        // A frame held while this read was on its way may need lines this page was too early
        // for, so one more read follows. Frames still held after a read that began later than
        // they arrived are lines the transcript does not have before them: they are shown.
        settleHeld(state, !state.failed && !state.again && !state.hasMore);
        const more =
          !state.failed &&
          (state.again || (state.hasMore && (followedRef.current || state.held.size > 0)));
        state.again = false;
        redraw();
        if (more) void read();
      }
    }
  }, [executionId, checkFollowing]);

  useEffect(() => {
    const state = emptyState();
    stateRef.current = state;
    followedRef.current = runningRef.current;
    followingRef.current = true;
    setError(null);
    // The socket is heard before the first page is asked for, so no line falls between the two.
    const offFrame = socket?.onFrame((frame) => {
      const line = transcriptLineOf(frame, executionId);
      if (!line || line.seq <= state.lastSeq) return;
      if (line.seq === state.lastSeq + 1) {
        checkFollowing();
        show(state, line);
        settleHeld(state, false);
        redraw();
        return;
      }
      // Lines are missing before this one. After a failed read nothing is held: the next try
      // reads from the last line shown.
      if (state.failed) return;
      state.held.set(line.seq, line);
      void read();
    });
    const offStatus = socket?.onStatusChange((status) => {
      // Frames sent while the socket was down are read from the API.
      if (status === 'connected' && followedRef.current) void read();
    });
    void read();
    return () => {
      offFrame?.();
      offStatus?.();
      // Leaving drops every answer still on its way.
      stateRef.current = emptyState();
    };
  }, [executionId, socket, read, checkFollowing]);

  // The end of a transcript does not depend on the socket: one more read when the run ends.
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current !== running) void read();
    wasRunning.current = running;
  }, [running, read]);

  // After a draw that added lines (or changed how they are shown): stay at the end of a live run
  // while the reader was there before the lines came. A reader the content has moved away from
  // the end, by scrolling or by opening a tool result, stays where they are.
  const drawn = useRef({ count: 0, raw: false });
  useLayoutEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    const current = stateRef.current;
    const changed = drawn.current.count !== current.count || drawn.current.raw !== raw;
    drawn.current = { count: current.count, raw };
    if (changed && followedRef.current && followingRef.current) {
      element.scrollTop = element.scrollHeight;
    }
    const end = isAtEnd(element);
    followingRef.current = end;
    setAtEnd((shown) => (shown === end ? shown : end));
  });

  const onScroll = () => {
    const element = scrollerRef.current;
    if (!element) return;
    const end = isAtEnd(element);
    followingRef.current = end;
    setAtEnd(end);
  };

  const jumpToEnd = () => {
    const element = scrollerRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    followingRef.current = true;
    setAtEnd(true);
  };

  const state = stateRef.current;
  const followed = followedRef.current;
  const status = !state.loaded
    ? state.fetching
      ? 'Loading output…'
      : ''
    : [
        `${count(state.count)} ${state.count === 1 ? 'line' : 'lines'}`,
        running ? 'live' : '',
        state.hasMore ? 'more to load' : '',
        state.fetching ? 'loading…' : '',
      ]
        .filter(Boolean)
        .join(' · ');

  return (
    <div className="transcript" data-testid={`transcript-${executionId}`}>
      <div className="transcript-bar">
        <span role="status" data-testid="transcript-status">
          {status}
        </span>
        <button
          type="button"
          className="baymax-btn baymax-btn--sm"
          aria-pressed={raw}
          aria-label={`Show the raw lines of ${label}`}
          onClick={() => setRaw((value) => !value)}
          data-testid="transcript-raw-toggle"
        >
          Raw
        </button>
        {!atEnd && (
          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            onClick={jumpToEnd}
            data-testid="transcript-jump"
          >
            Jump to end
          </button>
        )}
      </div>

      {error && (
        <p role="alert" data-testid="transcript-error">
          {error}.{' '}
          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            onClick={() => void read()}
            data-testid="transcript-retry"
          >
            Try again
          </button>
        </p>
      )}

      <div
        className="transcript-scroll"
        ref={scrollerRef}
        onScroll={onScroll}
        role="log"
        tabIndex={0}
        aria-label={`Output of ${label}`}
        data-testid="transcript-entries"
      >
        {state.blocks.map((block, index) => (
          <TranscriptBlock key={index} lines={block} count={block.length} raw={raw} />
        ))}
      </div>

      {state.loaded && state.count === 0 && !state.hasMore && !error && (
        <p data-testid="transcript-empty">
          {running ? 'No output yet.' : 'No output was saved for this run.'}
        </p>
      )}
      {state.hasMore && !followed && (
        <button
          type="button"
          className="baymax-btn baymax-btn--sm"
          disabled={state.fetching}
          onClick={() => void read()}
          data-testid="transcript-load-more"
        >
          Load more
        </button>
      )}
    </div>
  );
}

export default TranscriptView;
