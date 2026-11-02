import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OUTCOME_INSTRUCTION,
  OUTCOME_REPORT_SCHEMA,
  type OutcomeReport,
} from '../src/orchestrator/outcomeReport.js';
import {
  REPLYABLE_HALT_REASONS,
  isReplyableHalt,
  runReplyPhase,
} from '../src/orchestrator/phases/reply.js';
import type { HaltReason, ReplyPhaseOptions } from '../src/orchestrator/types.js';
import type {
  HarnessAdapter,
  HarnessExecuteOptions,
  HarnessExecutionResult,
} from '../src/supervisor/types.js';

const ASKS: OutcomeReport = {
  outcome: 'needs_owner_decision',
  summary: 'Two tables fit.',
  questions: ['Which table?'],
};
const COMPLETED: OutcomeReport = { outcome: 'completed', summary: 'Done.', questions: [] };
const BAD = `<div class="callout callout--bad"><b>Review 2026-10-01 — confidence 70</b></div>`;

/** A reply turn: the halted phase's own session, continued with the operator's message (M8.4·1). */
describe('runReplyPhase', () => {
  let dir: string;
  let taskFilePath: string;

  const write = (status: string, extra = '') =>
    fs.writeFile(
      taskFilePath,
      `<html><body><main><header><div class="meta-row">
<span><b>Status</b> <span class="badge">${status}</span></span></div></header>
${extra}</main></body></html>`,
      'utf8',
    );

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-reply-phase-'));
    taskFilePath = path.join(dir, 'task-a.html');
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  /** An adapter that leaves the report as told and returns `result`. */
  const adapterFor = (run: {
    leaves?: [string, string?];
    result?: Partial<HarnessExecutionResult>;
    resumes?: boolean;
    takesSchema?: boolean;
    throws?: Error;
  }) => {
    const calls: { prompt: string; cwd: string; options?: HarnessExecuteOptions }[] = [];
    const adapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Mock Claude',
      ...(run.takesSchema === false ? {} : { outputSchemaAs: 'argument' as const }),
      ...(run.resumes === false ? {} : { resumesSessions: true }),
      execute: async (prompt, cwd, options) => {
        calls.push({ prompt, cwd, options });
        if (run.throws) throw run.throws;
        if (run.leaves) await write(...run.leaves);
        return { exitCode: 0, stdout: 'out', stderr: '', durationMs: 5, ...run.result };
      },
    };
    return { adapter, calls };
  };

  const reply = async (
    phase: ReplyPhaseOptions['phase'],
    before: [string, string?],
    run: Parameters<typeof adapterFor>[0],
    extra: Partial<ReplyPhaseOptions> = {},
  ) => {
    await write(...before);
    const { adapter, calls } = adapterFor(run);
    const result = await runReplyPhase({
      phase,
      taskFilePath,
      workingDirectory: dir,
      adapter,
      message: 'Use the executions table.',
      sessionId: 'session-1',
      stageConfig: {
        harness: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        sandbox: 'acceptEdits',
      },
      ...extra,
    });
    return { result, calls };
  };

  it.each(['live', 'ci-only', undefined, 'tests'] as const)(
    'holds a review’s reply turn to the review schema: verification %s (M9.3·2)',
    async (verification) => {
      const { result, calls } = await reply('review', ['In Review', ''], {
        leaves: ['In progress', BAD],
        result: {
          structuredOutput: {
            ...COMPLETED,
            ...(verification === undefined ? {} : { verification }),
          },
        },
      });
      expect(JSON.stringify(calls[0]!.options!.outputSchema)).toContain('"verification"');
      if (verification === 'live' || verification === 'ci-only') {
        expect(result).toMatchObject({ outcomeReport: { ...COMPLETED, verification } });
        expect(result.haltReason).not.toBe('INVALID_OUTCOME_REPORT');
      } else {
        // No level, or one the schema does not list: the turn's report does not hold.
        expect(result).toMatchObject({
          shouldHalt: true,
          haltReason: 'INVALID_OUTCOME_REPORT',
          outcomeReport: null,
        });
      }
    },
  );

  it.each([
    ['refine', 'Open', 'Ready'],
    ['implement', 'Ready', 'In Review'],
    ['review', 'In Review', 'In progress'],
    ['rework', 'In progress', 'In Review'],
  ] as const)(
    'rejects an invalid requested reply for %s after its badge changes',
    async (phase, before, after) => {
      const { result } = await reply(phase, [before, phase === 'rework' ? BAD : ''], {
        leaves: [after, phase === 'review' || phase === 'rework' ? BAD : ''],
        result: { structuredOutput: { outcome: 'done', summary: 'invalid reply', questions: [] } },
      });
      expect(result).toMatchObject({
        success: false,
        shouldHalt: true,
        haltReason: 'INVALID_OUTCOME_REPORT',
        taskStatus: after,
        exitCode: 0,
        stdout: 'out',
        durationMs: 5,
        outcomeReport: null,
      });
    },
  );
  it('retains session and timeout safety priority over invalid reply validation', async () => {
    for (const native of [
      { timedOut: true },
      { sessionLost: { expected: 'session-1', reported: 'wrong' } },
    ]) {
      const { result } = await reply('refine', ['Open'], {
        leaves: ['Ready'],
        result: { ...native, structuredOutput: null },
      });
      expect(result.haltReason).toBe(
        'timedOut' in native ? 'HARNESS_EXECUTION_FAILED' : 'SESSION_LOST',
      );
    }
  });
  it('sends the reply as the session’s next message, with what the session ran with', async () => {
    const { result, calls } = await reply('refine', ['Open'], {
      leaves: ['Ready'],
      result: { structuredOutput: COMPLETED },
    });
    expect(calls).toHaveLength(1);
    // The reply, then the outcome instruction: never the phase's slash command.
    expect(calls[0]!.prompt).toBe(`Use the executions table.\n\n${OUTCOME_INSTRUCTION}`);
    expect(calls[0]!.cwd).toBe(dir);
    expect(calls[0]!.options).toMatchObject({
      resumeSessionId: 'session-1',
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
      sandbox: 'acceptEdits',
      outputSchema: OUTCOME_REPORT_SCHEMA,
    });
    expect(calls[0]!.options!.timeoutMs).toBe(60 * 60 * 1000);
    expect(result).toMatchObject({
      success: true,
      shouldHalt: false,
      taskStatus: 'Ready',
      outcomeReport: COMPLETED,
    });
  });

  it('takes the stage’s time limit, and asks nothing of an adapter that takes no schema', async () => {
    const { result, calls } = await reply(
      'refine',
      ['Open'],
      { leaves: ['Ready'], takesSchema: false, result: { structuredOutput: ASKS } },
      { stageConfig: { harness: 'claude', model: 'm', parameters: { timeoutMs: 1234 } } },
    );
    expect(calls[0]!.prompt).toBe('Use the executions table.');
    expect(calls[0]!.options!.timeoutMs).toBe(1234);
    expect(calls[0]!.options!.outputSchema).toBeUndefined();
    expect(calls[0]!.options!.resumeSessionId).toBe('session-1');
    // What it printed is not a report, so nothing halts the turn.
    expect(result).toMatchObject({ success: true, outcomeReport: null });
  });

  it('never runs without a session, or through an adapter that cannot continue one', async () => {
    await write('Open');
    const { adapter, calls } = adapterFor({ leaves: ['Ready'] });
    const base = {
      phase: 'refine' as const,
      taskFilePath,
      workingDirectory: dir,
      message: 'Go on.',
    };
    await expect(runReplyPhase({ ...base, adapter, sessionId: '' })).rejects.toThrow(/session ID/);
    const cannot = adapterFor({ leaves: ['Ready'], resumes: false });
    await expect(
      runReplyPhase({ ...base, adapter: cannot.adapter, sessionId: 'session-1' }),
    ).rejects.toThrow(/cannot continue a session/);
    expect(calls).toHaveLength(0);
    expect(cannot.calls).toHaveLength(0);
  });

  it.each([
    ['refine', ['Open'], ['Ready'], 'Ready'],
    ['implement', ['Ready'], ['In Review'], 'In Review'],
    ['implement', ['In progress'], ['In Review'], 'In Review'],
    ['review', ['In Review'], ['QA'], 'QA'],
    ['review', ['In Review'], ['In progress', BAD], 'In progress'],
    ['rework', ['In progress', BAD], ['In Review', BAD], 'In Review'],
  ] as const)(
    '%s from %j succeeds when the turn leaves %j',
    async (phase, before, leaves, status) => {
      const { result } = await reply(phase, [...before] as [string, string?], {
        leaves: [...leaves] as [string, string?],
      });
      expect(result).toMatchObject({ success: true, shouldHalt: false, taskStatus: status });
    },
  );

  it.each([
    ['refine', ['Open'], ['Open'], 'Open'],
    ['refine', ['Open'], ['In Review'], 'In Review'],
    ['implement', ['Ready'], ['Ready'], 'Ready'],
    // An implement cut off at In progress and answered: still there is the badge left alone.
    ['implement', ['In progress'], ['In progress'], 'In progress'],
    ['review', ['In Review'], ['In Review'], 'In Review'],
    ['rework', ['In progress', BAD], ['In progress', BAD], 'In progress'],
  ] as const)(
    '%s from %j halts as STATUS_UNCHANGED when the turn leaves %j',
    async (phase, before, leaves, status) => {
      const { result } = await reply(phase, [...before] as [string, string?], {
        leaves: [...leaves] as [string, string?],
        // A review's turn is held to the review schema, which also says how it verified (M9.3·2).
        result: {
          structuredOutput:
            phase === 'review' ? { ...COMPLETED, verification: 'ci-only' } : COMPLETED,
        },
      });
      expect(result).toMatchObject({
        success: false,
        shouldHalt: true,
        haltReason: 'STATUS_UNCHANGED',
        taskStatus: status,
        outcomeReport: COMPLETED,
      });
      expect(result.error).toContain(`remained '${status}' after the reply turn of ${phase}`);
    },
  );

  it('halts on the agent’s report by the rule of a phase, whatever the badge says', async () => {
    for (const leaves of [['Ready'], ['Open']] as [string][]) {
      const asked = await reply('refine', ['Open'], { leaves, result: { structuredOutput: ASKS } });
      expect(asked.result).toMatchObject({
        success: false,
        haltReason: 'NEEDS_OWNER_DECISION',
        error: 'The agent needs an owner decision: Two tables fit.',
        outcomeReport: ASKS,
      });
    }
    const stopped = await reply('refine', ['Open'], {
      leaves: ['Ready'],
      result: { structuredOutput: { outcome: 'halted', summary: 'No Docker.', questions: [] } },
    });
    expect(stopped.result).toMatchObject({ success: false, haltReason: 'AGENT_HALTED' });
  });

  it('halts as SESSION_LOST when another session answered, before the exit code is read', async () => {
    const { result } = await reply('refine', ['Open'], {
      leaves: ['Ready'],
      // The adapter stopped the process, so it did not exit 0; the report is not trusted either.
      result: {
        exitCode: 143,
        timedOut: true,
        structuredOutput: ASKS,
        sessionLost: { expected: 'session-1', reported: 'session-2' },
      },
    });
    expect(result).toMatchObject({ success: false, shouldHalt: true, haltReason: 'SESSION_LOST' });
    expect(result.error).toBe(
      'The reply was answered by session session-2, not session-1; the process was stopped',
    );
  });

  it('halts as SESSION_LOST when a turn that exited 0 named no session', async () => {
    const { result } = await reply('refine', ['Open'], {
      leaves: ['Ready'],
      result: {
        structuredOutput: COMPLETED,
        sessionLost: { expected: 'session-1', reported: null },
      },
    });
    expect(result).toMatchObject({ success: false, haltReason: 'SESSION_LOST' });
    expect(result.error).toContain('without naming its session');
    expect(result.error).toContain('session-1');
  });

  it('keeps a timed-out or failed turn’s reason whatever the report says', async () => {
    const timedOut = await reply('refine', ['Open'], {
      leaves: ['Ready'],
      result: { timedOut: true, structuredOutput: ASKS },
    });
    expect(timedOut.result).toMatchObject({
      success: false,
      haltReason: 'HARNESS_EXECUTION_FAILED',
      outcomeReport: ASKS,
    });
    expect(timedOut.result.error).toContain('time limit');
    const failed = await reply('refine', ['Open'], {
      leaves: ['Ready'],
      result: { exitCode: 3, stderr: 'boom', structuredOutput: ASKS },
    });
    expect(failed.result).toMatchObject({
      success: false,
      haltReason: 'HARNESS_EXECUTION_FAILED',
      exitCode: 3,
    });
    expect(failed.result.error).toContain('exit code 3');
    const thrown = await reply('refine', ['Open'], { throws: new Error('spawn failed') });
    expect(thrown.result).toMatchObject({
      success: false,
      haltReason: 'HARNESS_EXECUTION_FAILED',
      error: 'spawn failed',
    });
  });

  it('halts a reply turn on a usage limit with USAGE_LIMIT_REACHED (M10.3·5)', async () => {
    const limited = await reply('refine', ['Open'], {
      leaves: ['Open'],
      result: { exitCode: 1, stderr: 'Claude AI usage limit reached' },
    });
    expect(limited.result).toMatchObject({ success: false, haltReason: 'USAGE_LIMIT_REACHED' });
    expect(limited.result.error).toBe(
      'The claude account reached a usage limit: Claude AI usage limit reached',
    );
  });

  it('keeps a halt read from the report whatever the agent reports', async () => {
    const clarify = await reply('refine', ['Open'], {
      leaves: ['Needs clarification', '<!-- CLARIFY\n 1. Which database?\n-->'],
      result: { structuredOutput: ASKS },
    });
    expect(clarify.result).toMatchObject({
      success: false,
      haltReason: 'NEEDS_CLARIFICATION',
      clarificationQuestions: ['Which database?'],
      outcomeReport: ASKS,
    });
    const blocked = await reply('implement', ['Ready'], {
      leaves: [
        'In progress',
        '<div class="callout callout--warn"><b>Blocked on self-check</b></div>',
      ],
    });
    expect(blocked.result).toMatchObject({ success: false, haltReason: 'BLOCKED_SELF_CHECK' });
    const capped = await reply('review', ['In Review'], {
      leaves: ['In progress', `${BAD}${BAD}${BAD}`],
    });
    expect(capped.result).toMatchObject({ success: false, haltReason: 'REWORK_CAP_EXCEEDED' });
  });
});

describe('the halts a reply may answer', () => {
  it('are the agent’s own stops and nothing else', () => {
    expect([...REPLYABLE_HALT_REASONS].sort()).toEqual(
      [
        'AGENT_HALTED',
        'INVALID_OUTCOME_REPORT',
        'BLOCKED_SELF_CHECK',
        'BUDGET_LIMIT_REACHED',
        'ENVIRONMENT_LIMIT',
        'HARNESS_EXECUTION_FAILED',
        'INTERRUPTED_IMPLEMENTATION',
        'NEEDS_OWNER_DECISION',
        'STATUS_UNCHANGED',
        'UNEXPECTED_STATUS',
      ].sort(),
    );
    const refused: HaltReason[] = [
      // The review halts keep approve; a clarification has clarify; a lost session has none left.
      'REWORK_CAP_EXCEEDED',
      'REVIEW_GATE_FAILED',
      'MISSING_CONFIDENCE_SCORE',
      'INVALID_CONFIDENCE_SCORE',
      'NEEDS_CLARIFICATION',
      'SESSION_LOST',
      // Git and finalize.
      'UNAUTHORIZED_COMMITS_DETECTED',
      'FOREIGN_GIT_CONFLICT',
      'GIT_COMMIT_FAILED',
      'GIT_PUSH_FAILED',
      'MISSING_TASK_FILE',
    ];
    for (const reason of refused) expect(isReplyableHalt(reason)).toBe(false);
    for (const reason of REPLYABLE_HALT_REASONS) expect(isReplyableHalt(reason)).toBe(true);
    expect(isReplyableHalt(undefined)).toBe(false);
  });
});
