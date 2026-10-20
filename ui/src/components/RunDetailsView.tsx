import type { ClaudeConnectionBinding } from '../../../src/types/claudeConnection.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { daemonAnswer, describeReadFailure } from '../daemonAnswer.js';
import { displayTaskId } from '../taskId.js';
import {
  SESSION_LOST_TEXT,
  replyAvailability,
  replyUnavailableText,
  type ReplyHalt,
} from '../replyAvailability.js';
import { RUN_POLL_INTERVAL_MS } from '../serverRunState.js';
import { TranscriptView, type TranscriptSocket } from './TranscriptView.js';
import { verificationBadge } from '../reviewVerification.js';

/** An execution record as `GET /api/executions` returns it. */
export interface ExecutionView {
  id: string;
  connection?: ClaudeConnectionBinding | null;
  reportedCostUsd?: number | null;
  phase: string;
  harness: string;
  model: string;
  effort: string | null;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  state: 'running' | 'finished' | 'interrupted' | string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  haltReason: string | null;
  sessionId: string | null;
  /** The execution whose session this one continued with a reply; unset for a phase's own run. */
  continuesExecutionId?: string | null;
  /** How a review left the badge: `promoted` (QA) or `failed` (In progress); null otherwise. */
  reviewVerdict?: string | null;
  /** How a review verified the change (`live`, `ci-only`, `could-not-run`); null otherwise. */
  reviewVerification?: string | null;
  tokens: {
    inputTokens: number;
    outputTokens: number;
    cacheTokens: number;
    isEstimated: boolean | null;
  } | null;
}

/**
 * A word a shell passes through unchanged when it is not quoted. `=` is safe inside a word but
 * not at its start, where zsh (the default shell on macOS) expands `=name` to a command's path.
 */
const SHELL_SAFE = /^[A-Za-z0-9_\-./:@%+,][A-Za-z0-9_\-./:=@%+,]*$/;

/**
 * Quotes one argument for a POSIX shell. A word of safe characters is left as it is; anything else
 * is wrapped in single quotes, where the shell takes every character literally, and a single quote
 * inside it is written as `'\''`.
 */
export function shellQuote(argument: string): string {
  if (SHELL_SAFE.test(argument)) return argument;
  return `'${argument.replaceAll("'", `'\\''`)}'`;
}

/** The binary and its arguments as one line that a POSIX shell reads back as exactly those words. */
export function commandLine(command: string, args: string[]): string {
  return [command, ...args].map(shellQuote).join(' ');
}

/** How an execution ended, or that it has not: the list's "exit" cell. */
export function executionOutcome(execution: ExecutionView): string {
  if (execution.state === 'running') return 'running';
  if (execution.state === 'interrupted') return 'interrupted';
  if (execution.timedOut) {
    return execution.exitCode === null ? 'timed out' : `timed out (exit ${execution.exitCode})`;
  }
  if (execution.exitCode !== null) return `exit ${execution.exitCode}`;
  if (execution.signal) return `killed by ${execution.signal}`;
  return 'ended';
}

/** A duration in milliseconds as `1h 02m 03s`, `2m 03s`, `4.2s` or `850ms`. */
export function formatRunDuration(durationMs: number | null): string {
  if (durationMs === null) return '—';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}h ${String(minutes).padStart(2, '0')}m ${seconds}s`
    : `${minutes}m ${seconds}s`;
}

/** The token counts of a row, with estimated counts marked as estimates. */
export function formatRunTokens(tokens: ExecutionView['tokens']): string {
  if (!tokens) return '—';
  const counts = `${tokens.inputTokens.toLocaleString('en-US')} in · ${tokens.outputTokens.toLocaleString('en-US')} out · ${tokens.cacheTokens.toLocaleString('en-US')} cache`;
  return tokens.isEstimated ? `${counts} (estimate)` : counts;
}

/**
 * The reply turns that continued an execution's session, in the order they were sent: the turn
 * that continued it, the turn that continued that one, and so on. A turn is found by the execution
 * it names, never by its time: another phase may have run in between.
 */
export function continuedTurns(execution: ExecutionView, all: ExecutionView[]): ExecutionView[] {
  const turns: ExecutionView[] = [];
  const seen = new Set<string>([execution.id]);
  let current = execution;
  for (;;) {
    const next = all.find((candidate) => candidate.continuesExecutionId === current.id);
    if (!next || seen.has(next.id)) return turns;
    seen.add(next.id);
    turns.push(next);
    current = next;
  }
}

/** What a send did: the daemon's own words when it refused. */
export type ReplyOutcome = { ok: true } | { ok: false; message: string };

interface ReplyBoxProps {
  taskId: string;
  onReply: (text: string) => Promise<ReplyOutcome>;
}

/** The owner's answer to the halted agent. The transcript above it stays read-only. */
function ReplyBox({ taskId, onReply }: ReplyBoxProps): React.JSX.Element {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    if (sending || text.trim().length === 0) return;
    setSending(true);
    setError(null);
    let outcome: ReplyOutcome;
    try {
      outcome = await onReply(text.trim());
    } catch (err) {
      outcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    setSending(false);
    // A reply that was not sent stays in the field.
    if (outcome.ok) setText('');
    else setError(outcome.message);
  };

  return (
    <div className="run-reply-box" data-testid="run-reply-box">
      <label htmlFor="run-reply-input">
        Reply to the agent that halted on {displayTaskId(taskId)}
      </label>
      <textarea
        id="run-reply-input"
        className="baymax-input"
        data-testid="run-reply-input"
        placeholder="Your answer. It is sent as the next message of the agent's own session."
        value={text}
        onChange={(event) => setText(event.target.value)}
        disabled={sending}
      />
      {error && (
        <p role="alert" data-testid="run-reply-error">
          {error}
        </p>
      )}
      <div>
        <button
          type="button"
          className="baymax-btn baymax-btn--primary"
          data-testid="run-reply-send"
          onClick={() => void send()}
          disabled={sending || text.trim().length === 0}
        >
          {sending ? 'Sending…' : 'Send reply'}
        </button>
      </div>
    </div>
  );
}

export interface RunDetailsViewProps {
  /** The selected project; the list is that project's executions of the task. */
  projectId: string | null | undefined;
  task: { id: string; title?: string };
  /** True while the queue run is on this task: a new execution may appear at any moment. */
  taskIsRunning?: boolean;
  onBack: () => void;
  pollIntervalMs?: number;
  /** The app's terminal socket: a running execution's output goes on from it. */
  socket?: TranscriptSocket;
  /** The halt holding the run, while it is halted; null or unset otherwise. */
  halt?: ReplyHalt | null;
  /** Sends the owner's reply to the halted agent's session. */
  onReply?: (text: string) => Promise<ReplyOutcome>;
  /** The execution whose output is open when the page opens. */
  openOutputOf?: string | null;
}

/**
 * The run details page for one task: every execution, newest first, the exact call Baymax made
 * for each, and what each one output. It reads with GET requests; the one thing it sends is the
 * owner's reply to an agent that halted on this task, through `onReply`.
 */
export function RunDetailsView({
  projectId,
  task,
  taskIsRunning = false,
  onBack,
  pollIntervalMs = RUN_POLL_INTERVAL_MS,
  socket,
  halt = null,
  onReply,
  openOutputOf = null,
}: RunDetailsViewProps): React.JSX.Element {
  const [executions, setExecutions] = useState<ExecutionView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [copied, setCopied] = useState<string | null>(null);
  /** The execution whose output is open; one at a time. */
  const [outputOf, setOutputOf] = useState<string | null>(openOutputOf);
  /** Counts requests, so an answer can be told from a newer one. */
  const requestRef = useRef(0);
  /** The request whose answer is on the page; 0 until one is, and Infinity once the page is left. */
  const shownRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const query = new URLSearchParams({ taskId: task.id, limit: '500' });
      if (projectId) query.set('projectId', projectId);
      const response = await fetch(`/api/executions?${query.toString()}`);
      if (!response.ok) throw await daemonAnswer(response);
      const body = (await response.json()) as { data: ExecutionView[] };
      // An answer older than the one shown must not replace it. Any newer one may: while the page
      // polls, waiting for the newest request alone would never show a slow daemon's answers.
      if (request <= shownRef.current) return;
      shownRef.current = request;
      setExecutions(body.data);
      setError(null);
    } catch (err) {
      if (request <= shownRef.current) return;
      setError(describeReadFailure(err));
    }
  }, [projectId, task.id]);

  useEffect(() => {
    // Whatever was asked for another task or project is older than this page.
    shownRef.current = requestRef.current;
    setExecutions(null);
    setError(null);
    setExpanded(new Set());
    setCopied(null);
    setOutputOf(openOutputOf);
    void load();
    // Leaving the page drops every answer still on its way.
    return () => {
      shownRef.current = Number.POSITIVE_INFINITY;
    };
  }, [load, openOutputOf]);

  // A reply answers the halt holding the run, and only on the task it halted on. It continues the
  // task's newest execution, so the box sits under that turn and nowhere else.
  const newest = executions?.[0] ?? null;
  const haltedHere = halt && halt.taskId === task.id ? halt : null;
  const sessionLost = haltedHere?.reason === 'SESSION_LOST';
  const replyCheck = haltedHere && !sessionLost ? replyAvailability(haltedHere, newest) : null;

  // Read again only while something can change: a run still going, or the queue on this task.
  const hasRunning = executions?.some((execution) => execution.state === 'running') ?? false;
  const live = hasRunning || taskIsRunning;
  const wasLive = useRef(false);
  useEffect(() => {
    if (!live) {
      // The daemon writes a run's end in steps: its exit first, its cost row and halt reason a
      // moment later. One more read after the last change picks up what the final poll missed.
      if (wasLive.current) void load();
      wasLive.current = false;
      return;
    }
    wasLive.current = true;
    const timer = setInterval(() => void load(), pollIntervalMs);
    return () => clearInterval(timer);
  }, [live, load, pollIntervalMs]);

  const toggle = (id: string) => {
    // "Copied" is about the click that just happened, not about a row opened again later.
    setCopied(null);
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const copy = async (execution: ExecutionView) => {
    try {
      await navigator.clipboard.writeText(commandLine(execution.command, execution.args));
      setCopied(execution.id);
    } catch {
      // No clipboard here: the line stays on the page, selectable.
      setCopied(null);
    }
  };

  return (
    <section className="baymax-view run-details" data-testid="view-run-details">
      <div className="run-details-heading">
        <button
          type="button"
          className="baymax-btn baymax-btn--sm"
          onClick={onBack}
          data-testid="run-details-back"
        >
          &larr; Back
        </button>
        <h2 data-testid="run-details-title">
          Runs of {displayTaskId(task.id)}
          {task.title ? ` — ${task.title}` : ''}
        </h2>
      </div>

      {error && (
        <p role="alert" data-testid="run-details-error">
          {error}.{' '}
          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            onClick={() => void load()}
            data-testid="run-details-retry"
          >
            Try again
          </button>
        </p>
      )}
      {executions === null && !error && (
        <p role="status" data-testid="run-details-loading">
          Loading runs…
        </p>
      )}
      {executions !== null && executions.length === 0 && (
        <p data-testid="run-details-empty">This task has never run.</p>
      )}

      {executions !== null && executions.length > 0 && (
        <table className="run-details-table" data-testid="run-details-table">
          <thead>
            <tr>
              <th scope="col">Phase</th>
              <th scope="col">Harness</th>
              <th scope="col">Model</th>
              <th scope="col">Effort</th>
              <th scope="col">Started</th>
              <th scope="col">Duration</th>
              <th scope="col">Exit</th>
              <th scope="col">Halt</th>
              <th scope="col">Session</th>
              <th scope="col">Tokens</th>
              <th scope="col">Command</th>
            </tr>
          </thead>
          <tbody>
            {executions.map((execution) => {
              const open = expanded.has(execution.id);
              const line = commandLine(execution.command, execution.args);
              const outputOpen = outputOf === execution.id;
              const runLabel = `the ${execution.phase} run started ${execution.startedAt}`;
              const turns = outputOpen ? continuedTurns(execution, executions) : [];
              const lastTurn = turns[turns.length - 1] ?? execution;
              const endsAtNewest = outputOpen && lastTurn.id === newest?.id;
              return (
                <React.Fragment key={execution.id}>
                  <tr
                    className={`run-row run-row--${execution.state}`}
                    data-testid={`run-row-${execution.id}`}
                  >
                    <td data-testid={`run-phase-${execution.id}`}>{execution.phase}</td>
                    <td>{execution.harness}</td>
                    <td>{execution.model}</td>
                    <td>{execution.effort ?? '—'}</td>
                    <td>
                      <time dateTime={execution.startedAt}>{execution.startedAt}</time>
                    </td>
                    <td data-testid={`run-duration-${execution.id}`}>
                      {execution.state === 'running'
                        ? '—'
                        : formatRunDuration(execution.durationMs)}
                    </td>
                    <td data-testid={`run-outcome-${execution.id}`}>
                      {executionOutcome(execution)}
                      {execution.reviewVerification ? ' ' : null}
                      {(() => {
                        const verification = verificationBadge(
                          execution.reviewVerification,
                          execution.reviewVerdict === 'promoted',
                        );
                        return verification ? (
                          <span
                            className={`badge ${verification.className}`}
                            data-testid={`run-verification-${execution.id}`}
                            data-warning={verification.warning ? 'true' : undefined}
                            title={verification.title}
                          >
                            {verification.warning ? `⚠ ${verification.label}` : verification.label}
                          </span>
                        ) : null;
                      })()}
                    </td>
                    <td data-testid={`run-halt-${execution.id}`}>{execution.haltReason ?? '—'}</td>
                    <td data-testid={`run-session-${execution.id}`}>
                      {execution.sessionId ?? '—'}
                    </td>
                    <td data-testid={`run-tokens-${execution.id}`}>
                      {formatRunTokens(execution.tokens)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="baymax-btn baymax-btn--sm"
                        aria-expanded={open}
                        aria-label={`${open ? 'Hide' : 'Show'} the command of the ${execution.phase} run started ${execution.startedAt}`}
                        onClick={() => toggle(execution.id)}
                        data-testid={`run-toggle-${execution.id}`}
                      >
                        {open ? 'Hide' : 'Show'}
                      </button>{' '}
                      <button
                        type="button"
                        className="baymax-btn baymax-btn--sm"
                        aria-expanded={outputOpen}
                        aria-label={`${outputOpen ? 'Hide' : 'Show'} the output of ${runLabel}`}
                        onClick={() => setOutputOf(outputOpen ? null : execution.id)}
                        data-testid={`run-output-toggle-${execution.id}`}
                      >
                        {outputOpen ? 'Hide output' : 'Output'}
                      </button>
                    </td>
                  </tr>
                  {open && (
                    <tr className="run-command-row" data-testid={`run-command-${execution.id}`}>
                      <td colSpan={11}>
                        <div className="run-command-line">
                          <pre data-testid={`run-command-line-${execution.id}`}>{line}</pre>
                          <button
                            type="button"
                            className="baymax-btn baymax-btn--sm"
                            aria-label={`Copy the command of the ${execution.phase} run started ${execution.startedAt}`}
                            onClick={() => void copy(execution)}
                            data-testid={`run-copy-${execution.id}`}
                          >
                            {copied === execution.id ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <dl className="run-command-context">
                          {execution.connection && (
                            <>
                              <dt>Connection</dt>
                              <dd data-testid={`run-connection-${execution.id}`}>
                                {execution.connection.name} ·{' '}
                                {execution.connection.billingMode === 'api'
                                  ? 'API billing'
                                  : 'subscription'}
                                {execution.connection.workspaceId
                                  ? ` · workspace ${execution.connection.workspaceId}`
                                  : ''}
                                {execution.connection.maxBudgetUsd
                                  ? ` · estimated invocation budget $${execution.connection.maxBudgetUsd} (can overshoot)`
                                  : ''}
                              </dd>
                            </>
                          )}
                          {execution.connection?.billingMode === 'api' &&
                            execution.reportedCostUsd !== null &&
                            execution.reportedCostUsd !== undefined && (
                              <>
                                <dt>Conversation cost</dt>
                                <dd>
                                  ${execution.reportedCostUsd.toFixed(6)} · CLI estimate including
                                  prior turns
                                </dd>
                              </>
                            )}

                          <dt>Working directory</dt>
                          <dd data-testid={`run-cwd-${execution.id}`}>{execution.cwd}</dd>
                          <dt>Environment variables Baymax added</dt>
                          <dd>
                            <pre data-testid={`run-env-${execution.id}`}>
                              {Object.keys(execution.env).length === 0
                                ? 'none'
                                : Object.entries(execution.env)
                                    .map(([name, value]) => `${name}=${value}`)
                                    .join('\n')}
                            </pre>
                          </dd>
                        </dl>
                      </td>
                    </tr>
                  )}
                  {outputOpen && (
                    <tr className="run-output-row" data-testid={`run-output-${execution.id}`}>
                      <td colSpan={11}>
                        <TranscriptView
                          key={execution.id}
                          executionId={execution.id}
                          running={execution.state === 'running'}
                          socket={socket}
                          label={runLabel}
                        />
                        {turns.map((turn) => (
                          <div
                            className="run-reply-turn"
                            key={turn.id}
                            data-testid={`run-reply-turn-${turn.id}`}
                          >
                            <div className="run-reply-entry" data-testid={`run-reply-${turn.id}`}>
                              <h4>Reply sent to the agent</h4>
                              <p
                                className="run-reply-entry-note"
                                data-testid={`run-reply-note-${turn.id}`}
                              >
                                The message as Baymax sent it: the owner&rsquo;s reply, followed by
                                the outcome instruction only when the harness was asked for an
                                outcome report. OpenCode and home-lab turns are sent the reply
                                alone.
                              </p>
                              <pre data-testid={`run-reply-text-${turn.id}`}>
                                {turn.args[turn.args.length - 1] ??
                                  'The message is not in this record.'}
                              </pre>
                            </div>
                            <TranscriptView
                              key={turn.id}
                              executionId={turn.id}
                              running={turn.state === 'running'}
                              socket={socket}
                              label={`the reply turn started ${turn.startedAt}`}
                            />
                          </div>
                        ))}
                        {endsAtNewest && sessionLost && (
                          <p className="run-reply-notice" data-testid="run-reply-unavailable">
                            {SESSION_LOST_TEXT}
                          </p>
                        )}
                        {endsAtNewest && replyCheck && !replyCheck.available && (
                          <p className="run-reply-notice" data-testid="run-reply-unavailable">
                            {replyUnavailableText(replyCheck)}
                          </p>
                        )}
                        {endsAtNewest && replyCheck?.available && onReply && (
                          <ReplyBox taskId={task.id} onReply={onReply} />
                        )}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
