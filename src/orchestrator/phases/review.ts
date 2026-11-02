import type { HarnessExecuteOptions } from '../../supervisor/types.js';
import { harnessFailureText } from '../../supervisor/invocation.js';
import fs from 'node:fs/promises';
import { evaluateReportReviewGate } from '../evaluator.js';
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
import { PHASE_BUILTIN_SKILL } from '../../types/phaseSkills.js';
import { withOperatorNote } from './operatorNote.js';
import { withReferenceRepositories } from './referenceRepositories.js';
import { withUnattendedRun } from './unattendedRun.js';
import { DrainStateMachine } from '../stateMachine.js';
import { resolveHarnessAdapter } from './refine.js';
import { parseTaskReviewHistory } from '../../catalog/reviewParser.js';
import { requireRepositoryDirectory } from '../repository.js';
import type { ReviewPhaseOptions, ReviewPhaseResult } from '../types.js';
import { failedExitHalt } from '../usageLimit.js';

/**
 * Builds the canonical review prompt for the target task document.
 * `operatorNote` is the note of the retry that started the phase, when it had one.
 */
export function buildReviewPrompt(
  taskFilePath: string,
  operatorNote?: string,
  /** The key of the stage's skill; the phase's built-in when the stage names none. */
  skill: string = PHASE_BUILTIN_SKILL.review,
): string {
  return withOperatorNote(`/${skill} ${taskFilePath}`, operatorNote);
}

/**
 * Executes the review phase by launching an isolated review harness adapter,
 * streaming output, and inspecting on-disk review history, confidence score, and status transitions.
 */
export async function runReviewPhase(options: ReviewPhaseOptions): Promise<ReviewPhaseResult> {
  const workingDirectory = requireRepositoryDirectory(options.workingDirectory);
  const stateMachine =
    options.stateMachine ?? new DrainStateMachine({ repoRoot: workingDirectory });

  // Pre-flight check: verify task file exists and is readable on disk before launching
  const initialDecision = await stateMachine.evaluateFile(options.taskFilePath);
  if (initialDecision.action === 'halt') {
    return {
      success: false,
      taskStatus: initialDecision.taskStatus,
      shouldHalt: true,
      haltReason: initialDecision.reason,
      exitCode: -1,
      stdout: '',
      stderr: '',
      durationMs: 0,
      error: initialDecision.message,
    };
  }

  // Resolve harness adapter (executes in fresh isolated context)
  const adapter = options.adapter ?? resolveHarnessAdapter(options.stageConfig, workingDirectory);

  // Construct prompt
  // The outcome report is asked for where the adapter's CLI can be asked.
  const request = requestOutcomeReport(
    adapter,
    withReferenceRepositories(
      withUnattendedRun(
        buildReviewPrompt(options.taskFilePath, options.operatorNote, options.skill),
      ),
      options.referenceRepositories,
    ),
    workingDirectory,
    options.outcomeSchemaDir,
    'review',
  );
  const prompt = request.prompt;

  // Construct execute options
  const parameters = parseStageParameters(options.stageConfig?.parameters);
  const executeOptions: HarnessExecuteOptions = {
    ...parameters,
    timeoutMs: options.timeoutMs ?? parameters.timeoutMs ?? DEFAULT_PHASE_TIMEOUT_MS,
    onStdoutChunk: options.onStdoutChunk,
    onStderrChunk: options.onStderrChunk,
    model: options.stageConfig?.model,
    reasoningEffort: options.stageConfig?.effort,
    referenceRepositories: options.referenceRepositories,
    ...request.options,
  };

  const startTime = Date.now();
  let executionResult: {
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    timedOut: boolean;
    failure: string;
  };

  let report: OutcomeReport | null;
  let invalidOutcome: boolean;

  try {
    const res = await adapter.execute(prompt, workingDirectory, executeOptions);
    // A run that was not asked gave no report, whatever its last message looks like.
    ({ report, invalid: invalidOutcome } = parseRequestedOutcomeReport(
      request.requested,
      res.structuredOutput,
      'review',
    ));
    executionResult = {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs ?? Date.now() - startTime,
      timedOut: res.timedOut === true,
      failure: harnessFailureText(res),
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      taskStatus: initialDecision.taskStatus,
      shouldHalt: true,
      haltReason: 'HARNESS_EXECUTION_FAILED',
      exitCode: 1,
      stdout: '',
      stderr: errorMsg,
      durationMs,
      error: errorMsg,
    };
  }

  // The time limit decides before the exit code or the report does: a stopped CLI may exit 0.
  if (executionResult.timedOut) {
    return applyOutcomeReport<ReviewPhaseResult>(
      {
        success: false,
        taskStatus: initialDecision.taskStatus,
        shouldHalt: true,
        haltReason: 'HARNESS_EXECUTION_FAILED',
        exitCode: executionResult.exitCode,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs: executionResult.durationMs,
        error: phaseTimeoutMessage('review', executeOptions.timeoutMs),
      },
      report,
      invalidOutcome,
    );
  }

  const durationMs = executionResult.durationMs;

  // Non-zero exit code failure
  if (executionResult.exitCode !== 0) {
    return applyOutcomeReport<ReviewPhaseResult>(
      {
        success: false,
        taskStatus: initialDecision.taskStatus,
        shouldHalt: true,
        exitCode: executionResult.exitCode,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        ...failedExitHalt(
          executionResult.failure,
          options.stageConfig?.harness,
          `Review harness process failed with exit code ${executionResult.exitCode}: ${executionResult.failure}`,
        ),
      },
      report,
      invalidOutcome,
    );
  }

  // Parse review history, confidence, and comments from disk
  const reviewHistory = await parseTaskReviewHistory(options.taskFilePath, {
    filePath: options.taskFilePath,
    writeupFilePath: options.writeupFilePath,
  });

  const confidence = reviewHistory.latestConfidence;
  const verdict = reviewHistory.latestVerdict;
  const commentsCount = reviewHistory.comments.length;

  // Evaluate post-execution on-disk state via state machine
  const postDecision = await stateMachine.evaluateFile(options.taskFilePath);

  // If state machine signaled a halt (e.g. NEEDS_CLARIFICATION, REWORK_CAP_EXCEEDED)
  if (postDecision.action === 'halt') {
    return applyOutcomeReport<ReviewPhaseResult>(
      {
        success: false,
        taskStatus: postDecision.taskStatus,
        shouldHalt: true,
        haltReason: postDecision.reason,
        clarificationQuestions: postDecision.clarificationQuestions,
        confidence,
        verdict,
        commentsCount,
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        error: postDecision.message,
      },
      report,
      invalidOutcome,
    );
  }

  // A QA badge counts only when the report's newest review is a passing score >= 90
  if (postDecision.taskStatus === 'QA') {
    const gate = evaluateReportReviewGate(await fs.readFile(options.taskFilePath, 'utf-8'), {
      threshold: options.confidenceThreshold,
    });
    if (!gate.authorized) {
      return applyOutcomeReport<ReviewPhaseResult>(
        {
          success: false,
          taskStatus: 'QA',
          shouldHalt: true,
          haltReason: gate.haltReason,
          confidence: gate.score ?? undefined,
          verdict: gate.latestReview ?? verdict,
          commentsCount,
          exitCode: 0,
          stdout: executionResult.stdout,
          stderr: executionResult.stderr,
          durationMs,
          error: gate.message,
        },
        report,
        invalidOutcome,
      );
    }
    return applyOutcomeReport<ReviewPhaseResult>(
      {
        success: true,
        taskStatus: 'QA',
        shouldHalt: false,
        confidence: gate.score ?? undefined,
        verdict: 'Promoted to QA',
        commentsCount,
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
      },
      report,
      invalidOutcome,
    );
  }

  // If returned to In progress (changes requested for rework)
  if (postDecision.taskStatus === 'In progress') {
    return applyOutcomeReport<ReviewPhaseResult>(
      {
        success: true,
        taskStatus: 'In progress',
        shouldHalt: false,
        confidence,
        verdict: verdict ?? 'Changes requested',
        commentsCount,
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
      },
      report,
      invalidOutcome,
    );
  }

  // If status is still In Review without transitioning
  if (postDecision.taskStatus === 'In Review') {
    return applyOutcomeReport<ReviewPhaseResult>(
      {
        success: false,
        taskStatus: 'In Review',
        shouldHalt: true,
        haltReason: 'STATUS_UNCHANGED',
        confidence,
        verdict,
        commentsCount,
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        error: `Task status remained 'In Review' after review process completed with exit code 0`,
      },
      report,
      invalidOutcome,
    );
  }

  // Any other status (e.g. Open, Done, etc.)
  return applyOutcomeReport<ReviewPhaseResult>(
    {
      success: false,
      taskStatus: postDecision.taskStatus,
      shouldHalt: true,
      haltReason: 'UNEXPECTED_STATUS',
      confidence,
      verdict,
      commentsCount,
      exitCode: 0,
      stdout: executionResult.stdout,
      stderr: executionResult.stderr,
      durationMs,
      error: `Unexpected task status '${postDecision.taskStatus}' after review phase`,
    },
    report,
    invalidOutcome,
  );
}
