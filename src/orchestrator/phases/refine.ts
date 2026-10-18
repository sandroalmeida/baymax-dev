import type { HarnessAdapter, HarnessExecuteOptions } from '../../supervisor/types.js';
import { harnessFailureText } from '../../supervisor/invocation.js';
import type { ProcessSupervisor } from '../../supervisor/supervisor.js';
import { ClaudeCodeAdapter } from '../../supervisor/adapters/claude.js';
import { CodexAdapter } from '../../supervisor/adapters/codex.js';
import { OpenCodeAdapter } from '../../supervisor/adapters/opencode.js';
import { HomeLabAdapter } from '../../supervisor/adapters/homelab.js';
import { effectiveHomeLabEndpoint } from '../../types/homeLabRoute.js';
import { AgyAdapter } from '../../supervisor/adapters/agy.js';
import { DrainStateMachine } from '../stateMachine.js';
import { requireRepositoryDirectory } from '../repository.js';
import { InvalidStageSandboxError, sandboxProblem } from '../../types/sandbox.js';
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
import type { ClaudeConnectionRegistry } from '../../supervisor/claudeConnections.js';
import type {
  PipelineStageConfig,
  RefinementPhaseOptions,
  RefinementPhaseResult,
} from '../types.js';
import { failedExitHalt } from '../usageLimit.js';

export const SUPPORTED_HARNESSES = ['claude', 'claude-code', 'codex', 'opencode', 'homelab', 'agy'];

/** A pipeline stage names a harness Baymax has no adapter for; dispatch must stop, not guess. */
export class UnsupportedHarnessError extends Error {
  constructor(readonly harness: string) {
    super(
      `Unsupported harness "${harness}"; supported harnesses: ${SUPPORTED_HARNESSES.join(', ')}`,
    );
  }
}

/**
 * Resolves or instantiates the appropriate harness adapter according to the stage configuration.
 */
export function resolveHarnessAdapter(
  stageConfig?: PipelineStageConfig,
  _workingDirectory?: string,
  supervisor?: ProcessSupervisor,
  claudeConnections?: ClaudeConnectionRegistry | null,
): HarnessAdapter {
  const harness = (stageConfig?.harness ?? 'claude-code').toLowerCase();
  const model = stageConfig?.model;
  const effort = stageConfig?.effort;
  // Only allowlisted parameters reach a constructor, and never after model or effort.
  const params = parseStageParameters(stageConfig?.parameters);
  if (params.connection && !['claude', 'claude-code'].includes(harness))
    throw new Error('Connection selectors are only supported for Claude stages');
  // Checked again at dispatch: a stored value its harness does not list stops here, before any
  // adapter exists to put it on a command line.
  const sandbox = stageConfig?.sandbox;
  const problem = sandboxProblem(harness, sandbox);
  if (problem) throw new InvalidStageSandboxError(`Invalid pipeline stage sandbox: ${problem}`);

  if (harness === 'agy')
    return new AgyAdapter({ model, reasoningEffort: effort, sandbox, supervisor });

  if (harness === 'codex') {
    return new CodexAdapter({
      ...params,
      model,
      reasoningEffort: effort,
      sandbox,
      supervisor,
    });
  }

  if (harness === 'opencode' || harness === 'homelab') {
    const endpoint = effectiveHomeLabEndpoint(params);
    const isHomeLab = harness === 'homelab' || Boolean(params.server) || Boolean(endpoint);

    if (isHomeLab) {
      return new HomeLabAdapter({
        ...params,
        endpointUrl: endpoint,
        model,
        reasoningEffort: effort,
        supervisor,
      });
    }

    return new OpenCodeAdapter({
      ...params,
      model,
      reasoningEffort: effort,
      supervisor,
    });
  }

  if (harness === 'claude-code' || harness === 'claude') {
    return new ClaudeCodeAdapter({
      ...params,
      model,
      reasoningEffort: effort,
      sandbox,
      supervisor,
      connectionBinding: stageConfig?.claudeConnection,
      connectionRegistry: claudeConnections,
    });
  }

  throw new UnsupportedHarnessError(harness);
}

/**
 * Builds the canonical refinement prompt for the target task document.
 * `operatorNote` is the note of the retry that started the phase, when it had one.
 */
export function buildRefinementPrompt(
  taskFilePath: string,
  operatorNote?: string,
  /** The key of the stage's skill; the phase's built-in when the stage names none. */
  skill: string = PHASE_BUILTIN_SKILL.refine,
): string {
  return withOperatorNote(`/${skill} ${taskFilePath}`, operatorNote);
}

/**
 * Executes the refinement phase by launching the designated harness adapter,
 * streaming execution output, and verifying the resulting disk state.
 */
export async function runRefinementPhase(
  options: RefinementPhaseOptions,
): Promise<RefinementPhaseResult> {
  const workingDirectory = requireRepositoryDirectory(options.workingDirectory);
  const stateMachine =
    options.stateMachine ?? new DrainStateMachine({ repoRoot: workingDirectory });

  // Verify task file exists and is valid before running
  const initialDecision = await stateMachine.evaluateFile(options.taskFilePath);

  if (initialDecision.action === 'halt') {
    return {
      success: false,
      taskStatus: initialDecision.taskStatus,
      shouldHalt: true,
      haltReason: initialDecision.reason,
      clarificationQuestions: initialDecision.clarificationQuestions,
      exitCode: -1,
      stdout: '',
      stderr: '',
      durationMs: 0,
      error: initialDecision.message,
    };
  }

  // Resolve adapter
  const adapter = options.adapter ?? resolveHarnessAdapter(options.stageConfig, workingDirectory);

  // Construct prompt
  // The outcome report is asked for where the adapter's CLI can be asked.
  const request = requestOutcomeReport(
    adapter,
    withReferenceRepositories(
      buildRefinementPrompt(options.taskFilePath, options.operatorNote, options.skill),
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
      taskStatus: 'Open',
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
    return applyOutcomeReport<RefinementPhaseResult>(
      {
        success: false,
        taskStatus: initialDecision.taskStatus,
        shouldHalt: true,
        haltReason: 'HARNESS_EXECUTION_FAILED',
        exitCode: executionResult.exitCode,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs: executionResult.durationMs,
        error: phaseTimeoutMessage('refine', executeOptions.timeoutMs),
      },
      report,
      invalidOutcome,
    );
  }

  // Pure on-disk post-evaluation via state machine
  const postDecision = await stateMachine.evaluateFile(options.taskFilePath);
  const durationMs = executionResult.durationMs;

  // If the harness process exited with non-zero code
  if (executionResult.exitCode !== 0) {
    return applyOutcomeReport<RefinementPhaseResult>(
      {
        success: false,
        taskStatus: postDecision.taskStatus,
        shouldHalt: true,
        exitCode: executionResult.exitCode,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        ...failedExitHalt(
          executionResult.failure,
          options.stageConfig?.harness,
          `Harness process failed with exit code ${executionResult.exitCode}: ${executionResult.failure}`,
        ),
      },
      report,
      invalidOutcome,
    );
  }

  // If the state machine signaled a halt (e.g. NEEDS_CLARIFICATION, UNEXPECTED_STATUS, MISSING_TASK_FILE)
  if (postDecision.action === 'halt') {
    return applyOutcomeReport<RefinementPhaseResult>(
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
        error: postDecision.message,
      },
      report,
      invalidOutcome,
    );
  }

  // If task transitioned to Ready
  if (postDecision.taskStatus === 'Ready') {
    return applyOutcomeReport<RefinementPhaseResult>(
      {
        success: true,
        taskStatus: 'Ready',
        shouldHalt: false,
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
      },
      report,
      invalidOutcome,
    );
  }

  // If status is still Open or Proposed
  if (postDecision.taskStatus === 'Open' || postDecision.taskStatus === 'Proposed') {
    return applyOutcomeReport<RefinementPhaseResult>(
      {
        success: false,
        taskStatus: postDecision.taskStatus,
        shouldHalt: true,
        haltReason: 'STATUS_UNCHANGED',
        exitCode: 0,
        stdout: executionResult.stdout,
        stderr: executionResult.stderr,
        durationMs,
        error: `Task status remained '${postDecision.taskStatus}' after refinement process completed with exit code 0`,
      },
      report,
      invalidOutcome,
    );
  }

  // Any other status
  return applyOutcomeReport<RefinementPhaseResult>(
    {
      success: false,
      taskStatus: postDecision.taskStatus,
      shouldHalt: true,
      haltReason: 'UNEXPECTED_STATUS',
      exitCode: 0,
      stdout: executionResult.stdout,
      stderr: executionResult.stderr,
      durationMs,
      error: `Unexpected task status '${postDecision.taskStatus}' after refinement phase`,
    },
    report,
    invalidOutcome,
  );
}
