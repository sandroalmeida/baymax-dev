import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import {
  ClaudeCodeAdapter,
  createClaudeAdapter,
  ProcessSupervisor,
} from '../src/supervisor/index.js';

describe('ClaudeCodeAdapter', () => {
  let tmpDir: string;
  let mockClaudeScript: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-claude-test-')));
    mockClaudeScript = path.join(tmpDir, 'mock-claude.js');
    fs.writeFileSync(
      mockClaudeScript,
      `
const args = process.argv.slice(2);
const pIndex = args.indexOf('-p');
const prompt = pIndex !== -1 ? args[pIndex + 1] : '';

if (prompt === 'failing task') {
  process.stderr.write('Fatal error occurred\\n');
  process.exit(42);
} else if (prompt === 'infinite loop') {
  setInterval(() => {}, 1000);
} else if (prompt === 'env') {
  for (const key of ['CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS']) {
    process.stdout.write(key + '=' + (process.env[key] ?? 'unset') + '\\n');
  }
  process.exit(0);
} else if (prompt === 'streaming') {
  process.stdout.write('chunk-one\\n');
  process.stderr.write('warn-one\\n');
  process.stdout.write('chunk-two\\n');
  process.exit(0);
} else {
  process.stdout.write('CWD:' + process.cwd() + '\\nPROMPT:' + prompt + '\\n');
  process.stderr.write('LOG:ready\\n');
  process.exit(0);
}
`,
    );
  });

  afterAll(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('initializes with default metadata', () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });
    expect(adapter.kind).toBe('claude');
    expect(adapter.name).toBe('Claude Code');
    expect(adapter.getSupervisor()).toBeInstanceOf(ProcessSupervisor);
  });

  it('formats claude -p invocation by default', () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });
    const args = adapter.buildArgs('Implement user login');
    expect(args).toEqual([
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'Implement user login',
    ]);
  });

  it('continues a session with --resume, and keeps every other flag (M8.4·1)', () => {
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
      sandbox: 'acceptEdits',
    });
    expect(adapter.resumesSessions).toBe(true);
    // Claude's usage on a continued turn is the turn's own.
    expect((adapter as { reportsSessionUsage?: boolean }).reportsSessionUsage).toBeUndefined();
    const schema = { type: 'object' };
    expect(
      adapter.buildArgs('Use the executions table.', {
        outputSchema: schema,
        resumeSessionId: 'session-1',
      }),
    ).toEqual([
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '--permission-mode',
      'acceptEdits',
      '--json-schema',
      JSON.stringify(schema),
      '--output-format',
      'stream-json',
      '--verbose',
      '--resume',
      'session-1',
      '-p',
      // The options end here: the message is free text and may begin with a hyphen.
      '--',
      'Use the executions table.',
    ]);
    expect(adapter.buildArgs('--model x', { resumeSessionId: 'session-1' }).slice(-3)).toEqual([
      '-p',
      '--',
      '--model x',
    ]);
    // A phase prompt is a slash command, and is built as before.
    expect(adapter.buildArgs('/refine-report a.html').slice(-2)).toEqual([
      '-p',
      '/refine-report a.html',
    ]);
    expect(adapter.buildArgs('/refine-report a.html')).not.toContain('--resume');
    adapter.dispose();
  });

  it('formats --model parameter when configured in constructor', () => {
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      model: 'claude-3-5-sonnet-20241022',
    });
    const args = adapter.buildArgs('Refactor database query');
    expect(args).toEqual([
      '--model',
      'claude-3-5-sonnet-20241022',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'Refactor database query',
    ]);
  });

  it('allows model parameter override during execute', () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null, model: 'claude-3-haiku' });
    const args = adapter.buildArgs('Run quick analysis', { model: 'claude-3-opus' });
    expect(args).toEqual([
      '--model',
      'claude-3-opus',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'Run quick analysis',
    ]);
  });

  it('passes the stage effort as --effort, and an execute-time effort overrides it', () => {
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      model: 'opus',
      reasoningEffort: 'high',
    });
    expect(adapter.buildArgs('Plan it')).toEqual([
      '--model',
      'opus',
      '--effort',
      'high',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'Plan it',
    ]);
    expect(adapter.buildArgs('Plan it', { reasoningEffort: 'max' })).toContain('max');
  });

  it('receives the stage effort from the phase adapter resolver', () => {
    const adapter = resolveHarnessAdapter({ harness: 'claude', model: 'opus', effort: 'medium' });
    expect((adapter as ClaudeCodeAdapter).buildArgs('p')).toEqual([
      '--model',
      'opus',
      '--effort',
      'medium',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'p',
    ]);
  });

  it('formats --dangerously-skip-permissions flag when enabled', () => {
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      dangerouslySkipPermissions: true,
    });
    const args = adapter.buildArgs('Run unattended refactor');
    expect(args).toEqual([
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'Run unattended refactor',
    ]);
  });

  it('includes extra arguments when configured', () => {
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      extraArgs: ['--verbose', '--max-turns', '5'],
    });
    const args = adapter.buildArgs('Inspect system');
    expect(args).toEqual([
      '--verbose',
      '--max-turns',
      '5',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'Inspect system',
    ]);
  });

  it('throws an error when prompt or cwd is missing', async () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });
    await expect(adapter.execute('', process.cwd())).rejects.toThrow(
      'Prompt must be a non-empty string',
    );
    await expect(adapter.execute('Test prompt', '')).rejects.toThrow(
      'Working directory (cwd) must be provided',
    );
  });

  it('executes command in target working directory and captures stdout/stderr', async () => {
    const supervisor = new ProcessSupervisor();
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null, supervisor });

    const result = await adapter.execute('test-task', tmpDir, {
      binaryPath: process.execPath,
      extraArgs: [mockClaudeScript],
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`CWD:${tmpDir}`);
    expect(result.stdout).toContain('PROMPT:test-task');
    expect(result.stderr).toContain('LOG:ready');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('runs headless with background tasks disabled and long Bash timeouts', async () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });

    const result = await adapter.execute('env', tmpDir, {
      binaryPath: process.execPath,
      extraArgs: [mockClaudeScript],
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1\n');
    expect(result.stdout).toContain(`BASH_DEFAULT_TIMEOUT_MS=${30 * 60 * 1000}\n`);
    expect(result.stdout).toContain(`BASH_MAX_TIMEOUT_MS=${60 * 60 * 1000}\n`);
  });

  it('lets execute-time env override the headless defaults', async () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });

    const result = await adapter.execute('env', tmpDir, {
      binaryPath: process.execPath,
      extraArgs: [mockClaudeScript],
      env: { BASH_MAX_TIMEOUT_MS: '1000' },
    });

    expect(result.stdout).toContain('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1\n');
    expect(result.stdout).toContain('BASH_MAX_TIMEOUT_MS=1000\n');
  });

  it('streams real-time stdout and stderr chunk events', async () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });
    const stdoutEvents: string[] = [];
    const stderrEvents: string[] = [];
    const stdoutCallbacks: string[] = [];
    const stderrCallbacks: string[] = [];

    adapter.on('data:stdout', (chunk) => stdoutEvents.push(chunk));
    adapter.on('data:stderr', (chunk) => stderrEvents.push(chunk));

    const result = await adapter.execute('streaming', tmpDir, {
      binaryPath: process.execPath,
      extraArgs: [mockClaudeScript],
      onStdoutChunk: (chunk) => stdoutCallbacks.push(chunk),
      onStderrChunk: (chunk) => stderrCallbacks.push(chunk),
    });

    expect(result.exitCode).toBe(0);
    expect(stdoutEvents.join('')).toContain('chunk-one\nchunk-two\n');
    expect(stderrEvents.join('')).toContain('warn-one\n');
    expect(stdoutCallbacks.join('')).toContain('chunk-one\nchunk-two\n');
    expect(stderrCallbacks.join('')).toContain('warn-one\n');
  });

  it('captures non-zero exit code without throwing unhandled rejection', async () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });

    const result = await adapter.execute('failing task', tmpDir, {
      binaryPath: process.execPath,
      extraArgs: [mockClaudeScript],
    });

    expect(result.exitCode).toBe(42);
    expect(result.stderr).toContain('Fatal error occurred');
  });

  it('handles execution timeouts', async () => {
    const adapter = new ClaudeCodeAdapter({ connectionRegistry: null });

    const result = await adapter.execute('infinite loop', tmpDir, {
      binaryPath: process.execPath,
      extraArgs: [mockClaudeScript],
      timeoutMs: 150,
    });

    expect(result.exitCode).not.toBe(0);
  });

  it('supports factory function and supervisor registration', () => {
    const adapter = createClaudeAdapter({
      connectionRegistry: null,
      model: 'claude-3-5-sonnet-20241022',
    });
    expect(adapter).toBeInstanceOf(ClaudeCodeAdapter);

    const supervisor = new ProcessSupervisor();
    supervisor.registerAdapter(adapter);
    expect(supervisor.getAdapter('claude')).toBe(adapter);
  });
});
