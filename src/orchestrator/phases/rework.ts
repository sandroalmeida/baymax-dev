import type { HarnessExecuteOptions } from '../../supervisor/types.js';
import { harnessFailureText } from '../../supervisor/invocation.js';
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
import { DrainStateMachine } from '../stateMachine.js';
import { resolveHarnessAdapter } from './refine.js';
import { execGit } from '../../catalog/git.js';
import { requireRepositoryDirectory } from '../repository.js';
import type { ReworkPhaseOptions, ReworkPhaseResult } from '../types.js';
import { failedExitHalt } from '../usageLimit.js';

/**
 * Builds the canonical rework prompt for the target task document.
 * `operatorNote` is the note of the retry that started the phase, when it had one.
 */
export function buildReworkPrompt(
  taskFilePath: string,
  operatorNote?: string,
  /** The key of the stage's skill; the phase's built-in when the stage names none. */
  skill: string = PHASE_BUILTIN_SKILL.rework,
): string {
  return withOperatorNote(`/${skill} ${taskFilePath}`, operatorNote);
}

/**
 * Executes the rework phase by dispatching the designated harness adapter with review feedback,
 * streaming output, verifying on-main uncommitted invariants, and asserting transitions back to In Review.
 */
export async function runReworkPhase(options: ReworkPhaseOptions): Promise<ReworkPhaseResult> {
  const workingDirectory = requireRepositoryDirectory(options.workingDirectory);
  const stateMachine =
    options.stateMachine ??
    new DrainStateMachine({
      repoRoot: workingDirectory,
      maxReworkRounds: options.maxReworkRounds,
    });

  // Pre-flight check: verify task file exists and evaluate status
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

  // Capture initial HEAD commit SHA if git checks enabled
  let initialCommitSha = options.initialCommitSha;
  if (!options.skipGitCheck && !initialCommitSha) {
    try {
      const { stdout } = await execGit(['rev-parse', 'HEAD'], { cwd: workingDirectory });
      initialCommitSha = stdout.trim();
    } catch {
      // Non-git directory or git error
    }
  }

  // Resolve harness adapter
  const adapter = options.adapter ?? resolveHarnessAdapter(options.stageConfig, workingDirectory);

  // Construct prompt
  // The outcome report is asked for where the adapter's CLI can be asked.
  const request = requestOutcomeReport(
    adapter,
    withReferenceRepositories(
      buildReworkPrompt(options.taskFilePath, options.operatorNote, options.skill),
      options.referenceRepositories,
    ),
    workingDirectory,
    options.outcomeSchemaDir,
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
      initialCommitSha,
      error: errorMsg,
    };
  }

  // The time limit decides before the exit code or the report does: a stopped CLI may exit 0.
  if (executionResult.timedOut) {
    return applyOutcomeReport<ReworkPhaseResult>(
      {
        success: false,
        taskStatus: initialDecision.taskStatus,
        shouldHalt: true,
        haltReason: 'HARNESS_EXECUTION_FAILED',
        exitCode: executionResult.exitCode,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs: executionResult.durationMs,
        initialCommitSha,
        error: phaseTimeoutMessage('rework', executeOptions.timeoutMs),
      },
      report,
      invalidOutcome,
    );
  }

  const durationMs = executionResult.durationMs;

  // Process non-zero exit code failure
  if (executionResult.exitCode !== 0) {
    return applyOutcomeReport<ReworkPhaseResult>(
      {
        success: false,
        taskStatus: initialDecision.taskStatus,
        shouldHalt: true,
        exitCode: executionResult.exitCode,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        initialCommitSha,
        ...failedExitHalt(
          executionResult.failure,
          options.stageConfig?.harness,
          `Rework harness process failed with exit code ${executionResult.exitCode}: ${executionResult.failure}`,
        ),
      },
      report,
      invalidOutcome,
    );
  }

  // Inspect git commit status post-execution to enforce on-main uncommitted invariant
  let finalCommitSha: string | undefined;
  if (!options.skipGitCheck) {
    try {
      const { stdout } = await execGit(['rev-parse', 'HEAD'], { cwd: workingDirectory });
      finalCommitSha = stdout.trim();
      if (initialCommitSha && finalCommitSha !== initialCommitSha) {
        return applyOutcomeReport<ReworkPhaseResult>(
          {
            success: false,
            taskStatus: 'In Review',
            shouldHalt: true,
            haltReason: 'UNAUTHORIZED_COMMITS_DETECTED',
            exitCode: 0,
            stdout: executionResult.stdout,
            stderr: executionResult.stderr,
            durationMs,
            initialCommitSha,
            finalCommitSha,
            error: `Halted: Unauthorized git commits detected on main during rework (HEAD moved from ${initialCommitSha} to ${finalCommitSha}). All rework changes must remain uncommitted.`,
          },
          report,
          invalidOutcome,
        );
      }
    } catch {
      // Non-git directory
    }
  }

  // Pure on-disk post-evaluation via state machine
  const postDecision = await stateMachine.evaluateFile(options.taskFilePath);

  // If state machine signaled a halt (e.g. BLOCKED_SELF_CHECK, NEEDS_CLARIFICATION, REWORK_CAP_EXCEEDED)
  if (postDecision.action === 'halt') {
    return applyOutcomeReport<ReworkPhaseResult>(
      {
        success: false,
        taskStatus: postDecision.taskStatus,
        shouldHalt: true,
        haltReason: postDecision.reason,
        clarificationQuestions: postDecision.clarificationQuestions,
        exitCode: executionResult.exitCode,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        initialCommitSha,
        finalCommitSha,
        error: postDecision.message,
      },
      report,
      invalidOutcome,
    );
  }

  // If successfully returned to In Review
  if (postDecision.taskStatus === 'In Review') {
    return applyOutcomeReport<ReworkPhaseResult>(
      {
        success: true,
        taskStatus: 'In Review',
        shouldHalt: false,
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        initialCommitSha,
        finalCommitSha,
      },
      report,
      invalidOutcome,
    );
  }

  // If status is still In progress without transitioning to In Review
  if (postDecision.taskStatus === 'In progress') {
    return applyOutcomeReport<ReworkPhaseResult>(
      {
        success: false,
        taskStatus: 'In progress',
        shouldHalt: true,
        haltReason: 'STATUS_UNCHANGED',
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        initialCommitSha,
        finalCommitSha,
        error: `Task status remained 'In progress' after rework process completed with exit code 0`,
      },
      report,
      invalidOutcome,
    );
  }

  // Any other status (e.g. Open, Ready, etc.)
  return applyOutcomeReport<ReworkPhaseResult>(
    {
      success: false,
      taskStatus: postDecision.taskStatus,
      shouldHalt: true,
      haltReason: 'UNEXPECTED_STATUS',
      exitCode: 0,
      stdout: executionResult.stdout,
      stderr: executionResult.stderr,
      durationMs,
      initialCommitSha,
      finalCommitSha,
      error: `Unexpected task status '${postDecision.taskStatus}' after rework phase`,
    },
    report,
    invalidOutcome,
  );
}
