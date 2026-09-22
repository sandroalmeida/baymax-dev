import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OpenCodeAdapter,
  createOpenCodeAdapter,
  ProcessSupervisor,
} from '../src/supervisor/index.js';

describe('OpenCodeAdapter', () => {
  let tmpDir: string;
  let mockOpenCodeScript: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-opencode-test-')));
    mockOpenCodeScript = path.join(tmpDir, 'mock-opencode');
    fs.writeFileSync(
      mockOpenCodeScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.length - 1];

if (prompt === 'failing execution') {
  process.stderr.write('Model inference failed\\n');
  process.exit(42);
} else if (prompt === 'infinite loop') {
  setInterval(() => {}, 1000);
} else if (prompt === 'streaming') {
  process.stdout.write('stream-chunk-1\\n');
  process.stderr.write('stream-warn-1\\n');
  process.stdout.write('stream-chunk-2\\n');
  process.exit(0);
} else {
  process.stdout.write('CWD:' + process.cwd() + '\\n');
  process.stdout.write('PROMPT:' + prompt + '\\n');
  process.stdout.write('BASE_URL:' + (process.env.OPENAI_BASE_URL || 'none') + '\\n');
  process.stdout.write('API_KEY:' + (process.env.OPENAI_API_KEY || 'none') + '\\n');
  process.stderr.write('LOG:ready\\n');
  process.exit(0);
}
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockOpenCodeScript, 0o755);
  });

  afterAll(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('initializes with default metadata', () => {
    const adapter = new OpenCodeAdapter();
    expect(adapter.kind).toBe('opencode');
    expect(adapter.name).toBe('OpenCode');
    expect(adapter.getSupervisor()).toBeInstanceOf(ProcessSupervisor);
    adapter.dispose();
  });

  it('formats opencode run invocation by default', () => {
    const adapter = new OpenCodeAdapter();
    const args = adapter.buildArgs('Implement sort algorithm');
    expect(args).toEqual(['run', 'Implement sort algorithm']);
    adapter.dispose();
  });

  it('formats --model parameter when configured in constructor', () => {
    const adapter = new OpenCodeAdapter({ model: 'deepseek-coder' });
    const args = adapter.buildArgs('Write unit tests');
    expect(args).toEqual(['run', '--model', 'deepseek-coder', 'Write unit tests']);
    adapter.dispose();
  });

  it('allows model parameter override during execute', () => {
    const adapter = new OpenCodeAdapter({ model: 'qwen2.5-coder' });
    const args = adapter.buildArgs('Optimize query', { model: 'deepseek-r1' });
    expect(args).toEqual(['run', '--model', 'deepseek-r1', 'Optimize query']);
    adapter.dispose();
  });

  it('includes extra arguments when configured', () => {
    const adapter = new OpenCodeAdapter({ extraArgs: ['--temperature', '0.2'] });
    const args = adapter.buildArgs('Inspect system');
    expect(args).toEqual(['run', '--temperature', '0.2', 'Inspect system']);
    adapter.dispose();
  });

  it('injects baseUrl and apiKey into process environment', () => {
    const adapter = new OpenCodeAdapter({
      baseUrl: 'http://192.168.1.100:8000/v1',
      apiKey: 'test-key-123',
    });
    const env = adapter.buildEnv();
    expect(env.OPENAI_BASE_URL).toBe('http://192.168.1.100:8000/v1');
    expect(env.OPENCODE_BASE_URL).toBe('http://192.168.1.100:8000/v1');
    expect(env.OPENAI_API_KEY).toBe('test-key-123');
    expect(env.OPENCODE_API_KEY).toBe('test-key-123');
    adapter.dispose();
  });

  it('throws an error when prompt or cwd is missing', async () => {
    const adapter = new OpenCodeAdapter();
    await expect(adapter.execute('', process.cwd())).rejects.toThrow(
      'Prompt must be a non-empty string',
    );
    await expect(adapter.execute('Test prompt', '')).rejects.toThrow(
      'Working directory (cwd) must be provided',
    );
    adapter.dispose();
  });

  it('executes command in target working directory with injected home-lab URL', async () => {
    const supervisor = new ProcessSupervisor();
    const adapter = new OpenCodeAdapter({ supervisor });

    const result = await adapter.execute('home-lab-task', tmpDir, {
      binaryPath: mockOpenCodeScript,
      baseUrl: 'http://homelab-node:8080/v1',
      apiKey: 'secret-token',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`CWD:${tmpDir}`);
    expect(result.stdout).toContain('PROMPT:home-lab-task');
    expect(result.stdout).toContain('BASE_URL:http://homelab-node:8080/v1');
    expect(result.stdout).toContain('API_KEY:secret-token');
    expect(result.stderr).toContain('LOG:ready');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    adapter.dispose();
    supervisor.destroy();
  });

  it('streams real-time stdout and stderr chunk events', async () => {
    const adapter = new OpenCodeAdapter();
    const stdoutEvents: string[] = [];
    const stderrEvents: string[] = [];
    const stdoutCallbacks: string[] = [];
    const stderrCallbacks: string[] = [];

    adapter.on('data:stdout', (chunk) => stdoutEvents.push(chunk));
    adapter.on('data:stderr', (chunk) => stderrEvents.push(chunk));

    const result = await adapter.execute('streaming', tmpDir, {
      binaryPath: mockOpenCodeScript,
      onStdoutChunk: (chunk) => stdoutCallbacks.push(chunk),
      onStderrChunk: (chunk) => stderrCallbacks.push(chunk),
    });

    expect(result.exitCode).toBe(0);
    expect(stdoutEvents.join('')).toContain('stream-chunk-1\nstream-chunk-2\n');
    expect(stderrEvents.join('')).toContain('stream-warn-1\n');
    expect(stdoutCallbacks.join('')).toContain('stream-chunk-1\nstream-chunk-2\n');
    expect(stderrCallbacks.join('')).toContain('stream-warn-1\n');
    adapter.dispose();
  });

  it('captures non-zero exit code without throwing unhandled rejection', async () => {
    const adapter = new OpenCodeAdapter();

    const result = await adapter.execute('failing execution', tmpDir, {
      binaryPath: mockOpenCodeScript,
    });

    expect(result.exitCode).toBe(42);
    expect(result.stderr).toContain('Model inference failed');
    adapter.dispose();
  });

  it('handles execution timeouts', async () => {
    const adapter = new OpenCodeAdapter();

    const result = await adapter.execute('infinite loop', tmpDir, {
      binaryPath: mockOpenCodeScript,
      timeoutMs: 150,
    });

    expect(result.exitCode).not.toBe(0);
    adapter.dispose();
  });

  it('supports factory function and supervisor registration', () => {
    const adapter = createOpenCodeAdapter({ model: 'deepseek-coder' });
    expect(adapter).toBeInstanceOf(OpenCodeAdapter);

    const supervisor = new ProcessSupervisor();
    supervisor.registerAdapter(adapter);
    expect(supervisor.getAdapter('opencode')).toBe(adapter);
    adapter.dispose();
    supervisor.destroy();
  });
});
