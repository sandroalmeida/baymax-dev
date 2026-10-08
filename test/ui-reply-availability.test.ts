import { describe, expect, it, vi } from 'vitest';
import { REPLYABLE_HALT_REASONS } from '../src/orchestrator/phases/reply.js';
import { replyCommand } from '../src/supervisor/compatibility.js';
import {
  REPLY_HALT_REASONS,
  SESSION_LOST_TEXT,
  checkReply,
  harnessContinuesSessions,
  isReplyHalt,
  replyAvailability,
  replyUnavailableText,
  type ReplyTarget,
} from '../ui/src/replyAvailability.js';

const HALTED: ReplyTarget = {
  id: 'e-halted',
  state: 'finished',
  harness: 'claude',
  haltReason: 'NEEDS_OWNER_DECISION',
  sessionId: 'session-1',
};
const halt = { taskId: 'A1', reason: 'NEEDS_OWNER_DECISION', executionId: 'e-halted' };

describe('whether a halt can be answered with a reply (M8.4·2)', () => {
  describe('the UI’s copies of the daemon’s rules', () => {
    it('lists the same halt reasons as the daemon', () => {
      expect([...REPLY_HALT_REASONS]).toEqual([...REPLYABLE_HALT_REASONS]);
      expect(REPLY_HALT_REASONS.length).toBe(7);
      for (const reason of REPLYABLE_HALT_REASONS) expect(isReplyHalt(reason)).toBe(true);
    });

    it('says a harness continues sessions exactly when the daemon has a reply command for it', () => {
      const answers = new Map<string, boolean>();
      for (const harness of [
        'claude',
        'claude-code',
        'codex',
        'opencode',
        'homelab',
        'Claude',
        'CODEX',
        'some-other-cli',
      ]) {
        const daemon = replyCommand({ harness, model: 'm' }) !== null;
        expect(harnessContinuesSessions(harness), harness).toBe(daemon);
        answers.set(harness, daemon);
      }
      // Both answers occur, so the comparison above is not one of a constant with itself.
      expect(answers.get('claude')).toBe(true);
      expect(answers.get('claude-code')).toBe(true);
      expect(answers.get('codex')).toBe(true);
      expect(answers.get('opencode')).toBe(false);
      expect(answers.get('homelab')).toBe(false);
      expect(answers.get('some-other-cli')).toBe(false);
    });
  });

  describe('replyAvailability', () => {
    it('offers a reply to the execution a halt followed', () => {
      expect(replyAvailability(halt, HALTED)).toEqual({ available: true, executionId: 'e-halted' });
      expect(replyAvailability(halt, { ...HALTED, harness: 'codex' })).toEqual({
        available: true,
        executionId: 'e-halted',
      });
    });

    it('offers a reply to the newest execution when the halt was read from the report', () => {
      expect(
        replyAvailability(
          { taskId: 'A1', reason: 'BLOCKED_SELF_CHECK', readFromReport: true },
          HALTED,
        ),
      ).toEqual({ available: true, executionId: 'e-halted' });
    });

    it('is not about a halt that a reply does not answer', () => {
      for (const reason of [
        'REVIEW_GATE_FAILED',
        'REWORK_CAP_EXCEEDED',
        'FOREIGN_GIT_CONFLICT',
        'NEEDS_CLARIFICATION',
        'SESSION_LOST',
        'GIT_PUSH_FAILED',
        undefined,
      ]) {
        expect(replyAvailability({ ...halt, reason }, HALTED), String(reason)).toBeNull();
        expect(isReplyHalt(reason)).toBe(false);
      }
    });

    it('says why when there is no run, or the newest one is still going', () => {
      expect(replyAvailability(halt, null)).toEqual({
        available: false,
        why: 'this task has no run to reply to',
      });
      expect(replyAvailability(halt, { ...HALTED, state: 'running' })).toEqual({
        available: false,
        why: "the task's newest run is still going",
      });
    });

    it('says why when the last turn was answered by another session', () => {
      const check = replyAvailability(halt, { ...HALTED, haltReason: 'SESSION_LOST' });
      expect(check).toEqual({
        available: false,
        why: "the last turn was answered by another session, so the agent's session cannot be continued from it",
      });
    });

    it('says why when the halt did not follow the newest execution', () => {
      const why = "this halt did not follow an agent's run";
      // A halt raised in finalize names no execution; the newest record may hold the same reason.
      expect(
        replyAvailability({ taskId: 'A1', reason: 'HARNESS_EXECUTION_FAILED' }, HALTED),
      ).toEqual({
        available: false,
        why,
      });
      expect(replyAvailability({ ...halt, executionId: 'e-older' }, HALTED)).toEqual({
        available: false,
        why,
      });
      expect(
        replyAvailability({ ...halt, executionId: undefined, readFromReport: false }, HALTED),
      ).toEqual({ available: false, why });
    });

    it('says why when the run stored no session ID', () => {
      for (const sessionId of [null, '']) {
        expect(replyAvailability(halt, { ...HALTED, sessionId })).toEqual({
          available: false,
          why: 'the halted run stored no session ID',
        });
      }
    });

    it('says why when the harness cannot continue a session, naming it', () => {
      expect(replyAvailability(halt, { ...HALTED, harness: 'opencode' })).toEqual({
        available: false,
        why: 'opencode sessions cannot be continued',
      });
    });

    it('gives the first failing check, in the daemon’s order', () => {
      const worst: ReplyTarget = {
        id: 'e-other',
        state: 'running',
        harness: 'opencode',
        haltReason: 'SESSION_LOST',
        sessionId: null,
      };
      const why = (target: ReplyTarget) => (replyAvailability(halt, target) as { why: string }).why;
      expect(why(worst)).toContain('still going');
      expect(why({ ...worst, state: 'finished' })).toContain('answered by another session');
      expect(why({ ...worst, state: 'finished', haltReason: null })).toContain('did not follow');
      expect(why({ ...worst, state: 'finished', haltReason: null, id: 'e-halted' })).toContain(
        'no session ID',
      );
      expect(
        why({ ...worst, state: 'finished', haltReason: null, id: 'e-halted', sessionId: 's' }),
      ).toContain('opencode sessions');
    });
  });

  describe('checkReply', () => {
    const answering = (data: unknown, status = 200) =>
      vi.fn(async () => new Response(JSON.stringify(data), { status })) as unknown as typeof fetch;

    it('reads the task’s newest execution, and only that one', async () => {
      const fetchImpl = answering({ data: [HALTED] });
      expect(await checkReply(halt, 'p1', fetchImpl)).toEqual({
        available: true,
        executionId: 'e-halted',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl).toHaveBeenCalledWith('/api/executions?taskId=A1&limit=1&projectId=p1');
    });

    it('judges the first record, which is the newest', async () => {
      const older = { ...HALTED, id: 'e-older' };
      expect(await checkReply(halt, null, answering({ data: [older, HALTED] }))).toEqual({
        available: false,
        why: "this halt did not follow an agent's run",
      });
      expect(await checkReply(halt, null, answering({ data: [] }))).toEqual({
        available: false,
        why: 'this task has no run to reply to',
      });
    });

    it('asks nothing for a halt a reply does not answer, or one tied to no task', async () => {
      const fetchImpl = answering({ data: [HALTED] });
      expect(
        await checkReply({ ...halt, reason: 'REVIEW_GATE_FAILED' }, 'p1', fetchImpl),
      ).toBeNull();
      expect(await checkReply({ ...halt, reason: 'SESSION_LOST' }, 'p1', fetchImpl)).toBeNull();
      expect(await checkReply({ ...halt, taskId: undefined }, 'p1', fetchImpl)).toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('offers no reply when the check cannot be made, and says what the daemon answered', async () => {
      expect(
        await checkReply(
          halt,
          'p1',
          answering({ error: { message: 'Execution records are unavailable' } }, 503),
        ),
      ).toEqual({
        available: false,
        unchecked: true,
        why: 'The daemon answered with an error: Execution records are unavailable',
      });
      const down = vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch;
      expect(await checkReply(halt, 'p1', down)).toEqual({
        available: false,
        unchecked: true,
        why: 'The daemon is unreachable: Failed to fetch',
      });
    });
  });

  describe('the words shown in place of the reply field', () => {
    it('gives the reason and says what a retry is', () => {
      expect(replyUnavailableText({ why: 'the halted run stored no session ID' })).toBe(
        'A reply is not possible: the halted run stored no session ID. A retry starts the phase again in a new session, without this conversation.',
      );
      expect(
        replyUnavailableText({
          why: 'The daemon is unreachable: Failed to fetch',
          unchecked: true,
        }),
      ).toBe(
        'Whether a reply is possible could not be checked: The daemon is unreachable: Failed to fetch. A retry starts the phase again in a new session, without this conversation.',
      );
    });

    it('says a lost session could not be continued and that nothing further ran', () => {
      expect(SESSION_LOST_TEXT).toContain("The agent's session could not be continued");
      expect(SESSION_LOST_TEXT).toContain('Nothing further ran.');
      expect(SESSION_LOST_TEXT).toContain('in a new session, without this conversation');
    });
  });
});
