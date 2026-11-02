import fs from 'node:fs';
import path from 'node:path';
import { getDefaultBaymaxDir } from '../db/paths.js';
import type { HarnessAdapter, HarnessExecuteOptions } from '../supervisor/types.js';
import { isInsideRepository } from './transcript.js';
import type { HaltEventPayload, HaltReason } from './types.js';

export const OUTCOME_KINDS = ['completed', 'halted', 'needs_owner_decision'] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

/** What an agent says about its own run when it ends. It never decides a task's status. */
export interface OutcomeReport {
  outcome: OutcomeKind;
  /** What was done, or why the agent stopped. */
  summary: string;
  /** What the owner must answer; empty unless the outcome is `needs_owner_decision`. */
  questions: string[];
  /** A review's only: how the change was verified (see `VERIFICATION_LEVELS`). */
  verification?: VerificationLevel;
}

/**
 * How a review verified the change: `live` — the project's documented live check ran and passed
 * (a failing one is a blocker, so the review still reports `live`); `ci-only` — the project
 * documents none; `could-not-run` — the environment stopped it (review-report §2c).
 */
export const VERIFICATION_LEVELS = ['live', 'ci-only', 'could-not-run'] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];

/** The phase a report is asked for and read as. Only a review's differs: it also says how it verified. */
export type OutcomeReportPhase = 'refine' | 'implement' | 'review' | 'rework' | 'reply';

/**
 * The schema both CLIs are given. Codex accepts a schema only when every property is required and
 * no other is allowed, so it cannot say that `questions` depends on `outcome`:
 * `parseOutcomeReport` and `outcomeQuestions` deal with that.
 */
export const OUTCOME_REPORT_SCHEMA = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: [...OUTCOME_KINDS] },
    summary: { type: 'string' },
    questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['outcome', 'summary', 'questions'],
  additionalProperties: false,
} as const;

/**
 * A review's schema: the base report and how the change was verified. A field of its own schema,
 * not an optional one in the shared schema, since Codex takes no optional property.
 */
export const REVIEW_OUTCOME_REPORT_SCHEMA = {
  type: 'object',
  properties: {
    ...OUTCOME_REPORT_SCHEMA.properties,
    verification: { type: 'string', enum: [...VERIFICATION_LEVELS] },
  },
  required: [...OUTCOME_REPORT_SCHEMA.required, 'verification'],
  additionalProperties: false,
} as const;

/** Appended to a phase prompt whose CLI was given the schema. */
export const OUTCOME_INSTRUCTION = [
  'When you are done, end with the outcome report this run requires.',
  '- outcome "completed": you carried the command out to its end, whatever its verdict. A review that sends the work back is completed.',
  '- outcome "needs_owner_decision": you need an answer from the owner before you can go on. Put each question in "questions". Choose this over guessing.',
  '- outcome "halted": something you cannot fix stopped you.',
  '- "summary": what you did, or why you stopped.',
  '- "questions": empty unless the outcome is "needs_owner_decision".',
].join('\n');

/** A review's instruction: the base one, and how to say the change was verified. */
export const REVIEW_OUTCOME_INSTRUCTION = [
  OUTCOME_INSTRUCTION,
  '- "verification": "live" when the project\'s documented live check ran (passed or failed), "ci-only" when the project documents none, "could-not-run" when the environment stopped it.',
].join('\n');

/** Where the schema file for a CLI that takes one as a file is kept, under the data directory. */
export const OUTCOME_SCHEMA_FILE = path.join('schemas', 'outcome-report.schema.json');
/** The same for a review's schema. */
export const REVIEW_OUTCOME_SCHEMA_FILE = path.join('schemas', 'review-outcome-report.schema.json');

const isReview = (phase: OutcomeReportPhase | undefined) => phase === 'review';

/**
 * The report in what a CLI returned, or null when it returned none or one that does not hold. A
 * CLI that returns its last message as text (Codex) returns the report as JSON text.
 */
export function parseOutcomeReport(
  raw: unknown,
  /** A review's report must say how the change was verified; other phases' never carry it. */
  phase?: OutcomeReportPhase,
): OutcomeReport | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { outcome, summary, questions, verification } = value as Record<string, unknown>;
  if (!OUTCOME_KINDS.includes(outcome as OutcomeKind)) return null;
  if (typeof summary !== 'string' || summary.trim() === '') return null;
  if (!Array.isArray(questions) || questions.some((question) => typeof question !== 'string')) {
    return null;
  }
  if (isReview(phase) && !VERIFICATION_LEVELS.includes(verification as VerificationLevel)) {
    return null;
  }
  return {
    outcome: outcome as OutcomeKind,
    summary: summary.trim(),
    questions: (questions as string[]).map((question) => question.trim()).filter(Boolean),
    ...(isReview(phase) ? { verification: verification as VerificationLevel } : {}),
  };
}

/** Keep absent/unrequested reports distinct from present payloads that fail validation. */
export function parseRequestedOutcomeReport(
  requested: boolean,
  raw: unknown,
  phase?: OutcomeReportPhase,
): { report: OutcomeReport | null; invalid: boolean } {
  const report = requested ? parseOutcomeReport(raw, phase) : null;
  return { report, invalid: requested && raw !== undefined && report === null };
}

/**
 * True for a review that stopped because the environment kept a required check from running. That
 * is no decision for the owner, whatever the agent's outcome says: the access it lacks is a tool
 * approval an unattended run cannot show, or a sandbox limit, so a chat answer cannot grant it.
 * Read from the structured level, not the agent's words: a skill the owner holds may still tell
 * the agent to ask. A review that went on without the check says `completed`, and is judged.
 */
export function isEnvironmentLimit(report: OutcomeReport): boolean {
  return report.outcome !== 'completed' && report.verification === 'could-not-run';
}

/**
 * The questions a halt lists. An agent that asks for the owner and lists no question has still
 * said what it needs in its summary, so the summary is the question. An environment limit lists
 * none: nothing the owner answers can lift it.
 */
export function outcomeQuestions(report: OutcomeReport): string[] {
  if (isEnvironmentLimit(report)) return [];
  if (report.questions.length > 0) return report.questions;
  return report.outcome === 'needs_owner_decision' ? [report.summary] : [];
}

/** The fields a halt carries for the execution it followed; none when that run gave no report. */
export function agentHaltFields(
  report: OutcomeReport | null | undefined,
): Pick<HaltEventPayload, 'agentSummary' | 'agentQuestions'> {
  if (!report) return {};
  const questions = outcomeQuestions(report);
  return {
    agentSummary: report.summary,
    ...(questions.length > 0 ? { agentQuestions: questions } : {}),
  };
}

/** True for halts raised by a requested report, including invalid payloads. */
export function isReportHalt(reason: string | undefined): boolean {
  return [
    'NEEDS_OWNER_DECISION',
    'AGENT_HALTED',
    'ENVIRONMENT_LIMIT',
    'INVALID_OUTCOME_REPORT',
  ].includes(reason ?? '');
}

/** What a phase runner returns, as far as a report can change it. */
interface ReportablePhaseResult {
  success: boolean;
  shouldHalt: boolean;
  haltReason?: HaltReason;
  error?: string;
  outcomeReport?: OutcomeReport | null;
}

/**
 * Puts the report on a runner's result. It changes the result only where the runner would return
 * success or STATUS_UNCHANGED: there an agent that asks for the owner, or says it was stopped,
 * halts the run whatever the badge says. Every other halt keeps its reason, and a report that
 * says `completed` changes nothing: the badge decides.
 */
export function applyOutcomeReport<T extends ReportablePhaseResult>(
  result: T,
  report: OutcomeReport | null,
  invalidRequestedReport = false,
): T {
  const reported = { ...result, outcomeReport: report };
  if (invalidRequestedReport && (result.success || result.haltReason === 'STATUS_UNCHANGED')) {
    return {
      ...reported,
      success: false,
      shouldHalt: true,
      haltReason: 'INVALID_OUTCOME_REPORT',
      error: 'The requested outcome report payload is invalid; the phase cannot advance',
    };
  }
  if (!report || report.outcome === 'completed') return reported;
  if (!result.success && result.haltReason !== 'STATUS_UNCHANGED') return reported;
  const asks = report.outcome === 'needs_owner_decision';
  const [haltReason, stopped]: [HaltReason, string] = isEnvironmentLimit(report)
    ? ['ENVIRONMENT_LIMIT', 'A required check cannot run in this environment']
    : asks
      ? ['NEEDS_OWNER_DECISION', 'The agent needs an owner decision']
      : ['AGENT_HALTED', 'The agent halted'];
  const halted: ReportablePhaseResult = {
    ...reported,
    success: false,
    shouldHalt: true,
    haltReason,
    error: `${stopped}: ${report.summary}`,
  };
  return halted as T;
}

/**
 * Writes the schema where a CLI that reads it from a file can find it, and returns the path. The
 * file is outside every repository, where it would be a foreign change, and its path is the same
 * for every run, so a recorded command can be run again. Returns null, and says why on stderr,
 * when the file cannot be there.
 */
export function ensureOutcomeSchemaFile(
  workingDirectory: string,
  dataDir: string | null = getDefaultBaymaxDir(),
  phase?: OutcomeReportPhase,
): string | null {
  const refuse = (reason: string) => {
    console.error(`[baymax] outcome report not requested: ${reason}`);
    return null;
  };
  if (dataDir === null) return refuse('there is no data directory to keep the schema file in');
  const file = path.join(
    dataDir,
    isReview(phase) ? REVIEW_OUTCOME_SCHEMA_FILE : OUTCOME_SCHEMA_FILE,
  );
  if (isInsideRepository(path.dirname(file), workingDirectory)) {
    return refuse(`${file} is inside the repository ${workingDirectory}`);
  }
  const schema = isReview(phase) ? REVIEW_OUTCOME_REPORT_SCHEMA : OUTCOME_REPORT_SCHEMA;
  const content = `${JSON.stringify(schema, null, 2)}\n`;
  try {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (current !== content) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
    }
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  return file;
}

/** What a runner sends its adapter: the prompt, and the options that ask for the report. */
export interface OutcomeRequest {
  prompt: string;
  options: Pick<HarnessExecuteOptions, 'outputSchema' | 'outputSchemaPath'>;
  /** False when this adapter cannot be asked: its run is then unreported. */
  requested: boolean;
}

/**
 * Asks an adapter's CLI to end with the report, when it can be asked. An adapter that takes no
 * schema (OpenCode, home-lab) gets today's prompt and no option.
 */
export function requestOutcomeReport(
  adapter: HarnessAdapter,
  prompt: string,
  workingDirectory: string,
  /** Where the schema file goes; null when there is nowhere, undefined for the default. */
  dataDir?: string | null,
  /** A review (or a reply turn of one) is asked for the review schema. */
  phase?: OutcomeReportPhase,
): OutcomeRequest {
  const unasked: OutcomeRequest = { prompt, options: {}, requested: false };
  if (!adapter.outputSchemaAs) return unasked;
  const options: OutcomeRequest['options'] = {
    outputSchema: isReview(phase) ? REVIEW_OUTCOME_REPORT_SCHEMA : OUTCOME_REPORT_SCHEMA,
  };
  if (adapter.outputSchemaAs === 'file') {
    const file = ensureOutcomeSchemaFile(workingDirectory, dataDir, phase);
    if (!file) return unasked;
    options.outputSchemaPath = file;
  }
  const instruction = isReview(phase) ? REVIEW_OUTCOME_INSTRUCTION : OUTCOME_INSTRUCTION;
  return { prompt: `${prompt}\n\n${instruction}`, options, requested: true };
}
