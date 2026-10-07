import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getTranscriptsDir } from '../src/db/paths.js';
import {
  MAX_TRANSCRIPT_LIMIT,
  TranscriptWriter,
  isInsideRepository,
  openTranscriptCount,
  readTranscript,
  transcriptPath,
} from '../src/orchestrator/transcript.js';
import {
  HarnessEventStream,
  createClaudeEventParser,
  createCodexEventParser,
  type HarnessEvent,
} from '../src/supervisor/events.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'harness-events');
const CLAUDE = fs.readFileSync(path.join(FIXTURES, 'claude-stream.jsonl'), 'utf8');
const CODEX = fs.readFileSync(path.join(FIXTURES, 'codex-exec.jsonl'), 'utf8');
const TS = '2026-10-06T12:00:00.000Z';

describe('Execution transcripts (M8.1·3)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-transcript-')));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('where they are kept', () => {
    it('is transcripts/ beside the database file, and nowhere for an in-memory database', () => {
      expect(getTranscriptsDir('/data/baymax/baymax.db')).toBe('/data/baymax/transcripts');
      expect(getTranscriptsDir(':memory:')).toBeNull();
    });

    it('builds the file name from the execution ID alone and refuses anything else', () => {
      expect(transcriptPath(dir, '0b9d4c7e-1a2b-4c3d-8e9f-001122334455')).toBe(
        path.join(dir, '0b9d4c7e-1a2b-4c3d-8e9f-001122334455.jsonl'),
      );
      for (const id of ['../baymax', '..', 'a/b', 'a\\b', 'a.b', '', ' ', 'a\0b', '%2e%2e']) {
        expect(transcriptPath(dir, id)).toBeNull();
      }
      expect(() => new TranscriptWriter(dir, '../escape')).toThrow(/Invalid execution ID/);
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    it('knows a directory inside the repository, through symlinks and before it exists', () => {
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
      fs.symlinkSync(repo, path.join(dir, 'link'));

      expect(isInsideRepository(repo, repo)).toBe(true);
      expect(isInsideRepository(path.join(repo, 'docs', 'transcripts'), repo)).toBe(true);
      expect(isInsideRepository(path.join(dir, 'link', 'not-yet', 'transcripts'), repo)).toBe(true);
      expect(isInsideRepository(path.join(dir, 'transcripts'), repo)).toBe(false);
      expect(isInsideRepository(path.join(dir, 'repo-other'), repo)).toBe(false);
      // A name that starts with two dots is a name, not a step out of the repository.
      expect(isInsideRepository(path.join(repo, '..baymax', 'transcripts'), repo)).toBe(true);
      expect(isInsideRepository(path.join(repo, '...'), repo)).toBe(true);
      expect(isInsideRepository(path.join(repo, '..'), repo)).toBe(false);
      expect(isInsideRepository(path.join(repo, '..', '..baymax'), repo)).toBe(false);
    });

    it('knows a directory inside the repository when its path is spelled in another letter case', () => {
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo);
      const shouted = path.join(dir, 'REPO');
      // Only a volume that ignores letter case has two spellings for one directory.
      const ignoresCase = fs.existsSync(shouted);
      const inside = isInsideRepository(path.join(shouted, '.baymax', 'transcripts'), repo);

      expect(inside).toBe(ignoresCase);
      if (ignoresCase) {
        expect(isInsideRepository(shouted, repo)).toBe(true);
        expect(isInsideRepository(path.join(repo, 'x'), shouted)).toBe(true);
      }
    });
  });

  describe('writing', () => {
    it('appends one JSON line per entry, numbered from 1 with no gap, as each arrives', () => {
      const writer = new TranscriptWriter(path.join(dir, 'nested', 'transcripts'), 'exec-1');
      const first = writer.append('stderr', { chunk: 'warming up\n' }, TS);
      // The line is on disk before the next one is written: nothing is buffered.
      expect(fs.readFileSync(writer.filePath, 'utf8')).toBe(
        `${JSON.stringify({ seq: 1, ts: TS, stream: 'stderr', chunk: 'warming up\n' })}\n`,
      );
      const event: HarnessEvent = { kind: 'text', text: 'hello', raw: { type: 'text' } };
      const second = writer.append('event', { event }, TS);
      const third = writer.append('stdout', { chunk: 'raw' }, TS);
      writer.close();

      expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
      const lines = fs
        .readFileSync(writer.filePath, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
      expect(lines).toEqual([
        { seq: 1, ts: TS, stream: 'stderr', chunk: 'warming up\n' },
        { seq: 2, ts: TS, stream: 'event', event },
        { seq: 3, ts: TS, stream: 'stdout', chunk: 'raw' },
      ]);
    });

    it('opens the file with its first line: an execution that prints nothing leaves no file', () => {
      const directory = path.join(dir, 'not-yet', 'transcripts');
      const open = openTranscriptCount();
      const silent = new TranscriptWriter(directory, 'silent');
      expect(fs.existsSync(path.join(dir, 'not-yet'))).toBe(false);
      expect(openTranscriptCount()).toBe(open);
      silent.close();
      expect(fs.existsSync(path.join(dir, 'not-yet'))).toBe(false);
      // Closed without a line, it stays closed.
      expect(() => silent.append('stdout', { chunk: 'late' }, TS)).toThrow(/closed/);
      expect(fs.existsSync(path.join(dir, 'not-yet'))).toBe(false);

      const writer = new TranscriptWriter(directory, 'exec-1');
      writer.append('stdout', { chunk: 'a' }, TS);
      expect(openTranscriptCount()).toBe(open + 1);
      writer.append('stdout', { chunk: 'b' }, TS);
      expect(openTranscriptCount()).toBe(open + 1);
      writer.close();
      writer.close();
      expect(openTranscriptCount()).toBe(open);
      expect(fs.readdirSync(directory)).toEqual(['exec-1.jsonl']);
    });

    it('keeps the directory and the file readable by their owner only', () => {
      const directory = path.join(dir, 'private', 'transcripts');
      const writer = new TranscriptWriter(directory, 'exec-1');
      writer.append('stdout', { chunk: 'a secret a tool printed' }, TS);
      writer.close();

      expect(fs.statSync(directory).mode & 0o077).toBe(0);
      expect(fs.statSync(writer.filePath).mode & 0o077).toBe(0);
      expect(fs.statSync(writer.filePath).mode & 0o600).toBe(0o600);
    });

    it('refuses to write once closed, and closing twice is harmless', () => {
      const writer = new TranscriptWriter(dir, 'exec-1');
      writer.append('stdout', { chunk: 'a' }, TS);
      writer.close();
      writer.close();
      expect(() => writer.append('stdout', { chunk: 'b' }, TS)).toThrow(/closed/);
      expect(readTranscript(dir, 'exec-1').lines).toHaveLength(1);
    });

    it('does not advance the sequence number for a line it could not write', () => {
      const writer = new TranscriptWriter(dir, 'exec-1');
      writer.append('stdout', { chunk: 'a' }, TS);
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(() =>
        writer.append('event', { event: { kind: 'unknown', raw: circular } }, TS),
      ).toThrow();
      expect(writer.append('stdout', { chunk: 'b' }, TS).seq).toBe(2);
      writer.close();
      expect(readTranscript(dir, 'exec-1').lines.map((line) => line.seq)).toEqual([1, 2]);
    });
  });

  describe('reading', () => {
    const write = (count: number) => {
      const writer = new TranscriptWriter(dir, 'exec-1');
      for (let index = 1; index <= count; index++) {
        writer.append('stdout', { chunk: `line ${index}\n` }, TS);
      }
      writer.close();
      return writer.filePath;
    };

    it('pages by sequence number without skipping or repeating a line', () => {
      const file = write(7);
      const seen: number[] = [];
      let after = 0;
      let pages = 0;
      // Bounded: a reader that stopped advancing must fail this test, not hang the suite.
      while (pages < 10) {
        const page = readTranscript(dir, 'exec-1', { after, limit: 3 });
        seen.push(...page.lines.map((line) => line.seq));
        expect(page.lastSeq).toBe(seen[seen.length - 1]);
        expect(page.size).toBe(fs.statSync(file).size);
        pages += 1;
        if (!page.hasMore) break;
        after = page.lastSeq;
      }
      expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(pages).toBe(3);
      // Past the end: nothing, and the position does not move.
      expect(readTranscript(dir, 'exec-1', { after: 7 })).toMatchObject({
        lines: [],
        lastSeq: 7,
        hasMore: false,
      });
    });

    it('says there is no more when the last page is exactly full', () => {
      write(4);
      expect(readTranscript(dir, 'exec-1', { limit: 4 })).toMatchObject({ hasMore: false });
      expect(readTranscript(dir, 'exec-1', { limit: 3 })).toMatchObject({ hasMore: true });
    });

    it('caps a page at the maximum limit', () => {
      write(MAX_TRANSCRIPT_LIMIT + 3);
      const page = readTranscript(dir, 'exec-1', { limit: 1_000_000 });
      expect(page.lines).toHaveLength(MAX_TRANSCRIPT_LIMIT);
      expect(page.hasMore).toBe(true);
      expect(readTranscript(dir, 'exec-1').lines).toHaveLength(500);
    });

    it('reads a transcript whose last line was cut off by a kill', () => {
      const file = write(3);
      fs.appendFileSync(file, '{"seq":4,"ts":"2026-10-06T12:00:00.000Z","stream":"std');

      const page = readTranscript(dir, 'exec-1');
      expect(page.lines.map((line) => line.seq)).toEqual([1, 2, 3]);
      expect(page.hasMore).toBe(false);
      expect(page.size).toBe(fs.statSync(file).size);
    });

    it('reports the file’s size in bytes, also when the cut falls inside a character', () => {
      const file = write(1);
      // The first two of the three bytes of “→”: not a whole character.
      fs.appendFileSync(
        file,
        Buffer.concat([Buffer.from('{"chunk":"caf'), Buffer.from('→').subarray(0, 2)]),
      );

      const page = readTranscript(dir, 'exec-1');
      expect(page.lines.map((line) => line.seq)).toEqual([1]);
      expect(page.size).toBe(fs.statSync(file).size);
    });

    it('treats a missing file, and an ID that cannot name one, as an empty transcript', () => {
      expect(readTranscript(dir, 'never-ran', { after: 5 })).toEqual({
        lines: [],
        lastSeq: 5,
        hasMore: false,
        size: 0,
      });
      fs.writeFileSync(path.join(dir, 'secret.jsonl'), '{"seq":1}\n');
      expect(readTranscript(path.join(dir, 'sub'), '../secret').lines).toEqual([]);
      // A file where the directory should be: still nothing saved, not an error.
      expect(readTranscript(path.join(dir, 'secret.jsonl', 'transcripts'), 'x').lines).toEqual([]);
    });
  });

  describe('whole lines', () => {
    /** The events each CLI line yields, in order, keyed by the line. */
    const perLine = (recording: string, claude: boolean) => {
      const collected: HarnessEvent[] = [];
      const stream = new HarnessEventStream(
        claude ? createClaudeEventParser() : createCodexEventParser(),
        { onEvent: (event) => collected.push(event) },
      );
      return recording
        .trimEnd()
        .split('\n')
        .map((text) => {
          const start = collected.length;
          stream.push(`${text}\n`);
          return {
            line: JSON.parse(text) as Record<string, unknown>,
            events: collected.slice(start),
          };
        });
    };

    it('keeps every field of every line the Claude CLI printed', () => {
      for (const { line, events } of perLine(CLAUDE, true)) {
        const message = line.message as { content?: unknown[] } | undefined;
        if (
          (line.type === 'assistant' || line.type === 'user') &&
          Array.isArray(message?.content)
        ) {
          // A message line: its blocks are the events' raw, and the rest rides on the first.
          const blocks = events.filter((event) => event.kind !== 'session');
          const envelope = (blocks[0] as { envelope: Record<string, unknown> }).envelope;
          expect(blocks.slice(1).every((event) => !('envelope' in event))).toBe(true);
          const rebuilt = {
            ...envelope,
            message: {
              ...(envelope.message as object),
              content: blocks.map((event) => (event as { raw: unknown }).raw),
            },
          };
          expect(rebuilt).toEqual(line);
          expect(envelope).toHaveProperty('parent_tool_use_id');
          expect(envelope).toHaveProperty('uuid');
          // Kept once: the blocks are in the events' raw, not in the envelope as well.
          expect(envelope.message).not.toHaveProperty('content');
        } else {
          // Any other line is some event's raw, whole.
          expect(events.some((event) => 'raw' in event && event.raw === undefined)).toBe(false);
          expect(events.map((event) => (event as { raw?: unknown }).raw)).toContainEqual(line);
        }
      }
    });

    it('keeps a tool result’s structured form, which only the line carries', () => {
      const user = perLine(CLAUDE, true).find(({ line }) => line.type === 'user')!;
      const [result] = user.events;
      expect(result).toMatchObject({ kind: 'tool_result', output: 'baymax-sample' });
      expect((result as { envelope: Record<string, unknown> }).envelope.tool_use_result).toEqual(
        user.line.tool_use_result,
      );
    });

    it('puts the rest of a line with several blocks on the first block only', () => {
      const line = {
        type: 'assistant',
        session_id: 's',
        uuid: 'u-1',
        parent_tool_use_id: 'toolu_parent',
        timestamp: '2026-10-06T12:00:00.000Z',
        message: {
          role: 'assistant',
          usage: { input_tokens: 3, output_tokens: 4 },
          content: [
            { type: 'thinking', thinking: 'hm' },
            { type: 'text', text: 'Reading the file.' },
            { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.ts' } },
            { type: 'text', text: 'Done.' },
          ],
        },
      };
      const events: HarnessEvent[] = [];
      const stream = new HarnessEventStream(createClaudeEventParser(), {
        onEvent: (event) => events.push(event),
      });
      stream.push(`${JSON.stringify(line)}\n`);

      const blocks = events.filter((event) => event.kind !== 'session');
      expect(blocks.map((event) => event.kind)).toEqual(['unknown', 'text', 'tool_call', 'text']);
      expect(blocks.map((event) => 'envelope' in event)).toEqual([true, false, false, false]);
      const envelope = (blocks[0] as { envelope: { message: object } }).envelope;
      expect(envelope).toMatchObject({ parent_tool_use_id: 'toolu_parent', uuid: 'u-1' });
      expect(envelope.message).toEqual({
        role: 'assistant',
        usage: { input_tokens: 3, output_tokens: 4 },
      });
      const rebuilt = {
        ...envelope,
        message: {
          ...envelope.message,
          content: blocks.map((event) => (event as { raw: unknown }).raw),
        },
      };
      expect(rebuilt).toEqual(line);
    });

    it('keeps a Claude message line that has no content blocks', () => {
      const line = { type: 'assistant', session_id: 's', uuid: 'u', message: { content: [] } };
      const events: HarnessEvent[] = [];
      const stream = new HarnessEventStream(createClaudeEventParser(), {
        onEvent: (event) => events.push(event),
      });
      stream.push(`${JSON.stringify(line)}\n`);
      expect(events.map((event) => event.kind)).toEqual(['session', 'unknown']);
      expect((events[1] as { raw: unknown }).raw).toEqual(line);
    });

    it('keeps every Codex line whole in some event’s raw', () => {
      for (const { line, events } of perLine(CODEX, false)) {
        expect(events.map((event) => (event as { raw?: unknown }).raw)).toContainEqual(line);
      }
    });

    it('survives a round trip through the file', () => {
      const writer = new TranscriptWriter(dir, 'exec-1');
      const events = perLine(CLAUDE, true).flatMap((entry) => entry.events);
      for (const event of events) writer.append('event', { event }, TS);
      writer.close();
      expect(readTranscript(dir, 'exec-1').lines.map((line) => line.event)).toEqual(events);
    });
  });
});
