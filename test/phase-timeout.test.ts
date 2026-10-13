import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runImplementationPhase } from '../src/orchestrator/phases/implement.js';
import { runRefinementPhase } from '../src/orchestrator/phases/refine.js';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import { runReworkPhase } from '../src/orchestrator/phases/rework.js';
import { phaseTimeoutMessage } from '../src/orchestrator/stageParameters.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';

const FAILED_REVIEW =
  '<div class="callout callout--bad"><b>Review 2026-09-28 — confidence 70</b></div>';
const PASSING_REVIEW =
  '<div class="callout callout--good"><b>Review 2026-09-29 — confidence 95 — promoted to QA</b></div>';

/**
 * The time limit of a run that is meant to hang. The supervisor counts it from the spawn, and the
 * stand-in does its work and installs its SIGTERM handler only once Node has started, so the
 * limit leaves seconds for that start: a signal that arrives first ends the process by its
 * default action, whatever it had done by then.
 */
const STARTUP_ALLOWANCE_MS = 3000;
/** Printed by the stand-in after its SIGTERM handler is installed, and never before. */
const HANDLER_READY = 'sigterm-handler-ready';

/**
 * A stand-in codex. It first does the phase's whole job on disk (the report reaches the status
 * the phase is meant to produce), then hangs, and exits 0 when the supervisor's SIGTERM arrives,
 * as codex-cli does. Only the time limit distinguishes this run from a clean one.
 */
const MOCK_CODEX = `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = process.argv[process.argv.length - 1];
const [command, reportPath] = prompt.split('\\n')[0].split(' ');
const next = {
  '/refine-report': 'Ready',
  '/implement-report': 'In Review',
  '/review-report': 'QA',
  '/address-report-review': 'In Review',
}[command];
let report = fs.readFileSync(reportPath, 'utf8');
report = report.replace(/(<b>Status<\\/b> <span class="badge">)[^<]*/, '$1' + next);
if (next === 'QA') report = report.replace('<!--verdict-->', ${JSON.stringify(PASSING_REVIEW)});
fs.writeFileSync(reportPath, report);
process.stdout.write('work done\\n');
if (process.env.MOCK_CODEX_EXIT_NOW) process.exit(0);
process.on('SIGTERM', () => process.exit(0));
process.stdout.write('${HANDLER_READY}\\n');
setInterval(() => {}, 1000);
`;

const report = (status: string, extra = '') =>
  `<html><body><div class="eyebrow">Issue · Task</div><h1>Task</h1><div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div><!--verdict-->${extra}</body></html>`;

const phases = [
  ['refine', 'Open', '', 'Ready', runRefinementPhase],
  ['implement', 'Ready', '', 'In Review', runImplementationPhase],
  ['review', 'In Review', '', 'QA', runReviewPhase],
  ['rework', 'In progress', FAILED_REVIEW, 'In Review', runReworkPhase],
] as const;

describe('A phase that reaches its time limit halts whatever the CLI exits with (M8.1·1)', () => {
  let tmpDir: string;
  let binary: string;
  let taskFile: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-phase-timeout-')));
    binary = path.join(tmpDir, 'mock-codex');
    fs.writeFileSync(binary, MOCK_CODEX, { mode: 0o755 });
    taskFile = path.join(tmpDir, 'task-a.html');
  });

  afterEach(() => {
    delete process.env.MOCK_CODEX_EXIT_NOW;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe.each(phases)('%s', (phase, initial, extra, produced, run) => {
    it('halts a run the supervisor stopped, though the CLI exited 0 and the report advanced', async () => {
      fs.writeFileSync(taskFile, report(initial, extra));
      const adapter = new CodexAdapter({ binaryPath: binary });

      const result = await run({
        taskFilePath: taskFile,
        workingDirectory: tmpDir,
        adapter,
        timeoutMs: STARTUP_ALLOWANCE_MS,
        skipGitCheck: true,
      });
      adapter.dispose();

      // The handler was in place when the signal came: the exit 0 below is the handler's own.
      expect(result.stdout).toContain(HANDLER_READY);
      // The fake did the phase's work, so nothing but the time limit can explain the halt.
      expect(fs.readFileSync(taskFile, 'utf8')).toContain(`<span class="badge">${produced}`);
      expect(result.exitCode).toBe(0);
      expect(result.success).toBe(false);
      expect(result.shouldHalt).toBe(true);
      expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
      expect(result.error).toBe(`Phase ${phase} timed out after its 3s time limit and was stopped`);
      expect(result.stdout).toContain('work done');
    }, 15_000);

    it('passes the same run when it ends inside its time limit', async () => {
      process.env.MOCK_CODEX_EXIT_NOW = '1';
      fs.writeFileSync(taskFile, report(initial, extra));
      const adapter = new CodexAdapter({ binaryPath: binary });

      const result = await run({
        taskFilePath: taskFile,
        workingDirectory: tmpDir,
        adapter,
        timeoutMs: 10_000,
        skipGitCheck: true,
      });
      adapter.dispose();

      expect(result.success).toBe(true);
      expect(result.shouldHalt).toBe(false);
      expect(result.taskStatus).toBe(produced);
    });
  });

  it('names the limit in seconds once it reaches one second', () => {
    expect(phaseTimeoutMessage('review', 3_600_000)).toBe(
      'Phase review timed out after its 3600s time limit and was stopped',
    );
    expect(phaseTimeoutMessage('review', undefined)).toBe('Phase review timed out and was stopped');
  });
});
