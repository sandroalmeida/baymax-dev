import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  HarnessEventStream,
  OpenCodeAdapter,
  createClaudeEventParser,
  createCodexEventParser,
  renderEventText,
  type HarnessEvent,
  type HarnessEventParser,
} from '../src/supervisor/index.js';
import { tokenUsageFromEvents } from '../src/cost/tokenParser.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'harness-events');
const CLAUDE = fs.readFileSync(path.join(FIXTURES, 'claude-stream.jsonl'), 'utf8');
const CODEX = fs.readFileSync(path.join(FIXTURES, 'codex-exec.jsonl'), 'utf8');
const CLAUDE_SESSION = '11111111-2222-4333-8444-555555555555';
const CODEX_THREAD = 'aaaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee';

/** Feeds `input` to a stream in pieces of `size` characters and returns what came out. */
function read(parser: HarnessEventParser, input: string, size = input.length) {
  const events: HarnessEvent[] = [];
  const texts: string[] = [];
  const stream = new HarnessEventStream(parser, {
    onEvent: (event) => events.push(event),
    onText: (text) => texts.push(text),
  });
  for (let at = 0; at < input.length; at += size) stream.push(input.slice(at, at + size));
  stream.flush();
  return { events, texts, stream };
}

const kinds = (events: HarnessEvent[]) => events.map((event) => event.kind);
const known = (events: HarnessEvent[]) => events.filter((event) => event.kind !== 'unknown');

describe('Harness event streams (M8.1·2)', () => {
  describe('Claude: recorded `--output-format stream-json --verbose` run', () => {
    it('parses the session, the tool call and its result, the reply and the usage', () => {
      const { events, stream } = read(createClaudeEventParser(), CLAUDE);

      expect(kinds(known(events))).toEqual([
        'session',
        'tool_call',
        'tool_result',
        'text',
        'turn_completed',
      ]);
      const [session, call, result, text, done] = known(events);
      expect(session).toMatchObject({ kind: 'session', sessionId: CLAUDE_SESSION });
      expect(call).toMatchObject({
        kind: 'tool_call',
        name: 'Bash',
        input: { command: 'echo baymax-sample' },
      });
      expect(result).toMatchObject({
        kind: 'tool_result',
        output: 'baymax-sample',
        isError: false,
      });
      // The result answers the call it belongs to.
      expect((result as { id?: string }).id).toBe((call as { id?: string }).id);
      expect(text).toMatchObject({ kind: 'text', text: 'DONE' });
      expect(done).toMatchObject({
        kind: 'turn_completed',
        usage: {
          inputTokens: 18,
          cachedInputTokens: 36834,
          cacheWriteTokens: 9422,
          outputTokens: 178,
        },
      });
      expect(stream.sessionId).toBe(CLAUDE_SESSION);
      expect(stream.usage).toEqual({
        inputTokens: 18,
        cachedInputTokens: 36834,
        cacheWriteTokens: 9422,
        outputTokens: 178,
      });
    });

    it('reports the session once, though every event carries its ID', () => {
      const { events } = read(createClaudeEventParser(), CLAUDE);
      expect(events.filter((event) => event.kind === 'session')).toHaveLength(1);
      // It is reported with the very first event, before the init event arrives.
      expect(events[0]!.kind).toBe('session');
    });

    it('keeps the events it does not know raw, and prints nothing for them', () => {
      const { events, stream } = read(createClaudeEventParser(), CLAUDE);
      const unknown = events.filter((event) => event.kind === 'unknown');
      const types = unknown.map((event) => {
        const raw = event.raw as { type?: string; subtype?: string };
        return raw.subtype ? `${raw.type}/${raw.subtype}` : raw.type;
      });
      expect(types).toEqual([
        'system/hook_started',
        'system/hook_response',
        'system/init',
        'system/thinking_tokens',
        'system/thinking_tokens',
        'thinking',
        'rate_limit_event',
        'thinking',
      ]);
      expect(stream.text).toBe('→ Bash: echo baymax-sample\nbaymax-sample\nDONE\n');
    });

    it('turns a failed run into an error event and still reports its usage', () => {
      const line = JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        result: '',
        session_id: 's',
        usage: { input_tokens: 5, output_tokens: 7 },
      });
      const { events, stream } = read(createClaudeEventParser(), `${line}\n`);
      expect(kinds(events)).toEqual(['session', 'error', 'turn_completed']);
      expect(events[1]).toMatchObject({ message: 'run ended with error_max_turns' });
      expect(stream.text).toBe('error: run ended with error_max_turns\n');
      expect(stream.usage).toMatchObject({ inputTokens: 5, outputTokens: 7 });
    });
  });

  describe('Codex: recorded `exec --json` run', () => {
    it('parses the thread, the messages, the command and its output, and the usage', () => {
      const { events, stream } = read(createCodexEventParser(), CODEX);

      expect(kinds(events)).toEqual([
        'session',
        'unknown',
        'text',
        'tool_call',
        'tool_result',
        'text',
        'turn_completed',
      ]);
      expect(events[0]).toMatchObject({ sessionId: CODEX_THREAD });
      expect((events[1] as { raw: { type: string } }).raw.type).toBe('turn.started');
      expect(events[2]).toMatchObject({ text: 'I’ll run the command now.\n' });
      expect(events[3]).toMatchObject({
        name: 'command_execution',
        input: { command: "/bin/zsh -lc 'echo baymax-sample'" },
        id: 'item_1',
      });
      expect(events[4]).toMatchObject({ output: 'baymax-sample\n', isError: false, id: 'item_1' });
      expect(events[5]).toMatchObject({ text: 'DONE' });
      expect(stream.sessionId).toBe(CODEX_THREAD);
      expect(stream.text).toBe(
        "I’ll run the command now.\n→ command_execution: /bin/zsh -lc 'echo baymax-sample'\nbaymax-sample\nDONE\n",
      );
    });

    it('does not count cached input twice', () => {
      const { stream } = read(createCodexEventParser(), CODEX);
      // The recording says input_tokens 37679, of which cached_input_tokens 31744.
      expect(stream.usage).toEqual({
        inputTokens: 5935,
        cachedInputTokens: 31744,
        cacheWriteTokens: 0,
        outputTokens: 56,
        reasoningTokens: 0,
      });
      expect(stream.usage!.inputTokens + stream.usage!.cachedInputTokens).toBe(37679);
    });

    it('sums the usage of every turn that completed', () => {
      const turn = (input: number, cached: number, output: number) =>
        `${JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
        })}\n`;
      const { stream } = read(createCodexEventParser(), turn(100, 40, 10) + turn(50, 0, 5));
      expect(stream.usage).toMatchObject({
        inputTokens: 110,
        cachedInputTokens: 40,
        outputTokens: 15,
      });
    });

    it('shows a tool that is reported only once it is done as a call and its result', () => {
      const line = JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_9', type: 'file_change', status: 'completed', changes: [{ path: 'a' }] },
      });
      const { events } = read(createCodexEventParser(), `${line}\n`);
      expect(kinds(events)).toEqual(['tool_call', 'tool_result']);
      expect(events[0]).toMatchObject({ name: 'file_change', id: 'item_9' });
    });

    it('marks a command that exited non-zero as a failed result, and reports a failed turn', () => {
      const failed = JSON.stringify({
        type: 'item.completed',
        item: { id: 'i', type: 'command_execution', command: 'false', exit_code: 1 },
      });
      const turn = JSON.stringify({ type: 'turn.failed', error: { message: 'model overloaded' } });
      const { events, stream } = read(createCodexEventParser(), `${failed}\n${turn}\n`);
      expect(events.find((event) => event.kind === 'tool_result')).toMatchObject({ isError: true });
      expect(events[events.length - 1]).toMatchObject({
        kind: 'error',
        message: 'model overloaded',
      });
      expect(stream.text).toContain('error: model overloaded\n');
      expect(stream.usage).toBeUndefined();
    });
  });

  describe.each([
    ['Claude', createClaudeEventParser, CLAUDE],
    ['Codex', createCodexEventParser, CODEX],
  ] as const)('%s stream handling', (_name, createParser, recording) => {
    it('parses a line split across output chunks as one event', () => {
      const whole = read(createParser(), recording);
      for (const size of [1, 7, 64, 1000]) {
        const pieces = read(createParser(), recording, size);
        expect(pieces.events).toEqual(whole.events);
        expect(pieces.stream.text).toBe(whole.stream.text);
        expect(pieces.stream.usage).toEqual(whole.stream.usage);
      }
    });

    it('passes a malformed line on as text and keeps parsing the lines after it', () => {
      const lines = recording.trimEnd().split('\n');
      const malformed = '{"type":"assistant","message":{"content":[{"type":"te';
      const injected = [...lines.slice(0, 2), malformed, ...lines.slice(2)].join('\n') + '\n';

      const whole = read(createParser(), recording);
      const { events, stream } = read(createParser(), injected);

      const text = events.filter((event) => event.kind === 'raw_text');
      expect(text).toEqual([{ kind: 'raw_text', text: `${malformed}\n` }]);
      // Everything else is exactly what the clean recording gives, in the same order.
      expect(events.filter((event) => event.kind !== 'raw_text')).toEqual(whole.events);
      expect(stream.text).toContain(`${malformed}\n`);
      expect(stream.usage).toEqual(whole.stream.usage);
    });

    it('delivers an event of an unknown type raw and keeps parsing the lines after it', () => {
      const lines = recording.trimEnd().split('\n');
      const future = { type: 'some.future.event', detail: { answer: 42 } };
      const injected =
        [...lines.slice(0, 2), JSON.stringify(future), ...lines.slice(2)].join('\n') + '\n';

      const whole = read(createParser(), recording);
      const { events, stream } = read(createParser(), injected);

      expect(events).toContainEqual({ kind: 'unknown', raw: future });
      expect(events.filter((event) => (event as { raw?: unknown }).raw !== undefined)).toHaveLength(
        whole.events.length + 1,
      );
      // An unknown event prints nothing: the terminal text is unchanged.
      expect(stream.text).toBe(whole.stream.text);
      expect(stream.usage).toEqual(whole.stream.usage);
    });

    it('gives the terminal an early message before the stream ends', () => {
      const texts: string[] = [];
      const stream = new HarnessEventStream(createParser(), { onText: (text) => texts.push(text) });
      const lines = recording.trimEnd().split('\n');
      // Everything but the final usage event: the run is still going.
      stream.push(`${lines.slice(0, -1).join('\n')}\n`);

      expect(texts.join('')).toContain('echo baymax-sample');
      expect(stream.usage).toBeUndefined();
    });
  });

  describe('lines that are not events', () => {
    it('passes plain text through byte for byte, with or without a final newline', () => {
      for (const input of ['plain line\nsecond\n', 'no newline at the end', '\n\nblank\n']) {
        const { events, stream } = read(createClaudeEventParser(), input, 3);
        expect(stream.text).toBe(input);
        expect(events.every((event) => event.kind === 'raw_text')).toBe(true);
      }
    });

    it('treats JSON that is not an event object as text', () => {
      const input = '{"cwd":"/repo","args":["a"]}\n[1,2]\n"quoted"\n42\n';
      const { events, stream } = read(createCodexEventParser(), input);
      expect(stream.text).toBe(input);
      expect(kinds(events)).toEqual(['raw_text', 'raw_text', 'raw_text', 'raw_text']);
    });

    it('keeps an event whose shape breaks the parser, raw', () => {
      const parser: HarnessEventParser = () => {
        throw new Error('unexpected shape');
      };
      const { events } = read(parser, '{"type":"x"}\n{"type":"y"}\n');
      expect(events).toEqual([
        { kind: 'unknown', raw: { type: 'x' } },
        { kind: 'unknown', raw: { type: 'y' } },
      ]);
    });
  });

  describe('terminal text', () => {
    it('cuts a long tool result, and leaves the event whole', () => {
      const output = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n');
      const event: HarnessEvent = { kind: 'tool_result', output, isError: false, raw: null };
      const text = renderEventText(event);

      expect(text.split('\n')).toHaveLength(22);
      expect(text).toContain('line 20\n');
      expect(text).not.toContain('line 21\n');
      expect(text).toMatch(/… \(output cut; 60 lines in all\)\n$/);
      expect(event.output).toBe(output);
      expect(renderEventText({ ...event, output: 'x'.repeat(5000) }).length).toBeLessThan(2100);
    });

    it('names the tool and its main input on one line', () => {
      const call = (name: string, input: unknown): HarnessEvent => ({
        kind: 'tool_call',
        name,
        input,
        raw: null,
      });
      expect(renderEventText(call('Read', { file_path: '/repo/a.ts', limit: 5 }))).toBe(
        '→ Read: /repo/a.ts\n',
      );
      expect(renderEventText(call('Custom', { a: 1 }))).toBe('→ Custom: {"a":1}\n');
      expect(renderEventText(call('Bare', undefined))).toBe('→ Bare\n');
      expect(renderEventText(call('Long', { command: 'y'.repeat(500) })).length).toBeLessThan(215);
    });

    it('keeps a multi-line tool input on one line', () => {
      const heredoc = "cat > notes.txt <<'EOF'\nfirst\n  second\nEOF";
      const text = renderEventText({
        kind: 'tool_call',
        name: 'Bash',
        input: { command: heredoc },
        raw: null,
      });
      expect(text).toBe("→ Bash: cat > notes.txt <<'EOF' first second EOF\n");
      expect(text.trimEnd().split('\n')).toHaveLength(1);
    });

    it('shows an error once when Claude says it as its last message and again as the result', () => {
      const sentence = 'There is an issue with the selected model (bogus).';
      const lines = [
        {
          type: 'assistant',
          session_id: 's',
          message: { content: [{ type: 'text', text: sentence }] },
        },
        { type: 'result', subtype: 'success', is_error: true, result: sentence, session_id: 's' },
      ];
      const { events, stream } = read(
        createClaudeEventParser(),
        lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
      );

      expect(stream.text).toBe(`${sentence}\n`);
      // The error is still delivered as an event and kept as the run's reported error.
      expect(events.filter((event) => event.kind === 'error')).toHaveLength(1);
      expect(stream.errorText).toBe(sentence);
      expect(stream.lastMessage).toBe(sentence);
    });

    it('prints nothing for the session, the usage or an empty tool result', () => {
      expect(renderEventText({ kind: 'session', sessionId: 's', raw: null })).toBe('');
      expect(renderEventText({ kind: 'turn_completed', raw: null })).toBe('');
      expect(renderEventText({ kind: 'tool_result', output: '', isError: false, raw: null })).toBe(
        '',
      );
    });
  });

  describe('reported usage as cost tokens', () => {
    it('is never an estimate and keeps cache tokens apart from the input', () => {
      const { stream } = read(createClaudeEventParser(), CLAUDE);
      expect(tokenUsageFromEvents(stream.usage!, 'claude')).toEqual({
        harness: 'claude',
        inputTokens: 18,
        outputTokens: 178,
        cacheReadTokens: 36834,
        cacheWriteTokens: 9422,
        reasoningTokens: undefined,
        totalTokens: 196,
        isEstimated: false,
      });
    });
  });

  describe('adapters', () => {
    let tmpDir: string;
    let replay: string;

    beforeAll(() => {
      tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-events-')));
      // Prints a recording line by line, as the real CLI would, then a line of its own stderr.
      replay = path.join(tmpDir, 'replay');
      fs.writeFileSync(
        replay,
        `#!/usr/bin/env node
const fs = require('node:fs');
for (const line of fs.readFileSync(process.env.REPLAY_FILE, 'utf8').split('\\n')) {
  if (line) process.stdout.write(line + '\\n');
}
process.stderr.write('warning on stderr\\n');
`,
        { mode: 0o755 },
      );
    });

    afterAll(() => {
      delete process.env.REPLAY_FILE;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('Claude returns readable text, the session ID and the usage, and streams both forms', async () => {
      process.env.REPLAY_FILE = path.join(FIXTURES, 'claude-stream.jsonl');
      const adapter = new ClaudeCodeAdapter({ connectionRegistry: null, binaryPath: replay });
      const chunks: string[] = [];
      const events: HarnessEvent[] = [];
      const emitted: string[] = [];
      adapter.on('stdout', (chunk: string) => emitted.push(chunk));

      const result = await adapter.execute('prompt', tmpDir, {
        onStdoutChunk: (chunk) => chunks.push(chunk),
        onEvent: (event) => events.push(event),
      });
      adapter.dispose();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('→ Bash: echo baymax-sample\nbaymax-sample\nDONE\n');
      expect(chunks.join('')).toBe(result.stdout);
      expect(emitted.join('')).toBe(result.stdout);
      expect(result.stdout).not.toContain('{"type"');
      expect(result.stderr).toBe('warning on stderr\n');
      expect(result.sessionId).toBe(CLAUDE_SESSION);
      expect(result.usage).toEqual({
        inputTokens: 18,
        cachedInputTokens: 36834,
        cacheWriteTokens: 9422,
        outputTokens: 178,
      });
      expect(events).toEqual(read(createClaudeEventParser(), CLAUDE).events);
    });

    it('Codex returns readable text, the thread ID and the usage', async () => {
      process.env.REPLAY_FILE = path.join(FIXTURES, 'codex-exec.jsonl');
      const adapter = new CodexAdapter({ binaryPath: replay });
      const events: HarnessEvent[] = [];

      const result = await adapter.execute('prompt', tmpDir, {
        onEvent: (event) => events.push(event),
      });
      adapter.dispose();

      expect(result.stdout).toBe(read(createCodexEventParser(), CODEX).stream.text);
      expect(result.sessionId).toBe(CODEX_THREAD);
      expect(result.usage).toMatchObject({
        inputTokens: 5935,
        cachedInputTokens: 31744,
        outputTokens: 56,
      });
      expect(events).toEqual(read(createCodexEventParser(), CODEX).events);
    });

    it('issues the event-stream flags on every Claude and Codex run', () => {
      const claude = new ClaudeCodeAdapter({ connectionRegistry: null });
      const codex = new CodexAdapter();
      expect(claude.buildArgs('p')).toEqual([
        '--output-format',
        'stream-json',
        '--verbose',
        '-p',
        'p',
      ]);
      expect(codex.buildArgs('p')).toEqual(['exec', '--json', 'p']);
      claude.dispose();
      codex.dispose();
    });

    it('normalizes OpenCode native JSON events while preserving the raw recording', async () => {
      const recording = path.join(FIXTURES, 'opencode-stream.jsonl');
      process.env.REPLAY_FILE = recording;
      const adapter = new OpenCodeAdapter({ binaryPath: replay });
      const events: HarnessEvent[] = [];
      const chunks: string[] = [];
      expect(adapter.buildArgs('p')).toEqual(['run', '--format', 'json', '--', 'p']);
      const result = await adapter.execute('prompt', tmpDir, {
        onEvent: (event) => events.push(event),
        onStdoutChunk: (chunk) => chunks.push(chunk),
      });
      adapter.dispose();
      expect(result.stdout).toContain('PHASE_READY');
      expect(chunks.join('')).toBe(result.stdout);
      expect(events.some((event) => event.kind === 'tool_call')).toBe(true);
      expect(result.sessionId).toBe('ses_fixture');
      expect(result.usage?.outputTokens).toBeGreaterThan(0);
      expect(events.some((event) => event.kind === 'turn_completed' && event.raw)).toBe(true);
    });
  });

  describe('the committed recordings', () => {
    it.each([
      ['claude-stream.jsonl', CLAUDE],
      ['codex-exec.jsonl', CODEX],
    ])('%s holds nothing about the machine or the account', (_name, recording) => {
      expect(recording).not.toMatch(/\/Users\/|\/home\/|\/private\/|\.sock/);
      for (const field of [
        'apiKeySource',
        'slash_commands',
        'plugins',
        'skills',
        'agents',
        'memory_paths',
        'messaging_socket_path',
        'resetsAt',
        'utilization',
        'overageStatus',
      ]) {
        expect(recording).not.toContain(`"${field}"`);
      }
      for (const line of recording.trimEnd().split('\n')) {
        const event = JSON.parse(line) as Record<string, unknown>;
        // No tool or MCP server is named: the lists are gone, not emptied.
        expect(event).not.toHaveProperty('tools');
        expect(event).not.toHaveProperty('mcp_servers');
        if (typeof event.cwd === 'string') expect(event.cwd).toBe('/tmp/baymax-sample');
      }
    });
  });
});
