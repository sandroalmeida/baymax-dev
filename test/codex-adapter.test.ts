import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodexAdapter, createCodexAdapter, ProcessSupervisor } from '../src/supervisor/index.js';

describe('CodexAdapter', () => {
  let tmpDir: string;
  let mockCodexScript: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-codex-test-')));
    mockCodexScript = path.join(tmpDir, 'mock-codex');
    fs.writeFileSync(
      mockCodexScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.length - 1];

if (prompt === 'failing review') {
  process.stderr.write('Reviewer rejected changes\\n');
  process.exit(42);
} else if (prompt === 'infinite loop') {
  setInterval(() => {}, 1000);
} else if (prompt === 'streaming') {
  process.stdout.write('audit-start\\n');
  process.stderr.write('audit-warn\\n');
  process.stdout.write('audit-finish\\n');
  process.exit(0);
} else {
  process.stdout.write('CWD:' + process.cwd() + '\\nPROMPT:' + prompt + '\\n');
  process.stderr.write('LOG:ready\\n');
  process.exit(0);
}
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockCodexScript, 0o755);
  });

  afterAll(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('initializes with default metadata', () => {
    const adapter = new CodexAdapter();
    expect(adapter.kind).toBe('codex');
    expect(adapter.name).toBe('Codex');
    expect(adapter.getSupervisor()).toBeInstanceOf(ProcessSupervisor);
    adapter.dispose();
  });

  it('formats codex exec invocation by default', () => {
    const adapter = new CodexAdapter();
    const args = adapter.buildArgs('Review the diff against spec');
    expect(args).toEqual(['exec', '--json', 'Review the diff against spec']);
    adapter.dispose();
  });

  it('formats --model parameter when configured in constructor', () => {
    const adapter = new CodexAdapter({ model: 'o3-mini' });
    const args = adapter.buildArgs('Review changes');
    expect(args).toEqual(['exec', '--model', 'o3-mini', '--json', 'Review changes']);
    adapter.dispose();
  });

  it('passes reasoning effort as a model_reasoning_effort config override', () => {
    const adapter = new CodexAdapter({ reasoningEffort: 'high' });
    const args = adapter.buildArgs('Adversarial security review');
    expect(args).toEqual([
      'exec',
      '-c',
      'model_reasoning_effort="high"',
      '--json',
      'Adversarial security review',
    ]);
    expect(args).not.toContain('--reasoning-effort');
    adapter.dispose();
  });

  it('allows model and reasoning-effort parameter override during execute', () => {
    const adapter = new CodexAdapter({ model: 'o1', reasoningEffort: 'medium' });
    const args = adapter.buildArgs('Deep audit', { model: 'o3', reasoningEffort: 'high' });
    expect(args).toEqual([
      'exec',
      '--model',
      'o3',
      '-c',
      'model_reasoning_effort="high"',
      '--json',
      'Deep audit',
    ]);
    adapter.dispose();
  });

  it('continues a session with `exec resume`, the session ID before the message (M8.4·1)', () => {
    const adapter = new CodexAdapter({
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
      sandbox: 'workspace-write',
    });
    expect(adapter.resumesSessions).toBe(true);
    // Codex counts the whole session in a continued turn's usage.
    expect(adapter.reportsSessionUsage).toBe(true);
    const options = { outputSchemaPath: '/data/schemas/outcome.json' };
    expect(
      adapter.buildArgs('Yes, add the column.', { ...options, resumeSessionId: 'thread-1' }),
    ).toEqual([
      'exec',
      'resume',
      '--model',
      'gpt-6.1-sol',
      '-c',
      'model_reasoning_effort="high"',
      // `exec resume` has no --sandbox flag: the mode is a config override.
      '-c',
      'sandbox_mode="workspace-write"',
      '--output-schema',
      '/data/schemas/outcome.json',
      '--json',
      // The options end here: the message is free text and may begin with a hyphen.
      '--',
      'thread-1',
      'Yes, add the column.',
    ]);
    // A run that starts its own session is built as before.
    expect(adapter.buildArgs('/implement-report a.html', options)).toEqual([
      'exec',
      '--model',
      'gpt-6.1-sol',
      '-c',
      'model_reasoning_effort="high"',
      '--sandbox',
      'workspace-write',
      '--output-schema',
      '/data/schemas/outcome.json',
      '--json',
      '/implement-report a.html',
    ]);
    // No sandbox on the record: none is sent. A mode that is not listed is refused on resume too.
    expect(new CodexAdapter().buildArgs('Go on', { resumeSessionId: 'thread-1' })).toEqual([
      'exec',
      'resume',
      '--json',
      '--',
      'thread-1',
      'Go on',
    ]);
    expect(
      new CodexAdapter().buildArgs('- a list\n--json', { resumeSessionId: 'thread-1' }).slice(-3),
    ).toEqual(['--', 'thread-1', '- a list\n--json']);
    expect(() =>
      adapter.buildArgs('Go on', { resumeSessionId: 'thread-1', sandbox: 'anything-goes' }),
    ).toThrow(/sandbox/);
    adapter.dispose();
  });

  it('includes extra arguments when configured', () => {
    const adapter = new CodexAdapter({ extraArgs: ['--full-context', '--sandbox'] });
    const args = adapter.buildArgs('Inspect system');
    expect(args).toEqual(['exec', '--full-context', '--sandbox', '--json', 'Inspect system']);
    adapter.dispose();
  });

  it('throws an error when prompt or cwd is missing', async () => {
    const adapter = new CodexAdapter();
    await expect(adapter.execute('', process.cwd())).rejects.toThrow(
      'Prompt must be a non-empty string',
    );
    await expect(adapter.execute('Test prompt', '')).rejects.toThrow(
      'Working directory (cwd) must be provided',
    );
    adapter.dispose();
  });

  it('executes command in target working directory and captures stdout/stderr', async () => {
    const supervisor = new ProcessSupervisor();
    const adapter = new CodexAdapter({ supervisor });

    const result = await adapter.execute('review-task', tmpDir, {
      binaryPath: mockCodexScript,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`CWD:${tmpDir}`);
    expect(result.stdout).toContain('PROMPT:review-task');
    expect(result.stderr).toContain('LOG:ready');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    adapter.dispose();
    supervisor.destroy();
  });

  it('streams real-time stdout and stderr chunk events', async () => {
    const adapter = new CodexAdapter();
    const stdoutEvents: string[] = [];
    const stderrEvents: string[] = [];
    const stdoutCallbacks: string[] = [];
    const stderrCallbacks: string[] = [];

    adapter.on('data:stdout', (chunk) => stdoutEvents.push(chunk));
    adapter.on('data:stderr', (chunk) => stderrEvents.push(chunk));

    const result = await adapter.execute('streaming', tmpDir, {
      binaryPath: mockCodexScript,
      onStdoutChunk: (chunk) => stdoutCallbacks.push(chunk),
      onStderrChunk: (chunk) => stderrCallbacks.push(chunk),
    });

    expect(result.exitCode).toBe(0);
    expect(stdoutEvents.join('')).toContain('audit-start\naudit-finish\n');
    expect(stderrEvents.join('')).toContain('audit-warn\n');
    expect(stdoutCallbacks.join('')).toContain('audit-start\naudit-finish\n');
    expect(stderrCallbacks.join('')).toContain('audit-warn\n');
    adapter.dispose();
  });

  it('captures non-zero exit code without throwing unhandled rejection', async () => {
    const adapter = new CodexAdapter();

    const result = await adapter.execute('failing review', tmpDir, {
      binaryPath: mockCodexScript,
    });

    expect(result.exitCode).toBe(42);
    expect(result.stderr).toContain('Reviewer rejected changes');
    adapter.dispose();
  });

  it('handles execution timeouts', async () => {
    const adapter = new CodexAdapter();

    const result = await adapter.execute('infinite loop', tmpDir, {
      binaryPath: mockCodexScript,
      timeoutMs: 150,
    });

    expect(result.exitCode).not.toBe(0);
    adapter.dispose();
  });

  it('supports factory function and supervisor registration', () => {
    const adapter = createCodexAdapter({ model: 'o3-mini', reasoningEffort: 'high' });
    expect(adapter).toBeInstanceOf(CodexAdapter);

    const supervisor = new ProcessSupervisor();
    supervisor.registerAdapter(adapter);
    expect(supervisor.getAdapter('codex')).toBe(adapter);
    adapter.dispose();
    supervisor.destroy();
  });
});
