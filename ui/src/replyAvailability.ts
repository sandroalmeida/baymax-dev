import { daemonAnswer, describeReadFailure } from './daemonAnswer.js';
import { AGY_REPLY_REASON } from '../../src/types/agy.js';

/**
 * The halts the daemon answers with a reply; mirrors the server's list (`REPLYABLE_HALT_REASONS`,
 * `src/orchestrator/phases/reply.ts`).
 */
export const REPLY_HALT_REASONS: readonly string[] = [
  'NEEDS_OWNER_DECISION',
  'AGENT_HALTED',
  'ENVIRONMENT_LIMIT',
  'INVALID_OUTCOME_REPORT',
  'STATUS_UNCHANGED',
  'HARNESS_EXECUTION_FAILED',
  'BUDGET_LIMIT_REACHED',
  'BLOCKED_SELF_CHECK',
  'INTERRUPTED_IMPLEMENTATION',
  'UNEXPECTED_STATUS',
];

export function isReplyHalt(reason?: string): boolean {
  return REPLY_HALT_REASONS.includes(reason ?? '');
}

/** Whether a harness's CLI can continue a session; mirrors the server's `replyCommand`. */
export function harnessContinuesSessions(harness: string): boolean {
  return ['claude', 'claude-code', 'codex', 'opencode', 'homelab'].includes(harness.toLowerCase());
}

/** What the check reads from a halt. */
export interface ReplyHalt {
  reason?: string;
  taskId?: string;
  /** The harness execution the halt followed; unset when no agent ran for it. */
  executionId?: string;
  /** True when the run raised the halt from what the report shows, before any dispatch. */
  readFromReport?: boolean;
}

/** What the check reads from the task's newest execution record. */
export interface ReplyTarget {
  id: string;
  state: string;
  harness: string;
  haltReason: string | null;
  sessionId: string | null;
}

export type ReplyAvailability =
  /** A reply can be sent; `executionId` is the execution whose session it would continue. */
  | { available: true; executionId: string }
  /** No reply: `why` says so in words. `unchecked` when the check itself could not be made. */
  | { available: false; why: string; unchecked?: boolean };

/**
 * Whether the owner can answer a halt in the agent's own session, or null when the halt is not one
 * a reply answers. It repeats, in the daemon's order, the daemon's checks that need no CLI
 * (`prepareReply`). The daemon stays the authority: it alone knows whether another task is ahead
 * in the queue and whether the installed CLI still takes the resume flags, and refuses the send.
 */
export function replyAvailability(
  halt: ReplyHalt,
  newest: ReplyTarget | null,
): ReplyAvailability | null {
  if (!isReplyHalt(halt.reason)) return null;
  const no = (why: string): ReplyAvailability => ({ available: false, why });
  if (!newest) return no('this task has no run to reply to');
  if (newest.state === 'running') return no("the task's newest run is still going");
  if (newest.haltReason === 'SESSION_LOST') {
    return no(
      "the last turn was answered by another session, so the agent's session cannot be continued from it",
    );
  }
  if (halt.executionId !== newest.id && halt.readFromReport !== true) {
    return no("this halt did not follow an agent's run");
  }
  if (!newest.sessionId) return no('the halted run stored no session ID');
  if (!harnessContinuesSessions(newest.harness)) {
    return no(
      newest.harness.toLowerCase() === 'agy'
        ? AGY_REPLY_REASON
        : `${newest.harness} sessions cannot be continued`,
    );
  }
  return { available: true, executionId: newest.id };
}

/**
 * Makes the check for a halt from the daemon's records: the task's newest execution is the first
 * of `GET /api/executions`. A read that fails gives no reply field, and says the check failed.
 */
export async function checkReply(
  halt: ReplyHalt,
  projectId: string | null | undefined,
  fetchImpl: typeof fetch,
): Promise<ReplyAvailability | null> {
  if (!halt.taskId || !isReplyHalt(halt.reason)) return null;
  try {
    const query = new URLSearchParams({ taskId: halt.taskId, limit: '1' });
    if (projectId) query.set('projectId', projectId);
    const response = await fetchImpl(`/api/executions?${query.toString()}`);
    if (!response.ok) throw await daemonAnswer(response);
    const body = (await response.json()) as { data: ReplyTarget[] };
    return replyAvailability(halt, body.data[0] ?? null);
  } catch (error) {
    return { available: false, why: describeReadFailure(error), unchecked: true };
  }
}

/** What a retry is when the agent's own session cannot be answered. */
export const NEW_SESSION_RETRY_LABEL = 'Retry in a new session';

const NEW_SESSION_NOTE =
  'A retry starts the phase again in a new session, without this conversation.';

/** Why there is no reply field, and what the owner can do in its place. */
export function replyUnavailableText(check: { why: string; unchecked?: boolean }): string {
  const lead = check.unchecked
    ? 'Whether a reply is possible could not be checked'
    : 'A reply is not possible';
  return `${lead}: ${check.why}. ${NEW_SESSION_NOTE}`;
}

/** What the agent reads for a question the owner left blank: a blank is not an answer. */
export const UNANSWERED_QUESTION = 'Not answered yet. Leave this open; do not assume an answer.';

/**
 * The reply to an agent's listed questions: every question, in the agent's order, with the answer
 * typed for it, then anything else the owner wrote. With no answer at all it is only that text.
 */
export function composeQuestionReply(
  questions: readonly string[],
  answers: readonly (string | undefined)[],
  more = '',
): string {
  const extra = more.trim();
  const typed = questions.map((_question, index) => (answers[index] ?? '').trim());
  if (typed.every((answer) => answer === '')) return extra;
  const paired = questions.map(
    (question, index) =>
      `${index + 1}. ${question}\nAnswer: ${typed[index] || UNANSWERED_QUESTION}`,
  );
  return [
    'My answers to your questions, in the order you asked them:',
    ...paired,
    ...(extra ? [`Also: ${extra}`] : []),
  ].join('\n\n');
}

/** What a SESSION_LOST halt means for the owner. */
export const SESSION_LOST_TEXT = `The agent's session could not be continued: another session answered in its place, and that turn was stopped. Nothing further ran. ${NEW_SESSION_NOTE}`;
