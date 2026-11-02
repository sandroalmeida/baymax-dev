import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitModule from '../src/catalog/git.js';
import {
  runImplementationPhase,
  runRefinementPhase,
  runReviewPhase,
  runReworkPhase,
} from '../src/orchestrator/index.js';
import {
  OUTCOME_INSTRUCTION,
  OUTCOME_REPORT_SCHEMA,
  OUTCOME_SCHEMA_FILE,
  REVIEW_OUTCOME_INSTRUCTION,
  REVIEW_OUTCOME_REPORT_SCHEMA,
  REVIEW_OUTCOME_SCHEMA_FILE,
  VERIFICATION_LEVELS,
  agentHaltFields,
  applyOutcomeReport,
  ensureOutcomeSchemaFile,
  isEnvironmentLimit,
  isReportHalt,
  outcomeQuestions,
  parseOutcomeReport,
  requestOutcomeReport,
  type OutcomeReport,
} from '../src/orchestrator/outcomeReport.js';
import { withUnattendedRun } from '../src/orchestrator/phases/unattendedRun.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { OpenCodeAdapter } from '../src/supervisor/adapters/opencode.js';
import { HarnessEventStream, createClaudeEventParser } from '../src/supervisor/events.js';
import type {
  HarnessAdapter,
  HarnessExecuteOptions,
  HarnessExecutionResult,
} from '../src/supervisor/types.js';

const ASKS: OutcomeReport = {
  outcome: 'needs_owner_decision',
  summary: 'The report names two tables and I cannot tell which one to change.',
  questions: ['Which table holds the run records?', 'May I add a column?'],
};
const HALTED: OutcomeReport = {
  outcome: 'halted',
  summary: 'The Docker socket is not reachable, so CI cannot run.',
  questions: [],
};
const COMPLETED: OutcomeReport = { outcome: 'completed', summary: 'Done.', questions: [] };
/** What the M15·02 review reported, twice, after the owner had answered "yes". */
const COULD_NOT_RUN: OutcomeReport = {
  outcome: 'needs_owner_decision',
  summary:
    'Browser access is blocked: Computer Use was not approved to use Google Chrome. CI passed.',
  questions: ['Can you enable browser access in the session’s actual tool permissions?'],
  verification: 'could-not-run',
};

describe('outcome report (M8.3·1)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-outcome-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('the schema', () => {
    it('requires every property and allows no other, as Codex needs', () => {
      expect(OUTCOME_REPORT_SCHEMA.required).toEqual(Object.keys(OUTCOME_REPORT_SCHEMA.properties));
      expect(OUTCOME_REPORT_SCHEMA.additionalProperties).toBe(false);
      expect(OUTCOME_REPORT_SCHEMA.properties.outcome.enum).toEqual([
        'completed',
        'halted',
        'needs_owner_decision',
      ]);
    });
  });

  describe('reading what a CLI returned', () => {
    it('takes a report as an object or as JSON text', () => {
      expect(parseOutcomeReport(ASKS)).toEqual(ASKS);
      expect(parseOutcomeReport(JSON.stringify(HALTED))).toEqual(HALTED);
      expect(
        parseOutcomeReport({ outcome: 'completed', summary: '  Done.  ', questions: [' a ', ''] }),
      ).toEqual({ outcome: 'completed', summary: 'Done.', questions: ['a'] });
    });

    it('takes nothing else', () => {
      for (const raw of [
        undefined,
        null,
        '',
        'All done, the report is refined.',
        '[]',
        [],
        42,
        { outcome: 'done', summary: 'x', questions: [] },
        { outcome: 'completed', summary: '   ', questions: [] },
        { outcome: 'completed', summary: 7, questions: [] },
        { outcome: 'completed', summary: 'x' },
        { outcome: 'completed', summary: 'x', questions: 'none' },
        { outcome: 'completed', summary: 'x', questions: [1] },
        { summary: 'x', questions: [] },
      ]) {
        expect(parseOutcomeReport(raw), JSON.stringify(raw)).toBeNull();
      }
    });

    it('lists the summary as the question when an agent asks and lists none', () => {
      expect(outcomeQuestions(ASKS)).toEqual(ASKS.questions);
      expect(outcomeQuestions({ ...ASKS, questions: [] })).toEqual([ASKS.summary]);
      expect(outcomeQuestions(HALTED)).toEqual([]);
      expect(outcomeQuestions(COMPLETED)).toEqual([]);
    });

    it('gives a halt the summary, and the questions only when there are some', () => {
      expect(agentHaltFields(ASKS)).toEqual({
        agentSummary: ASKS.summary,
        agentQuestions: ASKS.questions,
      });
      expect(agentHaltFields(HALTED)).toEqual({ agentSummary: HALTED.summary });
      expect(agentHaltFields(null)).toEqual({});
      expect(agentHaltFields(undefined)).toEqual({});
    });
  });

  describe('what a report may change', () => {
    const success = { success: true, shouldHalt: false };
    const unchanged = {
      success: false,
      shouldHalt: true,
      haltReason: 'STATUS_UNCHANGED' as const,
      error: 'Task status remained Open',
    };

    it('halts a success or an unchanged badge when the agent asks or was stopped', () => {
      for (const result of [success, unchanged]) {
        expect(applyOutcomeReport(result, ASKS)).toEqual({
          success: false,
          shouldHalt: true,
          haltReason: 'NEEDS_OWNER_DECISION',
          error: `The agent needs an owner decision: ${ASKS.summary}`,
          outcomeReport: ASKS,
        });
        expect(applyOutcomeReport(result, HALTED)).toMatchObject({
          success: false,
          shouldHalt: true,
          haltReason: 'AGENT_HALTED',
          error: `The agent halted: ${HALTED.summary}`,
        });
      }
    });

    it('never promotes: completed, or no report, leaves the result as the badge decided it', () => {
      for (const report of [COMPLETED, null]) {
        expect(applyOutcomeReport(unchanged, report)).toEqual({
          ...unchanged,
          outcomeReport: report,
        });
        expect(applyOutcomeReport(success, report)).toEqual({ ...success, outcomeReport: report });
      }
    });

    it('leaves every other halt its reason and puts the report beside it', () => {
      for (const haltReason of [
        'HARNESS_EXECUTION_FAILED',
        'NEEDS_CLARIFICATION',
        'UNAUTHORIZED_COMMITS_DETECTED',
        'UNEXPECTED_STATUS',
        'BLOCKED_SELF_CHECK',
        'REVIEW_GATE_FAILED',
      ] as const) {
        const result = { success: false, shouldHalt: true, haltReason, error: 'as today' };
        expect(applyOutcomeReport(result, ASKS)).toEqual({ ...result, outcomeReport: ASKS });
        expect(applyOutcomeReport(result, HALTED)).toEqual({ ...result, outcomeReport: HALTED });
        expect(applyOutcomeReport(result, null, true)).toEqual({ ...result, outcomeReport: null });
      }
    });
  });

  describe('asking a CLI for the report', () => {
    it('gives Claude the schema as an argument and Codex the schema as a file', () => {
      const claude = new ClaudeCodeAdapter().buildArgs('p', {
        outputSchema: OUTCOME_REPORT_SCHEMA,
      });
      expect(
        claude.slice(claude.indexOf('--json-schema'), claude.indexOf('--output-format')),
      ).toEqual(['--json-schema', JSON.stringify(OUTCOME_REPORT_SCHEMA)]);
      const codex = new CodexAdapter().buildArgs('p', {
        outputSchema: OUTCOME_REPORT_SCHEMA,
        outputSchemaPath: '/data/schemas/outcome-report.schema.json',
      });
      expect(codex).toEqual([
        'exec',
        '--output-schema',
        '/data/schemas/outcome-report.schema.json',
        '--json',
        'p',
      ]);
    });

    it('passes no schema flag when none is asked for: the smoke and verification commands', () => {
      expect(new ClaudeCodeAdapter().buildArgs('p')).toEqual([
        '--output-format',
        'stream-json',
        '--verbose',
        '-p',
        'p',
      ]);
      expect(new CodexAdapter().buildArgs('p')).toEqual(['exec', '--json', 'p']);
      // Codex takes a file: a schema with no file passes nothing.
      expect(new CodexAdapter().buildArgs('p', { outputSchema: OUTCOME_REPORT_SCHEMA })).toEqual([
        'exec',
        '--json',
        'p',
      ]);
    });

    it('appends the instruction and names the schema for an adapter that takes one', () => {
      const request = requestOutcomeReport(
        new ClaudeCodeAdapter(),
        '/refine-report a.html',
        tempDir,
      );
      expect(request).toEqual({
        prompt: `/refine-report a.html\n\n${OUTCOME_INSTRUCTION}`,
        options: { outputSchema: OUTCOME_REPORT_SCHEMA },
        requested: true,
      });
      for (const word of ['completed', 'needs_owner_decision', 'halted', 'summary', 'questions']) {
        expect(OUTCOME_INSTRUCTION).toContain(`"${word}"`);
      }
      expect(OUTCOME_INSTRUCTION).toContain('over guessing');
    });

    it('writes the file for Codex outside the repository, at the same path every time', async () => {
      const repo = path.join(tempDir, 'repo');
      const data = path.join(tempDir, 'data');
      await fs.mkdir(repo);
      const request = requestOutcomeReport(new CodexAdapter(), '/review-report a.html', repo, data);
      const file = path.join(data, OUTCOME_SCHEMA_FILE);
      expect(request).toEqual({
        prompt: `/review-report a.html\n\n${OUTCOME_INSTRUCTION}`,
        options: { outputSchema: OUTCOME_REPORT_SCHEMA, outputSchemaPath: file },
        requested: true,
      });
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(OUTCOME_REPORT_SCHEMA);
      expect(await fs.readdir(repo)).toEqual([]);

      // A file someone changed is put right; an unchanged one is not rewritten.
      await fs.writeFile(file, '{}');
      expect(ensureOutcomeSchemaFile(repo, data)).toBe(file);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(OUTCOME_REPORT_SCHEMA);
      const written = (await fs.stat(file)).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ensureOutcomeSchemaFile(repo, data)).toBe(file);
      expect((await fs.stat(file)).mtimeMs).toBe(written);
    });

    it('does not ask Codex when the file would be inside the repository, or has nowhere to go', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const repo = path.join(tempDir, 'repo');
      await fs.mkdir(repo);
      const unasked = { prompt: '/review-report a.html', options: {}, requested: false };

      expect(
        requestOutcomeReport(
          new CodexAdapter(),
          '/review-report a.html',
          repo,
          path.join(repo, 'x'),
        ),
      ).toEqual(unasked);
      expect(await fs.readdir(repo)).toEqual([]);
      expect(errors.mock.calls.at(-1)![0]).toContain('is inside the repository');

      expect(requestOutcomeReport(new CodexAdapter(), '/review-report a.html', repo, null)).toEqual(
        unasked,
      );
      expect(errors.mock.calls.at(-1)![0]).toContain('no data directory');

      // A data directory that cannot be written: a file stands where the directory would be.
      const blocked = path.join(tempDir, 'blocked');
      await fs.writeFile(blocked, 'a file');
      expect(
        requestOutcomeReport(new CodexAdapter(), '/review-report a.html', repo, blocked),
      ).toEqual(unasked);
      expect(errors).toHaveBeenCalledTimes(3);
      // Claude needs no file, so none of this stops it.
      expect(
        requestOutcomeReport(new ClaudeCodeAdapter(), '/review-report a.html', repo, null)
          .requested,
      ).toBe(true);
    });

    it('takes the suite’s own Baymax home by default, never the real one', async () => {
      // Set in vitest.config.ts: a runner given no directory writes the file for Codex here.
      const home = process.env.BAYMAX_HOME!;
      expect(home).toBeTruthy();
      expect(path.resolve(home)).not.toBe(path.join(os.homedir(), '.baymax'));
      expect(path.relative(os.homedir(), path.resolve(home)).startsWith('.baymax')).toBe(false);
      const repo = path.join(tempDir, 'repo');
      await fs.mkdir(repo);
      expect(ensureOutcomeSchemaFile(repo)).toBe(
        path.join(path.resolve(home), OUTCOME_SCHEMA_FILE),
      );
    });

    it('asks nothing of an adapter that takes no schema', () => {
      expect(requestOutcomeReport(new OpenCodeAdapter(), '/refine-report a.html', tempDir)).toEqual(
        {
          prompt: '/refine-report a.html',
          options: {},
          requested: false,
        },
      );
    });

    it('reads Claude’s report from the result event', () => {
      const stream = new HarnessEventStream(createClaudeEventParser());
      const result = (structured_output?: unknown) =>
        `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's', ...(structured_output === undefined ? {} : { structured_output }) })}\n`;
      stream.push(result());
      expect(stream.structuredOutput).toBeUndefined();
      stream.push(result(ASKS));
      expect(stream.structuredOutput).toEqual(ASKS);
      // A present null must remain distinguishable from missing output for validation.
      stream.push(result(null));
      expect(stream.structuredOutput).toBeNull();
    });
  });

  describe('a review says how it verified the change (M9.3·2)', () => {
    it('has a schema of its own: the base report and a required verification level', () => {
      expect(REVIEW_OUTCOME_REPORT_SCHEMA.required).toEqual([
        'outcome',
        'summary',
        'questions',
        'verification',
      ]);
      expect(REVIEW_OUTCOME_REPORT_SCHEMA.additionalProperties).toBe(false);
      expect(REVIEW_OUTCOME_REPORT_SCHEMA.properties.verification).toEqual({
        type: 'string',
        enum: ['live', 'ci-only', 'could-not-run'],
      });
      expect(VERIFICATION_LEVELS).toEqual(['live', 'ci-only', 'could-not-run']);
      // The shared schema, every other phase's, is unchanged.
      expect(OUTCOME_REPORT_SCHEMA.required).toEqual(['outcome', 'summary', 'questions']);
      expect(REVIEW_OUTCOME_INSTRUCTION.startsWith(`${OUTCOME_INSTRUCTION}\n`)).toBe(true);
      expect(REVIEW_OUTCOME_INSTRUCTION).toContain('"verification": "live"');
    });

    it('reads the level from a review, refuses a review without a valid one, and keeps it out of other phases', () => {
      for (const level of VERIFICATION_LEVELS) {
        expect(parseOutcomeReport({ ...COMPLETED, verification: level }, 'review')).toEqual({
          ...COMPLETED,
          verification: level,
        });
      }
      expect(parseOutcomeReport(COMPLETED, 'review')).toBeNull();
      expect(parseOutcomeReport({ ...COMPLETED, verification: 'tests' }, 'review')).toBeNull();
      expect(parseOutcomeReport({ ...COMPLETED, verification: 'live' }, 'implement')).toEqual(
        COMPLETED,
      );
      expect(parseOutcomeReport({ ...COMPLETED, verification: 'live' })).toEqual(COMPLETED);
    });

    it('asks a review for its own schema, and gives Codex its own file', async () => {
      const claude = new ClaudeCodeAdapter();
      const asked = requestOutcomeReport(claude, '/review-report r.html', tempDir, null, 'review');
      expect(asked.options.outputSchema).toEqual(REVIEW_OUTCOME_REPORT_SCHEMA);
      expect(asked.prompt).toBe(`/review-report r.html\n\n${REVIEW_OUTCOME_INSTRUCTION}`);
      const repo = path.join(tempDir, 'repo');
      await fs.mkdir(repo);
      const dataDir = path.join(tempDir, 'data');
      const codex = requestOutcomeReport(new CodexAdapter(), 'p', repo, dataDir, 'review');
      expect(codex.options.outputSchemaPath).toBe(path.join(dataDir, REVIEW_OUTCOME_SCHEMA_FILE));
      expect(JSON.parse(await fs.readFile(codex.options.outputSchemaPath!, 'utf8'))).toEqual(
        REVIEW_OUTCOME_REPORT_SCHEMA,
      );
      // Another phase keeps the shared file.
      const other = requestOutcomeReport(new CodexAdapter(), 'p', repo, dataDir);
      expect(other.options.outputSchemaPath).toBe(path.join(dataDir, OUTCOME_SCHEMA_FILE));
    });
  });

  describe('a review the environment stopped', () => {
    const stopped = { success: false, shouldHalt: true, haltReason: 'STATUS_UNCHANGED' as const };

    it('halts as an environment limit, whatever outcome the agent chose to report it with', () => {
      for (const report of [COULD_NOT_RUN, { ...COULD_NOT_RUN, outcome: 'halted' as const }]) {
        expect(isEnvironmentLimit(report)).toBe(true);
        expect(applyOutcomeReport(stopped, report)).toMatchObject({
          shouldHalt: true,
          haltReason: 'ENVIRONMENT_LIMIT',
          error: `A required check cannot run in this environment: ${COULD_NOT_RUN.summary}`,
        });
      }
      expect(isReportHalt('ENVIRONMENT_LIMIT')).toBe(true);
    });

    it('offers no question, listed or read from the summary: no answer can lift it', () => {
      expect(outcomeQuestions(COULD_NOT_RUN)).toEqual([]);
      expect(outcomeQuestions({ ...COULD_NOT_RUN, questions: [] })).toEqual([]);
      expect(agentHaltFields(COULD_NOT_RUN)).toEqual({ agentSummary: COULD_NOT_RUN.summary });
    });

    it('keeps a question the owner can answer as a decision', () => {
      const asks = { ...ASKS, verification: 'live' as const };
      expect(isEnvironmentLimit(asks)).toBe(false);
      expect(applyOutcomeReport(stopped, asks).haltReason).toBe('NEEDS_OWNER_DECISION');
      expect(outcomeQuestions(asks)).toEqual(ASKS.questions);
    });

    it('judges a review that went on without the waived check by its badge, as any other', () => {
      const waived = { ...COMPLETED, verification: 'could-not-run' as const };
      const passed = { success: true, shouldHalt: false };
      expect(isEnvironmentLimit(waived)).toBe(false);
      expect(applyOutcomeReport(passed, waived)).toMatchObject({ success: true });
    });
  });

  describe('in the phase runners', () => {
    const BAD = `<div class="callout callout--bad"><b>Review 2026-09-22 — confidence 70</b></div>`;
    const GOOD = `<div class="callout callout--good"><b>Review 2026-09-23 — confidence 95 — promoted to QA</b></div>`;

    const writeTask = async (status: string, extra = ''): Promise<string> => {
      const file = path.join(tempDir, 'task-a.html');
      await fs.writeFile(
        file,
        `<!doctype html><html><body><main><header><div class="meta-row">
<span><b>Status</b> <span class="badge">${status}</span></span></div></header>
${extra}</main></body></html>`,
        'utf8',
      );
      return file;
    };

    interface Phase {
      name: string;
      run: (options: {
        taskFilePath: string;
        workingDirectory: string;
        adapter: HarnessAdapter;
        skipGitCheck?: boolean;
      }) => Promise<{
        success: boolean;
        shouldHalt: boolean;
        haltReason?: string;
        error?: string;
        taskStatus: string;
        outcomeReport?: OutcomeReport | null;
      }>;
      before: [status: string, extra?: string];
      after: [status: string, extra?: string];
      command: string;
      /** What goes after the slash command; a review also says what an unattended run can do. */
      rules?: (prompt: string) => string;
      /** What the phase is asked to end with: a review has a schema and instruction of its own. */
      instruction: string;
      schema: unknown;
    }
    const PHASES: Phase[] = [
      {
        name: 'refine',
        run: runRefinementPhase,
        before: ['Open'],
        after: ['Ready'],
        command: '/refine-report',
        instruction: OUTCOME_INSTRUCTION,
        schema: OUTCOME_REPORT_SCHEMA,
      },
      {
        name: 'implement',
        run: runImplementationPhase,
        before: ['Ready'],
        after: ['In Review'],
        command: '/implement-report',
        instruction: OUTCOME_INSTRUCTION,
        schema: OUTCOME_REPORT_SCHEMA,
      },
      {
        name: 'review',
        run: runReviewPhase,
        before: ['In Review'],
        after: ['QA', GOOD],
        command: '/review-report',
        rules: withUnattendedRun,
        instruction: REVIEW_OUTCOME_INSTRUCTION,
        schema: REVIEW_OUTCOME_REPORT_SCHEMA,
      },
      {
        name: 'rework',
        run: runReworkPhase,
        before: ['In progress', BAD],
        after: ['In Review', BAD],
        command: '/address-report-review',
        instruction: OUTCOME_INSTRUCTION,
        schema: OUTCOME_REPORT_SCHEMA,
      },
    ];

    /** An adapter whose CLI takes a schema; the run leaves the badge as told and returns `raw`. */
    const adapterFor = (
      phase: Phase,
      run: {
        raw?: unknown;
        advance?: boolean;
        after?: [string, string?];
        result?: Partial<HarnessExecutionResult>;
        takesSchema?: boolean;
        /** Send `raw` as it is, with no level filled in for a review. */
        keepRaw?: boolean;
      },
    ) => {
      const calls: { prompt: string; options?: HarnessExecuteOptions }[] = [];
      const adapter: HarnessAdapter = {
        kind: 'claude',
        name: 'Mock Claude',
        ...(run.takesSchema === false ? {} : { outputSchemaAs: 'argument' as const }),
        execute: async (prompt, _cwd, options) => {
          calls.push({ prompt, options });
          if (run.after) await writeTask(...run.after);
          else if (run.advance !== false) await writeTask(...phase.after);
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 5,
            // A review's report also says how the change was verified; given here when a test
            // that is not about that leaves it out.
            structuredOutput:
              phase.name === 'review' &&
              !run.keepRaw &&
              run.raw !== null &&
              typeof run.raw === 'object' &&
              !Array.isArray(run.raw) &&
              !('verification' in run.raw)
                ? { ...run.raw, verification: 'ci-only' }
                : run.raw,
            ...run.result,
          };
        },
      };
      return { adapter, calls };
    };

    const runPhase = async (phase: Phase, run: Parameters<typeof adapterFor>[1]) => {
      const taskFilePath = await writeTask(...phase.before);
      const { adapter, calls } = adapterFor(phase, run);
      const result = await phase.run({
        taskFilePath,
        workingDirectory: tempDir,
        adapter,
        skipGitCheck: true,
      });
      return { result, calls, taskFilePath };
    };

    describe.each(PHASES)('$name', (phase) => {
      it('asks for the report: the instruction after the slash command, and the schema', async () => {
        const { result, calls, taskFilePath } = await runPhase(phase, { raw: COMPLETED });
        expect(calls).toHaveLength(1);
        const command = `${phase.command} ${taskFilePath}`;
        expect(calls[0]!.prompt).toBe(
          `${phase.rules?.(command) ?? command}\n\n${phase.instruction}`,
        );
        expect(calls[0]!.options!.outputSchema).toEqual(phase.schema);
        expect(result).toMatchObject({
          success: true,
          shouldHalt: false,
          outcomeReport: COMPLETED,
        });
      });

      it('halts as NEEDS_OWNER_DECISION when the agent asks, with the badge unchanged', async () => {
        const { result } = await runPhase(phase, { raw: ASKS, advance: false });
        expect(result).toMatchObject({
          success: false,
          shouldHalt: true,
          haltReason: 'NEEDS_OWNER_DECISION',
          error: `The agent needs an owner decision: ${ASKS.summary}`,
          taskStatus: phase.before[0],
          outcomeReport: ASKS,
        });
      });

      it('halts as NEEDS_OWNER_DECISION when the agent asks, though the badge changed as expected', async () => {
        const { result } = await runPhase(phase, { raw: ASKS });
        expect(result).toMatchObject({
          success: false,
          shouldHalt: true,
          haltReason: 'NEEDS_OWNER_DECISION',
          taskStatus: phase.after[0],
          outcomeReport: ASKS,
        });
      });

      it('halts as AGENT_HALTED with the agent’s reason', async () => {
        for (const advance of [true, false]) {
          const { result } = await runPhase(phase, { raw: HALTED, advance });
          expect(result).toMatchObject({
            success: false,
            shouldHalt: true,
            haltReason: 'AGENT_HALTED',
            error: `The agent halted: ${HALTED.summary}`,
            outcomeReport: HALTED,
          });
        }
      });

      it('still halts as STATUS_UNCHANGED when the report says completed and the badge did not change', async () => {
        const { result } = await runPhase(phase, { raw: COMPLETED, advance: false });
        expect(result).toMatchObject({
          success: false,
          shouldHalt: true,
          haltReason: 'STATUS_UNCHANGED',
          taskStatus: phase.before[0],
          outcomeReport: COMPLETED,
        });
      });

      it('keeps the unreported fallback on an absent requested report', async () => {
        const advanced = await runPhase(phase, { raw: undefined });
        expect(advanced.result).toMatchObject({
          success: true,
          shouldHalt: false,
          outcomeReport: null,
        });
        const stalled = await runPhase(phase, { raw: undefined, advance: false });
        expect(stalled.result).toMatchObject({
          success: false,
          haltReason: 'STATUS_UNCHANGED',
          outcomeReport: null,
        });
      });
      if (phase.name === 'review') {
        it('halts a review whose report says no valid verification level (M9.3·2)', async () => {
          for (const raw of [COMPLETED, { ...COMPLETED, verification: 'tests' }]) {
            // Sent as it is: the stand-in fills in no level for this case.
            const advanced = await runPhase(phase, { raw, keepRaw: true });
            expect(advanced.result).toMatchObject({
              success: false,
              shouldHalt: true,
              haltReason: 'INVALID_OUTCOME_REPORT',
              taskStatus: 'QA',
            });
            expect(advanced.result.outcomeReport).toBeNull();
          }
          const valid = await runPhase(phase, {
            raw: { ...COMPLETED, verification: 'live' },
            keepRaw: true,
          });
          expect(valid.result).toMatchObject({
            success: true,
            outcomeReport: { ...COMPLETED, verification: 'live' },
          });
        });
      }

      it('halts invalid present requested reports even after a successful badge change', async () => {
        for (const raw of [
          null,
          '',
          42,
          [],
          { outcome: 'finished', summary: 'x', questions: [] },
          { outcome: 'needs_owner_decision', summary: ' ', questions: ['Which?'] },
          { outcome: 'completed', summary: 'x', questions: [3] },
          'I have a question: which table?',
        ]) {
          const advanced = await runPhase(phase, { raw });
          expect(advanced.result).toMatchObject({
            success: false,
            shouldHalt: true,
            haltReason: 'INVALID_OUTCOME_REPORT',
            taskStatus: phase.after[0],
          });
          expect(advanced.result.outcomeReport).toBeNull();
          const stalled = await runPhase(phase, { raw, advance: false });
          expect(stalled.result).toMatchObject({
            success: false,
            haltReason: 'INVALID_OUTCOME_REPORT',
          });
          expect(stalled.result.outcomeReport).toBeNull();
        }
      });

      it('keeps a failed or timed-out run’s reason whatever the report says', async () => {
        const failed = await runPhase(phase, {
          raw: ASKS,
          result: { exitCode: 3, stderr: 'boom' },
        });
        expect(failed.result).toMatchObject({
          success: false,
          haltReason: 'HARNESS_EXECUTION_FAILED',
          outcomeReport: ASKS,
        });
        const timedOut = await runPhase(phase, { raw: ASKS, result: { timedOut: true } });
        expect(timedOut.result).toMatchObject({
          success: false,
          haltReason: 'HARNESS_EXECUTION_FAILED',
          outcomeReport: ASKS,
        });
        expect(timedOut.result.error).toContain('time limit');
      });

      it('keeps native and disk safety failures ahead of invalid requested output', async () => {
        const raw = { outcome: 'finished', summary: 'invalid', questions: [] };
        for (const result of [{ exitCode: 7, stderr: 'native failure' }, { timedOut: true }]) {
          const failed = await runPhase(phase, { raw, result });
          expect(failed.result).toMatchObject({
            success: false,
            haltReason: 'HARNESS_EXECUTION_FAILED',
            outcomeReport: null,
          });
        }
        const disk = await runPhase(phase, {
          raw,
          after: ['Needs clarification', '<!-- CLARIFY\n 1. Which database?\n-->'],
        });
        expect(disk.result).toMatchObject({
          success: false,
          haltReason: 'NEEDS_CLARIFICATION',
          outcomeReport: null,
        });
      });

      it('keeps a halt read from disk whatever the report says', async () => {
        const { result } = await runPhase(phase, {
          raw: ASKS,
          after: ['Needs clarification', '<!-- CLARIFY\n 1. Which database?\n-->'],
        });
        expect(result).toMatchObject({
          success: false,
          haltReason: 'NEEDS_CLARIFICATION',
          outcomeReport: ASKS,
        });
      });

      it('asks nothing of an adapter that takes no schema, and reads no report from it', async () => {
        const { result, calls, taskFilePath } = await runPhase(phase, {
          raw: ASKS,
          takesSchema: false,
        });
        const command = `${phase.command} ${taskFilePath}`;
        expect(calls[0]!.prompt).toBe(phase.rules?.(command) ?? command);
        expect(calls[0]!.options!.outputSchema).toBeUndefined();
        expect(calls[0]!.options!.outputSchemaPath).toBeUndefined();
        expect(result).toMatchObject({ success: true, shouldHalt: false });
        expect(result.outcomeReport).toBeNull();
      });
    });

    it('implement halts on the report when the agent left the badge at In progress', async () => {
      const implement = PHASES.find((phase) => phase.name === 'implement')!;
      // The skill moves the badge to In progress before it works: an agent that asks ends here.
      const asked = await runPhase(implement, { raw: ASKS, after: ['In progress'] });
      expect(asked.result).toMatchObject({
        success: false,
        shouldHalt: true,
        haltReason: 'NEEDS_OWNER_DECISION',
        taskStatus: 'In progress',
        outcomeReport: ASKS,
      });
      const done = await runPhase(implement, { raw: COMPLETED, after: ['In progress'] });
      expect(done.result).toMatchObject({
        success: false,
        haltReason: 'STATUS_UNCHANGED',
        taskStatus: 'In progress',
        outcomeReport: COMPLETED,
      });
    });

    it('review halts on the report when the agent sent the work back and asks', async () => {
      const review = PHASES.find((phase) => phase.name === 'review')!;
      const asked = await runPhase(review, { raw: ASKS, after: ['In progress', BAD] });
      expect(asked.result).toMatchObject({
        success: false,
        shouldHalt: true,
        haltReason: 'NEEDS_OWNER_DECISION',
        taskStatus: 'In progress',
        outcomeReport: ASKS,
      });
      // A review that sends the work back and says completed is a review that ran to its end.
      const done = await runPhase(review, { raw: COMPLETED, after: ['In progress', BAD] });
      expect(done.result).toMatchObject({
        success: true,
        shouldHalt: false,
        taskStatus: 'In progress',
        outcomeReport: COMPLETED,
      });
    });

    it.each(PHASES.filter((phase) => phase.name === 'implement' || phase.name === 'rework'))(
      '$name keeps UNAUTHORIZED_COMMITS_DETECTED whatever the report says',
      async (phase) => {
        let reads = 0;
        vi.spyOn(gitModule, 'execGit').mockImplementation(async () => ({
          stdout: reads++ === 0 ? 'sha-before\n' : 'sha-after\n',
          stderr: '',
        }));
        const taskFilePath = await writeTask(...phase.before);
        const { adapter } = adapterFor(phase, { raw: ASKS });
        const result = await phase.run({ taskFilePath, workingDirectory: tempDir, adapter });
        expect(result).toMatchObject({
          success: false,
          haltReason: 'UNAUTHORIZED_COMMITS_DETECTED',
          outcomeReport: ASKS,
        });
      },
    );
  });
});
