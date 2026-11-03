import fs from 'node:fs/promises';
import { extractReviewVerdictHeadings } from './reviewHeadings.js';
import type {
  DrainDispatchDecision,
  DrainPhase,
  PipelineRecord,
  PipelineStageConfig,
  StateMachineOptions,
  TaskStatus,
} from './types.js';

export const DEFAULT_MAX_REWORK_ROUNDS = 3;

/**
 * Regex to extract the task's primary status badge from the meta-row.
 */
const STATUS_BADGE_REGEX =
  /<span>\s*<b>Status<\/b>\s*<span class="badge[^"]*">\s*([^<]+?)\s*<\/span>\s*<\/span>/i;

/**
 * Regex for clarification blocks (<!-- CLARIFY ... -->).
 */
const CLARIFY_COMMENT_REGEX = /<!--\s*CLARIFY([\s\S]*?)-->/i;
const NUMBERED_ITEM_REGEX = /^\d+[.)](?:\s+|$)/;
const BULLET_ITEM_REGEX = /^[-*+](?:\s+|$)/;

/**
 * Regex detecting blocked self-check indicators in callouts.
 */
const BLOCKED_SELF_CHECK_REGEX =
  /<div class="callout[^"]*">(?:(?!<\/div>)[\s\S])*?<b>Blocked on self-check<\/b>/i;

/**
 * Regex detecting "Needs human input" review callouts.
 */
const NEEDS_HUMAN_INPUT_REGEX =
  /<div class="callout[^"]*">(?:(?!<\/div>)[\s\S])*?Needs human input/i;

/**
 * Counts failed review rounds recorded on disk.
 */
export function countFailedReviewRounds(content: string): number {
  return extractReviewVerdictHeadings(content).filter((heading) => heading.failed).length;
}

/** The Status badge of a report's meta row as written, or '' when it has none. */
export function readStatusBadge(content: string): string {
  return content.match(STATUS_BADGE_REGEX)?.[1].trim() ?? '';
}

/**
 * Extracts the questions from an HTML comment block <!-- CLARIFY ... -->. Where the block is a
 * list, a wrapped item is one question; a block with no list has one question per line.
 */
export function extractClarificationQuestions(content: string): string[] {
  const match = content.match(CLARIFY_COMMENT_REGEX);
  if (!match || !match[1]) return [];

  const lines = match[1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('<!--') && !line.startsWith('-->'));
  // A numbered list may nest bullets, so numbers alone start its questions.
  const itemMarker = [NUMBERED_ITEM_REGEX, BULLET_ITEM_REGEX].find((marker) =>
    lines.some((line) => marker.test(line)),
  );
  if (!itemMarker) return lines;

  const questions: string[] = [];
  for (const line of lines) {
    if (itemMarker.test(line) || questions.length === 0) {
      questions.push(line.replace(itemMarker, ''));
    } else {
      questions[questions.length - 1] += ` ${line}`;
    }
  }
  return questions.map((question) => question.trim()).filter((question) => question.length > 0);
}

/**
 * Maps the determined phase to the corresponding stage configuration in a pipeline preset.
 */
export function resolvePhaseStage(
  phase: DrainPhase,
  pipeline?: PipelineRecord,
): PipelineStageConfig | undefined {
  if (!pipeline) return undefined;
  switch (phase) {
    case 'refine':
      return pipeline.refine;
    case 'implement':
      return pipeline.implement;
    case 'review':
      return pipeline.review;
    case 'rework':
      return pipeline.rework;
    case 'finalize':
      return undefined;
  }
}

/**
 * Pure evaluation function that parses task document content and determines the next
 * deterministic state machine action strictly following the drain-task-catalog protocol.
 */
export function evaluateTaskContent(
  content: string,
  filePath?: string,
  options?: StateMachineOptions,
): DrainDispatchDecision {
  // An explicit limit wins; otherwise the task's pipeline decides; 3 only when neither is given.
  // Rounds the owner granted the task at a cap halt come on top of it.
  const maxRework =
    (options?.maxReworkRounds ?? options?.pipeline?.maxReviewRounds ?? DEFAULT_MAX_REWORK_ROUNDS) +
    (options?.extraReviewRounds?.() ?? 0);

  // Extract Status badge from disk
  const statusRaw = readStatusBadge(content);

  // Check for explicit Clarification / Human Input blocking conditions
  const clarificationQuestions = extractClarificationQuestions(content);
  const hasClarifyBlock = clarificationQuestions.length > 0;
  const hasNeedsHumanInput = NEEDS_HUMAN_INPUT_REGEX.test(content);
  const isNeedsClarificationBadge = statusRaw.toLowerCase() === 'needs clarification';

  if (hasClarifyBlock || hasNeedsHumanInput || isNeedsClarificationBadge) {
    return {
      action: 'halt',
      reason: 'NEEDS_CLARIFICATION',
      taskStatus: (statusRaw as TaskStatus) || 'Needs clarification',
      message:
        clarificationQuestions.length > 0
          ? `Halted: Task requires clarification (${clarificationQuestions.length} question(s) pending).`
          : 'Halted: Task requires human clarification input.',
      clarificationQuestions:
        clarificationQuestions.length > 0 ? clarificationQuestions : undefined,
    };
  }

  const normalizedStatus = statusRaw as TaskStatus;

  switch (normalizedStatus) {
    case 'QA': {
      return {
        action: 'dispatch',
        phase: 'finalize',
        taskStatus: 'QA',
        stageConfig: resolvePhaseStage('finalize', options?.pipeline),
        reason: 'Report is in QA: ready for commit and push.',
      };
    }

    case 'In Review': {
      return {
        action: 'dispatch',
        phase: 'review',
        taskStatus: 'In Review',
        stageConfig: resolvePhaseStage('review', options?.pipeline),
        reason: 'Report is In Review: ready for independent subagent review.',
      };
    }

    case 'In progress': {
      // Check for blocked self-check
      if (BLOCKED_SELF_CHECK_REGEX.test(content)) {
        return {
          action: 'halt',
          reason: 'BLOCKED_SELF_CHECK',
          taskStatus: 'In progress',
          message: 'Halted: Task is blocked on local CI self-check failures.',
        };
      }

      // A reviewer's heading may not be readable, and a database may be lost: the larger of the
      // rounds Baymax recorded and the rounds the report shows is the count.
      const failedRounds = Math.max(
        countFailedReviewRounds(content),
        options?.recordedFailedRounds?.() ?? 0,
      );
      if (failedRounds > 0) {
        if (failedRounds >= maxRework) {
          return {
            action: 'halt',
            reason: 'REWORK_CAP_EXCEEDED',
            taskStatus: 'In progress',
            failedRounds,
            maxReworkRounds: maxRework,
            message: `Halted: Rework attempt cap exceeded (${failedRounds}/${maxRework} failed review rounds).`,
          };
        }

        return {
          action: 'dispatch',
          phase: 'rework',
          taskStatus: 'In progress',
          failedRounds,
          stageConfig: resolvePhaseStage('rework', options?.pipeline),
          reason: `Report returned to In progress with ${failedRounds} failed review round(s): ready for rework.`,
        };
      }

      // In progress without review failure callouts indicates an interrupted implementation
      return {
        action: 'halt',
        reason: 'INTERRUPTED_IMPLEMENTATION',
        taskStatus: 'In progress',
        message:
          'Halted: Task is In progress without review feedback callout (interrupted implementation).',
      };
    }

    case 'Ready': {
      return {
        action: 'dispatch',
        phase: 'implement',
        taskStatus: 'Ready',
        stageConfig: resolvePhaseStage('implement', options?.pipeline),
        reason: 'Report is Ready: ready for implementation.',
      };
    }

    case 'Open':
    case 'Proposed': {
      return {
        action: 'dispatch',
        phase: 'refine',
        taskStatus: normalizedStatus,
        stageConfig: resolvePhaseStage('refine', options?.pipeline),
        reason: `Report is ${normalizedStatus}: ready for refinement.`,
      };
    }

    case 'Done': {
      return {
        action: 'complete',
        taskStatus: 'Done',
        message: 'Report is Done: all lifecycle phases complete.',
      };
    }

    default: {
      return {
        action: 'halt',
        reason: 'UNEXPECTED_STATUS',
        taskStatus: normalizedStatus,
        message: `Halted: Unknown or unexpected status badge "${statusRaw}"${filePath ? ` in ${filePath}` : ''}.`,
      };
    }
  }
}

/**
 * Async helper reading a task document from disk and evaluating its state.
 */
export async function evaluateTaskFile(
  filePath: string,
  options?: StateMachineOptions,
): Promise<DrainDispatchDecision> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return evaluateTaskContent(content, filePath, options);
  } catch (err) {
    return {
      action: 'halt',
      reason: 'MISSING_TASK_FILE',
      taskStatus: 'Open',
      message: `Halted: Could not read task document file: ${(err as Error).message}`,
    };
  }
}

/**
 * DrainStateMachine class wrapping evaluation options and providing methods
 * for evaluating task files or raw contents.
 */
export class DrainStateMachine {
  constructor(private options?: StateMachineOptions) {}

  setPipeline(pipeline?: PipelineRecord): void {
    if (this.options) {
      this.options.pipeline = pipeline;
    } else {
      this.options = { pipeline };
    }
  }

  getOptions(): StateMachineOptions | undefined {
    return this.options;
  }

  evaluate(content: string, filePath?: string): DrainDispatchDecision {
    return evaluateTaskContent(content, filePath, this.options);
  }

  async evaluateFile(filePath: string): Promise<DrainDispatchDecision> {
    return evaluateTaskFile(filePath, this.options);
  }
}
