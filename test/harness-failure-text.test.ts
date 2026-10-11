import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runImplementationPhase } from '../src/orchestrator/phases/implement.js';
import { runRefinementPhase } from '../src/orchestrator/phases/refine.js';
import { runReviewPhase } from '../src/orchestrator/phases/review.js';
import { runReworkPhase } from '../src/orchestrator/phases/rework.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { CodexAdapter } from '../src/supervisor/adapters/codex.js';
import { harnessFailureText } from '../src/supervisor/invocation.js';
import { runVerificationCall } from '../src/supervisor/modelVerification.js';

/** What codex-cli 0.159.3 leaves on stderr on every `exec --json` run, failed or not. */
const CODEX_STDERR = 'Reading additional input from stdin...';
const CAUSE = 'The model `bogus-model` does not exist or you do not have access to it.';
const FAILED_REVIEW =
  '<div class="callout callout--bad"><b>Review 2026-09-28 — confidence 70</b></div>';

/**
 * A stand-in for a failing CLI, scripted by MOCK_FAILURE:
 * - `codex`: as codex-cli does when the provider rejects the model. The constant line and a log
 *   line go to stderr, the cause arrives as an `error` event and again as `turn.failed`, exit 1.
 * - `claude-quiet`: several messages and a tool call, nothing on stderr, no error event, exit 1.
 * - `stderr-only`: nothing on stdout, the cause on stderr, exit 1.
 */
const MOCK_CLI = `#!/usr/bin/env node
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const mode = process.env.MOCK_FAILURE;
if (mode === 'codex') {
  process.stderr.write(${JSON.stringify(CODEX_STDERR)} + '\\n');
  process.stderr.write('2026-10-06T19:00:00Z ERROR codex_api::endpoint: request failed\\n');
  emit({ type: 'thread.started', thread_id: 't-1' });
  emit({ type: 'turn.started' });
  emit({ type: 'error', message: ${JSON.stringify(CAUSE)} });
  emit({ type: 'turn.failed', error: { message: ${JSON.stringify(CAUSE)} } });
} else if (mode === 'claude-quiet') {
  const say = (text) =>
    emit({ type: 'assistant', session_id: 's', message: { content: [{ type: 'text', text }] } });
  say('Looking at the report first.');
  emit({
    type: 'assistant',
    session_id: 's',
    message: { content: [{ type: 'tool_use', id: 'tu', name: 'Bash', input: { command: 'ls' } }] },
  });
  emit({
    type: 'user',
    session_id: 's',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tu', content: 'a.txt' }] },
  });
  say('I could not finish: the working tree is locked.');
} else {
  process.stderr.write('fatal: cannot reach the provider\\n');
}
process.exit(1);
`;

const report = (status: string, extra = '') =>
  `<html><body><div class="meta-row"><span><b>Status</b> <span class="badge">${status}</span></span></div>${extra}</body></html>`;

const phases = [
  ['refine', 'Open', '', runRefinementPhase],
  ['implement', 'Ready', '', runImplementationPhase],
  ['review', 'In Review', '', runReviewPhase],
  ['rework', 'In progress', FAILED_REVIEW, runReworkPhase],
] as const;

describe('Why a harness run failed, in event mode (M8.1·2)', () => {
  let tmpDir: string;
  let binary: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-failure-text-')));
    binary = path.join(tmpDir, 'mock-cli');
    fs.writeFileSync(binary, MOCK_CLI, { mode: 0o755 });
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  afterEach(() => {
    delete process.env.MOCK_FAILURE;
  });

  describe.each(phases)('%s halt message', (phase, initial, extra, run) => {
    it('names the error Codex reported in its events, not the line it always leaves on stderr', async () => {
      process.env.MOCK_FAILURE = 'codex';
      const taskFile = path.join(tmpDir, `task-${phase}.html`);
      fs.writeFileSync(taskFile, report(initial, extra));
      const adapter = new CodexAdapter({ binaryPath: binary });

      const result = await run({
        taskFilePath: taskFile,
        workingDirectory: tmpDir,
        adapter,
        skipGitCheck: true,
      });
      adapter.dispose();

      expect(result.success).toBe(false);
      expect(result.haltReason).toBe('HARNESS_EXECUTION_FAILED');
      expect(result.exitCode).toBe(1);
      expect(result.error).toContain(CAUSE);
      expect(result.error).not.toContain(CODEX_STDERR);
      expect(result.error).toMatch(/failed with exit code 1: The model `bogus-model`/);
      // Stderr itself is still returned whole, for the terminal and the record.
      expect(result.stderr).toContain(CODEX_STDERR);
    });
  });

  it('gives the model verifier the error Codex reported', async () => {
    process.env.MOCK_FAILURE = 'codex';
    const outcome = await runVerificationCall(
      { harness: 'codex', model: 'bogus-model' },
      { adapterFactory: () => new CodexAdapter({ binaryPath: binary }) },
    );

    expect(outcome).toEqual({ passed: false, error: CAUSE });
  });

  it('shows and keeps an error once when the CLI reports it twice', async () => {
    process.env.MOCK_FAILURE = 'codex';
    const adapter = new CodexAdapter({ binaryPath: binary });
    const result = await adapter.execute('prompt', tmpDir);
    adapter.dispose();

    expect(result.errorText).toBe(CAUSE);
    expect(result.stdout).toBe(`error: ${CAUSE}\n`);
  });

  it('gives a Claude run that failed quietly its last message, not everything it printed', async () => {
    process.env.MOCK_FAILURE = 'claude-quiet';
    const taskFile = path.join(tmpDir, 'task-quiet.html');
    fs.writeFileSync(taskFile, report('Ready'));
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null, binaryPath: binary });

    const result = await runImplementationPhase({
      taskFilePath: taskFile,
      workingDirectory: tmpDir,
      adapter,
      skipGitCheck: true,
    });
    adapter.dispose();

    expect(result.error).toBe(
      'Harness process failed with exit code 1: I could not finish: the working tree is locked.',
    );
    // The whole run is still there for the terminal.
    expect(result.stdout).toContain('Looking at the report first.');
    expect(result.stdout).toContain('→ Bash: ls');
  });

  it('still reports stderr when the CLI printed no event at all', async () => {
    process.env.MOCK_FAILURE = 'stderr-only';
    const outcome = await runVerificationCall(
      { harness: 'claude', model: 'm' },
      {
        adapterFactory: () =>
          new ClaudeCodeAdapter({ connectionRegistry: null, binaryPath: binary }),
      },
    );

    expect(outcome).toEqual({ passed: false, error: 'fatal: cannot reach the provider' });
  });

  it('prefers reported errors, then stderr, then the last message, then the output', () => {
    const all = {
      stdout: 'everything\n',
      stderr: 'on stderr\n',
      errorText: 'reported',
      lastMessage: 'last',
    };
    expect(harnessFailureText(all)).toBe('reported');
    expect(harnessFailureText({ ...all, errorText: undefined })).toBe('on stderr');
    expect(harnessFailureText({ ...all, errorText: ' ', stderr: '\n' })).toBe('last');
    expect(harnessFailureText({ stdout: 'everything\n', stderr: '' })).toBe('everything');
    expect(harnessFailureText({ stdout: '', stderr: '' })).toBe('');
  });
});
