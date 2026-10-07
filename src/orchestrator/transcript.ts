import fs from 'node:fs';
import path from 'node:path';
import type { HarnessEvent } from '../supervisor/events.js';

/**
 * `event` for a CLI run in event mode; `stdout` for the raw output of a CLI that has no event
 * mode; `stderr` for either.
 */
export type TranscriptStream = 'event' | 'stdout' | 'stderr';

/** One line of an execution's transcript, and exactly one frame on the terminal socket. */
export interface TranscriptLine {
  /** Starts at 1 for each execution and has no gaps. */
  seq: number;
  ts: string;
  stream: TranscriptStream;
  event?: HarnessEvent;
  chunk?: string;
}

export type TranscriptPayload = { event: HarnessEvent } | { chunk: string };

export interface TranscriptPage {
  lines: TranscriptLine[];
  /** The last sequence number returned, or `after` when nothing was. */
  lastSeq: number;
  hasMore: boolean;
  /** Size of the transcript file in bytes; 0 when there is none. */
  size: number;
}

export const DEFAULT_TRANSCRIPT_LIMIT = 500;
export const MAX_TRANSCRIPT_LIMIT = 2000;

/** An execution ID is the whole file name, so it may hold nothing that could leave the directory. */
const SAFE_EXECUTION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The transcript file for an execution, or null for an ID that cannot name one. */
export function transcriptPath(directory: string, executionId: string): string | null {
  if (!SAFE_EXECUTION_ID.test(executionId)) return null;
  return path.join(directory, `${executionId}.jsonl`);
}

/** Resolves a path that may not exist yet through the symlinks of the part that does. */
function resolveExisting(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  // The native call returns the spelling on disk, so on a volume that ignores letter case two
  // spellings of one directory resolve to the same path.
  return path.join(fs.realpathSync.native(current), ...missing);
}

/** True when `directory` is the repository or lies inside it. */
export function isInsideRepository(directory: string, repositoryPath: string): boolean {
  const relative = path.relative(resolveExisting(repositoryPath), resolveExisting(directory));
  // Outside means the path climbs out: `..` or `../…`. A name that merely starts with two dots
  // (`..cache`) is still inside.
  const climbsOut = relative === '..' || relative.startsWith(`..${path.sep}`);
  return relative === '' || (!climbsOut && !path.isAbsolute(relative));
}

let openTranscripts = 0;

/** How many transcript files this process holds open right now. */
export function openTranscriptCount(): number {
  return openTranscripts;
}

/**
 * Appends an execution's output to its transcript, one JSON object per line, as each line
 * arrives. Every append is synchronous, so a daemon killed mid-phase has lost nothing it received.
 * The file is opened by the first line: an execution that prints nothing leaves no file, and has
 * nothing to close. A transcript holds whatever an agent printed and whatever its tools showed
 * it, so the directory and the file are readable by the owner only.
 */
export class TranscriptWriter {
  private fd: number | null = null;
  private closed = false;
  private seq = 0;
  readonly filePath: string;

  constructor(
    private readonly directory: string,
    executionId: string,
  ) {
    const filePath = transcriptPath(directory, executionId);
    if (!filePath) throw new Error(`Invalid execution ID for a transcript: ${executionId}`);
    this.filePath = filePath;
  }

  /** Writes one line and returns it. The sequence number advances only once the line is written. */
  append(stream: TranscriptStream, payload: TranscriptPayload, ts: string): TranscriptLine {
    if (this.closed) throw new Error('Transcript is closed');
    const line: TranscriptLine = { seq: this.seq + 1, ts, stream, ...payload };
    const text = `${JSON.stringify(line)}\n`;
    if (this.fd === null) {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.fd = fs.openSync(this.filePath, 'a', 0o600);
      openTranscripts += 1;
    }
    fs.writeSync(this.fd, text);
    this.seq = line.seq;
    return line;
  }

  close(): void {
    this.closed = true;
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    openTranscripts -= 1;
    fs.closeSync(fd);
  }
}

/**
 * Reads the lines after sequence number `after`, at most `limit` of them. A missing file is an
 * empty transcript. A last line cut off by a kill, or any line that is not whole, is skipped.
 */
export function readTranscript(
  directory: string,
  executionId: string,
  options: { after?: number; limit?: number } = {},
): TranscriptPage {
  const after = options.after ?? 0;
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_TRANSCRIPT_LIMIT, 1),
    MAX_TRANSCRIPT_LIMIT,
  );
  const empty: TranscriptPage = { lines: [], lastSeq: after, hasMore: false, size: 0 };
  const filePath = transcriptPath(directory, executionId);
  if (!filePath) return empty;
  let file: Buffer;
  try {
    file = fs.readFileSync(filePath);
  } catch (error) {
    // No file, or no directory to hold one: nothing was saved for this execution.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return empty;
    throw error;
  }
  const lines: TranscriptLine[] = [];
  let hasMore = false;
  for (const raw of file.toString('utf8').split('\n')) {
    if (!raw) continue;
    let line: TranscriptLine;
    try {
      line = JSON.parse(raw) as TranscriptLine;
    } catch {
      continue;
    }
    if (typeof line?.seq !== 'number' || line.seq <= after) continue;
    if (lines.length === limit) {
      hasMore = true;
      break;
    }
    lines.push(line);
  }
  return {
    lines,
    lastSeq: lines.length ? lines[lines.length - 1]!.seq : after,
    hasMore,
    // The file's own length: a line cut off inside a character decodes to a different one.
    size: file.length,
  };
}
