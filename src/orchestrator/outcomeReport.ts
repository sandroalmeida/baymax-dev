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
}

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

/** Appended to a phase prompt whose CLI was given the schema. */
export const OUTCOME_INSTRUCTION = [
  'When you are done, end with the outcome report this run requires.',
  '- outcome "completed": you carried the command out to its end, whatever its verdict. A review that sends the work back is completed.',
  '- outcome "needs_owner_decision": you need an answer from the owner before you can go on. Put each question in "questions". Choose this over guessing.',
  '- outcome "halted": something you cannot fix stopped you.',
  '- "summary": what you did, or why you stopped.',
  '- "questions": empty unless the outcome is "needs_owner_decision".',
].join('\n');

/** Where the schema file for a CLI that takes one as a file is kept, under the data directory. */
export const OUTCOME_SCHEMA_FILE = path.join('schemas', 'outcome-report.schema.json');

/**
 * The report in what a CLI returned, or null when it returned none or one that does not hold. A
 * CLI that returns its last message as text (Codex) returns the report as JSON text.
 */
export function parseOutcomeReport(raw: unknown): OutcomeReport | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { outcome, summary, questions } = value as Record<string, unknown>;
  if (!OUTCOME_KINDS.includes(outcome as OutcomeKind)) return null;
  if (typeof summary !== 'string' || summary.trim() === '') return null;
  if (!Array.isArray(questions) || questions.some((question) => typeof question !== 'string')) {
    return null;
  }
  return {
    outcome: outcome as OutcomeKind,
    summary: summary.trim(),
    questions: (questions as string[]).map((question) => question.trim()).filter(Boolean),
  };
}

/** Keep absent/unrequested reports distinct from present payloads that fail validation. */
export function parseRequestedOutcomeReport(
  requested: boolean,
  raw: unknown,
): { report: OutcomeReport | null; invalid: boolean } {
  const report = requested ? parseOutcomeReport(raw) : null;
  return { report, invalid: requested && raw !== undefined && report === null };
}

/**
 * The questions a halt lists. An agent that asks for the owner and lists no question has still
 * said what it needs in its summary, so the summary is the question.
 */
export function outcomeQuestions(report: OutcomeReport): string[] {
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
  return ['NEEDS_OWNER_DECISION', 'AGENT_HALTED', 'INVALID_OUTCOME_REPORT'].includes(reason ?? '');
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
  const halted: ReportablePhaseResult = {
    ...reported,
    success: false,
    shouldHalt: true,
    haltReason: asks ? 'NEEDS_OWNER_DECISION' : 'AGENT_HALTED',
    error: `${asks ? 'The agent needs an owner decision' : 'The agent halted'}: ${report.summary}`,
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
): string | null {
  const refuse = (reason: string) => {
    console.error(`[baymax] outcome report not requested: ${reason}`);
    return null;
  };
  if (dataDir === null) return refuse('there is no data directory to keep the schema file in');
  const file = path.join(dataDir, OUTCOME_SCHEMA_FILE);
  if (isInsideRepository(path.dirname(file), workingDirectory)) {
    return refuse(`${file} is inside the repository ${workingDirectory}`);
  }
  const content = `${JSON.stringify(OUTCOME_REPORT_SCHEMA, null, 2)}\n`;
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
): OutcomeRequest {
  const unasked: OutcomeRequest = { prompt, options: {}, requested: false };
  if (!adapter.outputSchemaAs) return unasked;
  const options: OutcomeRequest['options'] = { outputSchema: OUTCOME_REPORT_SCHEMA };
  if (adapter.outputSchemaAs === 'file') {
    const file = ensureOutcomeSchemaFile(workingDirectory, dataDir);
    if (!file) return unasked;
    options.outputSchemaPath = file;
  }
  return { prompt: `${prompt}\n\n${OUTCOME_INSTRUCTION}`, options, requested: true };
}
