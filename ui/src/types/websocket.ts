export type WebSocketConnectionStatus =
  'connecting' | 'connected' | 'disconnected' | 'reconnecting' | 'error';

export interface TerminalFrame<T = unknown> {
  type: string;
  timestamp: string;
  processId?: string;
  taskId?: string;
  /** The harness execution an output frame belongs to. */
  executionId?: string;
  /** The project of the run that sent the frame; unset outside a run. */
  projectId?: string;
  /** The run that sent the frame; unset outside a run. */
  runId?: string;
  /** The frame's line number in that execution's transcript; absent when it is not a line of it. */
  seq?: number;
  chunk?: string;
  data?: T;
}

/** Token counts a CLI reported for a turn. */
export interface TranscriptUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
}

/**
 * One step of a harness run, as the daemon saves and sends it (`HarnessEvent` in
 * `src/supervisor/events.ts`). `raw` is the CLI's own object; `envelope` is the rest of a CLI line
 * that became several events.
 */
export type TranscriptEvent =
  | { kind: 'session'; sessionId: string; raw?: unknown }
  | { kind: 'text'; text: string; delta?: boolean; raw?: unknown; envelope?: unknown }
  | {
      kind: 'tool_call';
      id?: string;
      name: string;
      input: unknown;
      raw?: unknown;
      envelope?: unknown;
    }
  | {
      kind: 'tool_result';
      id?: string;
      output: string;
      isError: boolean;
      raw?: unknown;
      envelope?: unknown;
    }
  | { kind: 'error'; message: string; raw?: unknown }
  | { kind: 'turn_completed'; usage?: TranscriptUsage; raw?: unknown }
  | { kind: 'unknown'; raw?: unknown; envelope?: unknown }
  | { kind: 'raw_text'; text: string };

/** One line of an execution's transcript, and one frame on the terminal socket. */
export interface TranscriptLine {
  /** Starts at 1 for each execution. */
  seq: number;
  ts: string;
  stream: 'event' | 'stdout' | 'stderr';
  event?: TranscriptEvent;
  chunk?: string;
}

/** `GET /api/executions/:id/transcript` answer. */
export interface TranscriptPage {
  executionId: string;
  running: boolean;
  lines: TranscriptLine[];
  lastSeq: number;
  hasMore: boolean;
  size: number;
}

export interface ActiveProcessSummary {
  id: string;
  pid?: number;
  command: string;
  args: string[];
  startedAt: string;
}

export interface TerminalConnectedPayload {
  clientId: string;
  activeProcesses: ActiveProcessSummary[];
}

export interface TerminalStageCompletePayload {
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
}

export interface TerminalErrorPayload {
  message: string;
  code?: string;
}

export type TerminalClientAction = 'subscribe' | 'unsubscribe' | 'ping';

export interface TerminalClientMessage {
  action?: TerminalClientAction;
  type?: string;
  processId?: string;
  taskId?: string;
  data?: unknown;
}
