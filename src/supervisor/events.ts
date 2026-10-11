/** Token counts a CLI reported for a run, as its own usage event gave them. */
export interface HarnessUsage {
  /** Input tokens that were not served from the cache. */
  inputTokens: number;
  /** Input tokens read from the cache. */
  cachedInputTokens: number;
  /** Input tokens written to the cache. */
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
}

/**
 * One step of a harness run, in the shape both CLIs' event streams are parsed into. `raw` is the
 * CLI's own object (or the part of it the event came from), kept whole. When one CLI line yields
 * an event per content block, the first of them also carries `envelope`: the rest of that line.
 */
export type HarnessEvent =
  | { kind: 'session'; sessionId: string; raw: unknown }
  | { kind: 'text'; text: string; delta?: boolean; raw: unknown; envelope?: unknown }
  | {
      kind: 'tool_call';
      id?: string;
      name: string;
      input: unknown;
      raw: unknown;
      envelope?: unknown;
    }
  | {
      kind: 'tool_result';
      id?: string;
      output: string;
      isError: boolean;
      raw: unknown;
      envelope?: unknown;
    }
  | { kind: 'error'; message: string; raw: unknown }
  | {
      kind: 'turn_completed';
      usage?: HarnessUsage;
      /** What the CLI returned for the output schema it was given, when it returned it here. */
      structuredOutput?: unknown;
      raw: unknown;
    }
  /** An event this version does not know; nothing is lost, and nothing is shown for it. */
  | { kind: 'unknown'; raw: unknown; envelope?: unknown }
  /** A line that is not an event at all; it is passed on as text, exactly as printed. */
  | { kind: 'raw_text'; text: string };

/** Turns one parsed event object from a CLI into zero or more shared events. */
export type HarnessEventParser = (event: Record<string, unknown>) => HarnessEvent[];

const TOOL_RESULT_MAX_LINES = 20;
const TOOL_RESULT_MAX_CHARS = 2000;
const TOOL_INPUT_MAX_CHARS = 200;

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** A tool call is shown on one line, so a multi-line input (a heredoc) is folded onto it. */
function oneLine(text: string, limit: number): string {
  return clip(text.replace(/\s+/g, ' ').trim(), limit);
}

/** The one input that says what a tool call does: its command or its file, else compact JSON. */
function describeToolInput(input: unknown): string {
  if (typeof input === 'string') return oneLine(input, TOOL_INPUT_MAX_CHARS);
  if (input && typeof input === 'object') {
    const fields = input as Record<string, unknown>;
    for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url']) {
      if (typeof fields[key] === 'string') return oneLine(fields[key], TOOL_INPUT_MAX_CHARS);
    }
  }
  if (input === undefined || input === null) return '';
  return clip(JSON.stringify(input), TOOL_INPUT_MAX_CHARS);
}

/** A tool result cut to a bounded length for the terminal; the event keeps all of it. */
function clipToolResult(output: string): string {
  const lines = output.replace(/\n+$/, '').split('\n');
  let shown = lines.slice(0, TOOL_RESULT_MAX_LINES).join('\n');
  let cut = lines.length > TOOL_RESULT_MAX_LINES;
  if (shown.length > TOOL_RESULT_MAX_CHARS) {
    shown = shown.slice(0, TOOL_RESULT_MAX_CHARS);
    cut = true;
  }
  if (!shown && !cut) return '';
  return cut ? `${shown}\n… (output cut; ${lines.length} lines in all)\n` : `${shown}\n`;
}

/**
 * The readable terminal text for an event: assistant text as the CLI wrote it, one line per tool
 * call, a bounded tool result, and errors. Session, usage and unknown events print nothing.
 */
export function renderEventText(event: HarnessEvent): string {
  switch (event.kind) {
    case 'text':
      return event.delta || event.text.endsWith('\n') ? event.text : `${event.text}\n`;
    case 'tool_call': {
      const input = describeToolInput(event.input);
      return input ? `→ ${event.name}: ${input}\n` : `→ ${event.name}\n`;
    }
    case 'tool_result':
      return clipToolResult(event.output);
    case 'error':
      return `error: ${event.message}\n`;
    case 'raw_text':
      return event.text;
    default:
      return '';
  }
}

function addUsage(total: HarnessUsage | undefined, usage: HarnessUsage): HarnessUsage {
  if (!total) return { ...usage };
  const reasoning = (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    cachedInputTokens: total.cachedInputTokens + usage.cachedInputTokens,
    cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    ...(total.reasoningTokens !== undefined || usage.reasoningTokens !== undefined
      ? { reasoningTokens: reasoning }
      : {}),
  };
}

export interface HarnessEventStreamHandlers {
  onEvent?: (event: HarnessEvent) => void;
  /** Readable text for the terminal, as each event arrives. */
  onText?: (text: string) => void;
}

/**
 * Reads a CLI's output as one JSON event per line. Output arrives in chunks that can end
 * mid-line, so it is buffered to whole lines first. A line that is not an event object (not JSON,
 * or JSON without a string `type`) is passed on as text and never stops the lines after it.
 */
export class HarnessEventStream {
  private buffer = '';
  private rendered = '';
  private session: string | undefined;
  private total: HarnessUsage | undefined;
  private lastText: string | undefined;
  private textIsDelta = false;
  private structured: unknown;
  private readonly errors: string[] = [];

  constructor(
    private readonly parse: HarnessEventParser,
    private readonly handlers: HarnessEventStreamHandlers = {},
    private readonly discriminator: 'type' | 'event' = 'type',
  ) {}

  /** Everything rendered so far: what the adapter returns as its result's stdout. */
  get text(): string {
    return this.rendered;
  }

  /** The first session ID the CLI reported. */
  get sessionId(): string | undefined {
    return this.session;
  }

  /** The reported usage, summed over every turn that completed; undefined when none did. */
  get usage(): HarnessUsage | undefined {
    return this.total;
  }

  /** The assistant's last message: what a text-mode run would have printed. */
  get lastMessage(): string | undefined {
    return this.lastText;
  }

  /** What the last completed turn returned for the output schema; undefined when nothing did. */
  get structuredOutput(): unknown {
    return this.structured;
  }

  /** Every distinct error the CLI reported in its events, one per line; undefined when none. */
  get errorText(): string | undefined {
    return this.errors.length ? this.errors.join('\n') : undefined;
  }

  push(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      this.line(this.buffer.slice(0, newline), true);
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
    }
  }

  /** Call once the process has exited: a last line with no newline is still a line. */
  flush(): void {
    if (this.buffer) this.line(this.buffer, false);
    this.buffer = '';
  }

  private line(line: string, terminated: boolean): void {
    const original = terminated ? `${line}\n` : line;
    const candidate = line.trim();
    let parsed: unknown;
    if (candidate.startsWith('{')) {
      try {
        parsed = JSON.parse(candidate);
      } catch {
        parsed = undefined;
      }
    }
    const isEvent =
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as Record<string, unknown>)[this.discriminator] === 'string';
    if (!isEvent) {
      this.emit({ kind: 'raw_text', text: original });
      return;
    }
    let events: HarnessEvent[];
    try {
      events = this.parse(parsed as Record<string, unknown>);
    } catch {
      // A shape the parser did not expect is still an event: keep it raw rather than lose it.
      events = [{ kind: 'unknown', raw: parsed }];
    }
    for (const event of events) this.emit(event);
  }

  private emit(event: HarnessEvent): void {
    if (event.kind === 'session' && !this.session) this.session = event.sessionId;
    if (event.kind === 'turn_completed' && event.usage) {
      this.total = addUsage(this.total, event.usage);
    }
    if (event.kind === 'turn_completed' && event.structuredOutput !== undefined) {
      this.structured = event.structuredOutput;
    }
    let text = renderEventText(event);
    if (event.kind === 'error') {
      const message = event.message.trim();
      // A CLI may say the same error twice: as its last message and again as the run's result,
      // or as an error event and again as the failed turn. It is shown, and kept, once.
      if (this.lastText?.trim() === message || this.errors.includes(message)) text = '';
      if (message && !this.errors.includes(message)) this.errors.push(message);
    }
    if (event.kind === 'text') {
      this.lastText =
        event.delta && this.textIsDelta ? (this.lastText ?? '') + event.text : event.text;
      this.textIsDelta = event.delta === true;
    } else if (event.kind === 'tool_call') {
      this.textIsDelta = false;
    }
    if (text) {
      this.rendered += text;
      this.handlers.onText?.(text);
    }
    this.handlers.onEvent?.(event);
  }
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;

/** A tool result's content is a string or a list of content blocks; only the text is kept. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        const text = asRecord(block)?.text;
        return typeof text === 'string' ? text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

/**
 * Parser for `claude -p --output-format stream-json --verbose`. Every event carries
 * `session_id`, so the session is reported once, with the first event. `assistant` and `user`
 * events hold a message whose content blocks become text, tool calls and tool results. The final
 * `result` event holds the run's usage: uncached input, cache reads and cache writes separately.
 */
export function createClaudeEventParser(): HarnessEventParser {
  let sessionSeen = false;
  return (event) => {
    const events: HarnessEvent[] = [];
    if (!sessionSeen && typeof event.session_id === 'string' && event.session_id) {
      sessionSeen = true;
      events.push({ kind: 'session', sessionId: event.session_id, raw: event });
    }
    const content = asRecord(event.message)?.content;
    if ((event.type === 'assistant' || event.type === 'user') && Array.isArray(content)) {
      const blocks: HarnessEvent[] = [];
      for (const item of content) {
        const block = asRecord(item);
        if (
          event.type === 'assistant' &&
          block?.type === 'text' &&
          typeof block.text === 'string'
        ) {
          blocks.push({ kind: 'text', text: block.text, raw: block });
        } else if (event.type === 'assistant' && block?.type === 'tool_use') {
          blocks.push({
            kind: 'tool_call',
            id: typeof block.id === 'string' ? block.id : undefined,
            name: typeof block.name === 'string' ? block.name : 'tool',
            input: block.input,
            raw: block,
          });
        } else if (event.type === 'user' && block?.type === 'tool_result') {
          blocks.push({
            kind: 'tool_result',
            id: typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined,
            output: contentText(block.content),
            isError: block.is_error === true,
            raw: block,
          });
        } else {
          blocks.push({ kind: 'unknown', raw: item });
        }
      }
      const [first] = blocks;
      if (first) {
        // The rest of the line (who said it, when, for which tool call) rides on the first block,
        // so every field the CLI printed is kept once.
        const message = without(asRecord(event.message) ?? {}, ['content']);
        (first as { envelope?: unknown }).envelope = { ...event, message };
      } else {
        // A message with no content blocks is still a line the CLI printed.
        blocks.push({ kind: 'unknown', raw: event });
      }
      events.push(...blocks);
      return events;
    }
    if (event.type === 'result') {
      if (event.is_error === true) {
        const message =
          typeof event.result === 'string' && event.result
            ? event.result
            : `run ended with ${String(event.subtype ?? 'an error')}`;
        events.push({ kind: 'error', message, raw: event });
      }
      const usage = asRecord(event.usage);
      events.push({
        kind: 'turn_completed',
        usage: usage
          ? {
              inputTokens: count(usage.input_tokens),
              cachedInputTokens: count(usage.cache_read_input_tokens),
              cacheWriteTokens: count(usage.cache_creation_input_tokens),
              outputTokens: count(usage.output_tokens),
            }
          : undefined,
        ...(event.structured_output === undefined || event.structured_output === null
          ? {}
          : { structuredOutput: event.structured_output }),
        raw: event,
      });
      return events;
    }
    events.push({ kind: 'unknown', raw: event });
    return events;
  };
}

/** Codex item types that are the agent's own words or thoughts, not a tool it ran. */
const CODEX_NON_TOOL_ITEMS = new Set(['agent_message', 'reasoning', 'todo_list', 'error']);

/** A Codex item without the given fields, for showing what is left of it. */
function without(item: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(item).filter(([key]) => !fields.includes(key)));
}

function codexToolOutput(item: Record<string, unknown>): string {
  if (typeof item.aggregated_output === 'string') return item.aggregated_output;
  const rest = without(item, ['id', 'type', 'status']);
  return Object.keys(rest).length ? JSON.stringify(rest) : '';
}

function codexToolInput(item: Record<string, unknown>): unknown {
  if (typeof item.command === 'string') return { command: item.command };
  return without(item, ['id', 'type', 'status', 'aggregated_output']);
}

/**
 * Parser for `codex exec --json`. `thread.started` carries the session's `thread_id`; items are
 * the agent's messages and the tools it ran; each `turn.completed` carries that turn's usage.
 * Codex's `input_tokens` includes `cached_input_tokens`, so the uncached input is the difference.
 */
export function createCodexEventParser(): HarnessEventParser {
  const started = new Set<string>();
  return (event) => {
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      return [{ kind: 'session', sessionId: event.thread_id, raw: event }];
    }
    if (event.type === 'turn.completed') {
      const usage = asRecord(event.usage);
      const cached = count(usage?.cached_input_tokens);
      return [
        {
          kind: 'turn_completed',
          usage: usage
            ? {
                inputTokens: Math.max(0, count(usage.input_tokens) - cached),
                cachedInputTokens: cached,
                cacheWriteTokens: count(usage.cache_write_input_tokens),
                outputTokens: count(usage.output_tokens),
                reasoningTokens: count(usage.reasoning_output_tokens),
              }
            : undefined,
          raw: event,
        },
      ];
    }
    if (event.type === 'turn.failed' || event.type === 'error') {
      const detail = asRecord(event.error)?.message ?? event.message;
      return [
        {
          kind: 'error',
          message: typeof detail === 'string' && detail ? detail : String(event.type),
          raw: event,
        },
      ];
    }
    const item = asRecord(event.item);
    if (item && typeof item.type === 'string') {
      const id = typeof item.id === 'string' ? item.id : undefined;
      if (item.type === 'agent_message') {
        return event.type === 'item.completed' && typeof item.text === 'string'
          ? [{ kind: 'text', text: item.text, raw: event }]
          : [{ kind: 'unknown', raw: event }];
      }
      if (item.type === 'error' && event.type === 'item.completed') {
        return [{ kind: 'error', message: String(item.message ?? 'error'), raw: event }];
      }
      if (!CODEX_NON_TOOL_ITEMS.has(item.type)) {
        const call: HarnessEvent = {
          kind: 'tool_call',
          id,
          name: item.type,
          input: codexToolInput(item),
          raw: event,
        };
        if (event.type === 'item.started') {
          if (id) started.add(id);
          return [call];
        }
        if (event.type === 'item.completed') {
          const result: HarnessEvent = {
            kind: 'tool_result',
            id,
            output: codexToolOutput(item),
            isError:
              item.status === 'failed' ||
              (typeof item.exit_code === 'number' && item.exit_code !== 0),
            raw: event,
          };
          // Some tools are reported only once they are done: the call is then shown with them.
          return id && started.delete(id) ? [result] : [call, result];
        }
      }
    }
    return [{ kind: 'unknown', raw: event }];
  };
}

/** `agy --output-format stream-json`: step updates and one final result, retaining every envelope. */
export function createAgyEventParser(): HarnessEventParser {
  const tools = new Set<number>();
  let textSeen = false;
  return (event) => {
    if (event.event === 'init') {
      return typeof event.conversation_id === 'string' && event.conversation_id
        ? [{ kind: 'session', sessionId: event.conversation_id, raw: event }]
        : [{ kind: 'unknown', raw: event }];
    }
    if (event.event === 'result') {
      const result = asRecord(event.result);
      const events: HarnessEvent[] = [];
      if (typeof result?.conversation_id === 'string' && result.conversation_id) {
        events.push({ kind: 'session', sessionId: result.conversation_id, raw: event });
      }
      if (result?.status !== 'SUCCESS') {
        events.push({
          kind: 'error',
          message: String(
            result?.error ?? `Antigravity result: ${String(result?.status ?? 'malformed')}`,
          ),
          raw: event,
        });
      }
      if (Array.isArray(result?.denied_actions) && result.denied_actions.length > 0) {
        events.push({
          kind: 'error',
          message: `Antigravity denied required actions: ${result.denied_actions
            .map((action: unknown) => {
              const value = asRecord(action);
              return String(value?.display_name ?? value?.action ?? 'unknown action');
            })
            .join(
              ', ',
            )}. Configure the CLI's permissions or select accept-edits for workspace edits.`,
          raw: event,
        });
      }
      if (!textSeen && typeof result?.response === 'string' && result.response) {
        events.push({ kind: 'text', text: result.response, raw: event });
      }
      const usage = asRecord(result?.usage);
      const cached = count(usage?.cache_read_tokens);
      events.push({
        kind: 'turn_completed',
        raw: event,
        usage: usage
          ? {
              inputTokens: count(usage.input_tokens),
              cachedInputTokens: cached,
              cacheWriteTokens: count(usage.cache_write_tokens),
              outputTokens: count(usage.output_tokens),
              reasoningTokens: count(usage.thinking_tokens),
            }
          : undefined,
        ...(result?.structured_output === undefined
          ? {}
          : { structuredOutput: result.structured_output }),
      });
      return events;
    }
    const step = asRecord(event.step_update);
    if (event.event === 'step_update' && step) {
      if (typeof step.text_delta === 'string' && step.text_delta) {
        textSeen = true;
        return [{ kind: 'text', text: step.text_delta, delta: true, raw: event }];
      }
      if (step.step_type === 'tool') {
        const info = asRecord(step.tool_info);
        const index = typeof step.step_index === 'number' ? step.step_index : -1;
        const events: HarnessEvent[] = [];
        const call: HarnessEvent = {
          kind: 'tool_call',
          id: String(index),
          name: String(step.tool_name ?? info?.name ?? 'tool'),
          input: info?.parameters,
          raw: event,
        };
        if (step.state === 'ACTIVE' && !tools.has(index)) {
          tools.add(index);
          events.push(call);
        }
        if (step.state === 'DONE' || step.state === 'ERROR') {
          if (!tools.delete(index)) events.push(call);
          const error = info?.error ?? step.error;
          const detail = asRecord(error);
          const errorText = detail
            ? [detail.type, detail.message].filter((v) => typeof v === 'string' && v).join(': ') ||
              contentText(error)
            : contentText(error);
          events.push({
            kind: 'tool_result',
            id: String(index),
            output: [contentText(info?.output), errorText].filter(Boolean).join('\n'),
            isError: step.state === 'ERROR' || Boolean(error),
            raw: event,
          });
        }
        return events.length ? events : [{ kind: 'unknown', raw: event }];
      }
    }
    return [{ kind: 'unknown', raw: event }];
  };
}

/** OpenCode 1.18.35 JSON output: complete text/tool parts and per-step usage, not session totals. */
export function createOpenCodeEventParser(): HarnessEventParser {
  let sessionSeen = false;
  const finished = new Set<string>();
  return (event) => {
    const events: HarnessEvent[] = [];
    const part = asRecord(event.part);
    const session = event.sessionID ?? part?.sessionID;
    if (!sessionSeen && typeof session === 'string' && session) {
      sessionSeen = true;
      events.push({ kind: 'session', sessionId: session, raw: event });
    }
    if (event.type === 'text' && typeof part?.text === 'string') {
      events.push({ kind: 'text', text: part.text, raw: event });
    } else if (event.type === 'tool_use') {
      const state = asRecord(part?.state);
      const id = typeof part?.callID === 'string' ? part.callID : undefined;
      events.push({
        kind: 'tool_call',
        id,
        name: String(part?.tool ?? 'tool'),
        input: state?.input,
        raw: event,
      });
      if (state?.status === 'completed' || state?.status === 'error') {
        events.push({
          kind: 'tool_result',
          id,
          output: contentText(state.output ?? state.error),
          isError: state.status === 'error',
          raw: event,
        });
      }
    } else if (event.type === 'step_finish') {
      const id = typeof part?.id === 'string' ? part.id : undefined;
      if (id && finished.has(id)) return events;
      if (id) finished.add(id);
      const tokens = asRecord(part?.tokens);
      const cache = asRecord(tokens?.cache);
      events.push({
        kind: 'turn_completed',
        raw: event,
        usage: tokens
          ? {
              inputTokens: count(tokens.input),
              cachedInputTokens: count(cache?.read),
              cacheWriteTokens: count(cache?.write),
              outputTokens: count(tokens.output),
              reasoningTokens: count(tokens.reasoning),
            }
          : undefined,
      });
    } else if (event.type === 'error') {
      const error = asRecord(event.error);
      events.push({
        kind: 'error',
        message: String(
          asRecord(error?.data)?.message ??
            error?.message ??
            event.message ??
            error?.name ??
            'OpenCode execution failed',
        ),
        raw: event,
      });
    } else {
      events.push({ kind: 'unknown', raw: event });
    }
    return events;
  };
}
