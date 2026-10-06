import type { HarnessExecuteOptions } from '../../supervisor/types.js';
import { harnessFailureText } from '../../supervisor/invocation.js';
import {
  DEFAULT_PHASE_TIMEOUT_MS,
  parseStageParameters,
  phaseTimeoutMessage,
} from '../stageParameters.js';
import { DrainStateMachine } from '../stateMachine.js';
import { resolveHarnessAdapter } from './refine.js';
import { execGit } from '../../catalog/git.js';
import { requireRepositoryDirectory } from '../repository.js';
import type { ReworkPhaseOptions, ReworkPhaseResult } from '../types.js';

/**
 * Builds the canonical rework prompt for the target task document.
 */
export function buildReworkPrompt(taskFilePath: string): string {
  return `/address-report-review ${taskFilePath}`;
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
  const prompt = buildReworkPrompt(options.taskFilePath);

  // Construct execute options
  const parameters = parseStageParameters(options.stageConfig?.parameters);
  const executeOptions: HarnessExecuteOptions = {
    ...parameters,
    timeoutMs: options.timeoutMs ?? parameters.timeoutMs ?? DEFAULT_PHASE_TIMEOUT_MS,
    onStdoutChunk: options.onStdoutChunk,
    onStderrChunk: options.onStderrChunk,
    model: options.stageConfig?.model,
    reasoningEffort: options.stageConfig?.effort,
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

  try {
    const res = await adapter.execute(prompt, workingDirectory, executeOptions);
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
    return {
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
    };
  }

  const durationMs = executionResult.durationMs;

  // Process non-zero exit code failure
  if (executionResult.exitCode !== 0) {
    return {
      success: false,
      taskStatus: initialDecision.taskStatus,
      shouldHalt: true,
      haltReason: 'HARNESS_EXECUTION_FAILED',
      exitCode: executionResult.exitCode,
      stdout: executionResult.stdout,
      stderr: executionResult.stderr,
      durationMs,
      initialCommitSha,
      error: `Rework harness process failed with exit code ${executionResult.exitCode}: ${executionResult.failure}`,
    };
  }

  // Inspect git commit status post-execution to enforce on-main uncommitted invariant
  let finalCommitSha: string | undefined;
  if (!options.skipGitCheck) {
    try {
      const { stdout } = await execGit(['rev-parse', 'HEAD'], { cwd: workingDirectory });
      finalCommitSha = stdout.trim();
      if (initialCommitSha && finalCommitSha !== initialCommitSha) {
        return {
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
        };
      }
    } catch {
      // Non-git directory
    }
  }

  // Pure on-disk post-evaluation via state machine
  const postDecision = await stateMachine.evaluateFile(options.taskFilePath);

  // If state machine signaled a halt (e.g. BLOCKED_SELF_CHECK, NEEDS_CLARIFICATION, REWORK_CAP_EXCEEDED)
  if (postDecision.action === 'halt') {
    return {
      success: false,
      taskStatus: postDecision.taskStatus,
      shouldHalt: true,
      haltReason: postDecision.reason,
      exitCode: executionResult.exitCode,
      stdout: executionResult.stdout,
      stderr: executionResult.stderr,
      durationMs,
      initialCommitSha,
      finalCommitSha,
      error: postDecision.message,
    };
  }

  // If successfully returned to In Review
  if (postDecision.taskStatus === 'In Review') {
    return {
      success: true,
      taskStatus: 'In Review',
      shouldHalt: false,
      exitCode: 0,
      stdout: executionResult.stdout,
      stderr: executionResult.stderr,
      durationMs,
      initialCommitSha,
      finalCommitSha,
    };
  }

  // If status is still In progress without transitioning to In Review
  if (postDecision.taskStatus === 'In progress') {
    return {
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
    };
  }

  // Any other status (e.g. Open, Ready, etc.)
  return {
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
  };
}
