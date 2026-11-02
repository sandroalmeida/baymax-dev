import { harnessFailureText } from '../../supervisor/invocation.js';
import type { HarnessExecuteOptions } from '../../supervisor/types.js';
import { DrainStateMachine } from '../stateMachine.js';
import { requireRepositoryDirectory } from '../repository.js';
import {
  DEFAULT_PHASE_TIMEOUT_MS,
  parseStageParameters,
  phaseTimeoutMessage,
} from '../stageParameters.js';
import {
  applyOutcomeReport,
  parseRequestedOutcomeReport,
  requestOutcomeReport,
  type OutcomeReport,
} from '../outcomeReport.js';
import type { ReplyPhaseOptions, ReplyPhaseResult, TaskStatus } from '../types.js';
import { withReferenceRepositories } from './referenceRepositories.js';
import { failedExitHalt } from '../usageLimit.js';

/**
 * The halts an operator may answer in the agent's own session. The git and finalize halts and the
 * review halts keep their own actions, a clarification has `clarify`, and a lost session has no
 * session left to answer in.
 */
export const REPLYABLE_HALT_REASONS: readonly string[] = [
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

export function isReplyableHalt(reason: string | undefined): boolean {
  return reason !== undefined && REPLYABLE_HALT_REASONS.includes(reason);
}

/** The badge each phase must leave: a reply turn is held to the phase it continues. */
const EXPECTED_STATUSES: Record<ReplyPhaseOptions['phase'], readonly TaskStatus[]> = {
  refine: ['Ready'],
  implement: ['In Review'],
  review: ['QA', 'In progress'],
  rework: ['In Review'],
};

/**
 * Continues a halted phase's own session with the operator's reply. The phase is not started
 * again: the reply is the session's next message. The outcome instruction follows it only when
 * the adapter is asked for a report, as for a phase prompt; an adapter that takes no schema
 * (OpenCode, home-lab) is sent the reply alone. The turn is then judged as the phase would be:
 * the time limit and the exit code, a halt read from the report, the badge the phase must leave,
 * and the outcome report when one was requested. A turn another session answered is never
 * judged: it halts as SESSION_LOST.
 */
export async function runReplyPhase(options: ReplyPhaseOptions): Promise<ReplyPhaseResult> {
  const workingDirectory = requireRepositoryDirectory(options.workingDirectory);
  const stateMachine =
    options.stateMachine ?? new DrainStateMachine({ repoRoot: workingDirectory });
  // There is no reply without a session: nothing here may start a new one.
  if (!options.sessionId) throw new Error('A reply needs the session ID it continues');
  if (!options.adapter.resumesSessions) {
    throw new Error(`${options.adapter.name} cannot continue a session`);
  }

  const request = requestOutcomeReport(
    options.adapter,
    // Named again: a reference added since the session started is news to it.
    withReferenceRepositories(options.message, options.referenceRepositories),
    workingDirectory,
    options.outcomeSchemaDir,
    // A reply turn of a review reports as a review does.
    options.phase === 'review' ? 'review' : undefined,
  );
  const parameters = parseStageParameters(options.stageConfig?.parameters);
  const executeOptions: HarnessExecuteOptions = {
    ...parameters,
    timeoutMs: options.timeoutMs ?? parameters.timeoutMs ?? DEFAULT_PHASE_TIMEOUT_MS,
    onStdoutChunk: options.onStdoutChunk,
    onStderrChunk: options.onStderrChunk,
    model: options.stageConfig?.model,
    reasoningEffort: options.stageConfig?.effort,
    referenceRepositories: options.referenceRepositories,
    sandbox: options.stageConfig?.sandbox,
    ...request.options,
    resumeSessionId: options.sessionId,
    maxBudgetUsd: options.maxBudgetUsd,
  };

  const before = await stateMachine.evaluateFile(options.taskFilePath);
  const startTime = Date.now();
  let report: OutcomeReport | null = null;
  let invalidOutcome = false;
  const halted = (
    haltReason: ReplyPhaseResult['haltReason'],
    error: string,
    run: { exitCode: number; stdout: string; stderr: string; durationMs: number },
    taskStatus: TaskStatus = before.taskStatus,
    clarificationQuestions?: string[],
  ): ReplyPhaseResult =>
    applyOutcomeReport<ReplyPhaseResult>(
      {
        success: false,
        shouldHalt: true,
        haltReason,
        error,
        taskStatus,
        clarificationQuestions,
        ...run,
      },
      report,
      invalidOutcome,
    );

  let res;
  try {
    res = await options.adapter.execute(request.prompt, workingDirectory, executeOptions);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return halted('HARNESS_EXECUTION_FAILED', error, {
      exitCode: 1,
      stdout: '',
      stderr: error,
      durationMs: Date.now() - startTime,
    });
  }
  // A run that was not asked gave no report, whatever its last message looks like.
  ({ report, invalid: invalidOutcome } = parseRequestedOutcomeReport(
    request.requested,
    res.structuredOutput,
    options.phase === 'review' ? 'review' : undefined,
  ));
  const run = {
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs: res.durationMs ?? Date.now() - startTime,
  };

  // Another session answered and the process was stopped: its exit code says nothing more.
  if (res.sessionLost?.reported) {
    return halted(
      'SESSION_LOST',
      `The reply was answered by session ${res.sessionLost.reported}, not ${res.sessionLost.expected}; the process was stopped`,
      run,
    );
  }
  // The time limit decides before the exit code or the report does: a stopped CLI may exit 0.
  if (res.timedOut === true) {
    return halted(
      'HARNESS_EXECUTION_FAILED',
      phaseTimeoutMessage('reply', executeOptions.timeoutMs),
      run,
    );
  }
  if (res.exitCode !== 0) {
    const failed = failedExitHalt(
      harnessFailureText(res),
      options.stageConfig?.harness,
      `Reply harness process failed with exit code ${res.exitCode}: ${harnessFailureText(res)}`,
    );
    return halted(failed.haltReason, failed.error, run);
  }
  if (res.sessionLost) {
    return halted(
      'SESSION_LOST',
      `The reply ended without naming its session, so it cannot be shown to have continued ${res.sessionLost.expected}`,
      run,
    );
  }

  const after = await stateMachine.evaluateFile(options.taskFilePath);
  // An In progress report with no review round is this phase's badge left unchanged, as below.
  if (after.action === 'halt' && after.reason !== 'INTERRUPTED_IMPLEMENTATION') {
    return halted(after.reason, after.message, run, after.taskStatus, after.clarificationQuestions);
  }
  if (!EXPECTED_STATUSES[options.phase].includes(after.taskStatus)) {
    return halted(
      'STATUS_UNCHANGED',
      `Task status remained '${after.taskStatus}' after the reply turn of ${options.phase} completed with exit code 0`,
      run,
      after.taskStatus,
    );
  }
  return applyOutcomeReport<ReplyPhaseResult>(
    { success: true, shouldHalt: false, taskStatus: after.taskStatus, ...run },
    report,
    invalidOutcome,
  );
}
