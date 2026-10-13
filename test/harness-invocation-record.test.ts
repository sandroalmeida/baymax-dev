import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_HEADLESS_ENV,
  ClaudeCodeAdapter,
  CodexAdapter,
  HomeLabAdapter,
  OpenCodeAdapter,
  REDACTED_ENV_VALUE,
  type HarnessInvocation,
} from '../src/supervisor/index.js';

const INHERITED = 'BAYMAX_TEST_INHERITED_ONLY';
const localModels = async (
  _binary: string,
  _args: string[],
  _cwd?: string,
  env?: NodeJS.ProcessEnv,
) => {
  const model = Object.keys(
    JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).provider['baymax-local'].models,
  )[0]!;
  return `baymax-local/${model}\n${JSON.stringify({ id: model, providerID: 'baymax-local', name: model, variants: {} })}\n`;
};

/**
 * The time limit of a run that is meant to hang. The supervisor counts it from the spawn, and the
 * stand-in installs its SIGTERM handler only once Node has started, so the limit leaves seconds
 * for that start: a signal that arrives first ends the process by its default action.
 */
const STARTUP_ALLOWANCE_MS = 3000;
/** Printed by a hanging stand-in after its SIGTERM handler is installed, and never before. */
const HANDLER_READY = 'sigterm-handler-ready';

/**
 * A stand-in CLI. It prints what it was really spawned with, so a test can compare that with the
 * invocation the adapter reported. A prompt of `hang-exit-0` waits and exits 0 on SIGTERM, as
 * codex does; `hang-ignore` ignores SIGTERM, so only the supervisor's SIGKILL ends it. Both say
 * when their handler is in place.
 */
const MOCK_CLI = `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
const names = (process.env.MOCK_REPORT_ENV || '').split(',').filter(Boolean);
const env = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));
process.stdout.write(JSON.stringify({ args, cwd: process.cwd(), env }) + '\\n');
if (prompt === 'hang-exit-0') {
  process.on('SIGTERM', () => process.exit(0));
  process.stdout.write('${HANDLER_READY}\\n');
  setInterval(() => {}, 1000);
} else if (prompt === 'hang-ignore') {
  process.on('SIGTERM', () => {});
  process.stdout.write('${HANDLER_READY}\\n');
  setInterval(() => {}, 1000);
} else if (prompt === 'fail') {
  process.exit(7);
}
`;

describe('Harness adapters report their invocation and how the process ended (M8.1·1)', () => {
  let tmpDir: string;
  let binary: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-invocation-')));
    binary = path.join(tmpDir, 'mock-cli');
    fs.writeFileSync(binary, MOCK_CLI, { mode: 0o755 });
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.env[INHERITED] = 'from-the-daemon';
  });

  afterEach(() => {
    delete process.env[INHERITED];
    delete process.env.MOCK_REPORT_ENV;
  });

  /** What the spawned process itself saw. */
  const spawned = (stdout: string) =>
    JSON.parse(stdout.split('\n')[0]!) as {
      args: string[];
      cwd: string;
      env: Record<string, string | null>;
    };

  it('Claude reports the binary, arguments, directory and only the variables it added', async () => {
    process.env.MOCK_REPORT_ENV = [...Object.keys(CLAUDE_HEADLESS_ENV), INHERITED].join(',');
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      binaryPath: binary,
      model: 'claude-opus-5-5',
    });
    const invocations: HarnessInvocation[] = [];

    const result = await adapter.execute('/refine-report docs/tasks/a.html', tmpDir, {
      reasoningEffort: 'high',
      onInvocation: (invocation) => invocations.push(invocation),
    });
    adapter.dispose();

    expect(invocations).toHaveLength(1);
    const [invocation] = invocations;
    const seen = spawned(result.stdout);
    expect(invocation!.command).toBe(binary);
    expect(invocation!.args).toEqual(seen.args);
    expect(invocation!.args).toEqual([
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      '/refine-report docs/tasks/a.html',
    ]);
    expect(invocation!.cwd).toBe(seen.cwd);
    expect(invocation!.env).toEqual({ ...CLAUDE_HEADLESS_ENV });
    // The process inherited the daemon's variable, and the report leaves it out.
    expect(seen.env[INHERITED]).toBe('from-the-daemon');
    expect(invocation!.env).not.toHaveProperty(INHERITED);
    for (const [name, value] of Object.entries(CLAUDE_HEADLESS_ENV)) {
      expect(seen.env[name]).toBe(value);
    }
  });

  it('Codex reports its exec invocation and adds no variables', async () => {
    const adapter = new CodexAdapter({ binaryPath: binary, model: 'gpt-6.1-sol' });
    const invocations: HarnessInvocation[] = [];

    const result = await adapter.execute('/review-report docs/tasks/a.html', tmpDir, {
      reasoningEffort: 'high',
      onInvocation: (invocation) => invocations.push(invocation),
    });
    adapter.dispose();

    expect(invocations).toEqual([
      {
        command: binary,
        args: spawned(result.stdout).args,
        cwd: tmpDir,
        env: {},
      },
    ]);
    expect(invocations[0]!.args).toEqual([
      'exec',
      '--model',
      'gpt-6.1-sol',
      '-c',
      'model_reasoning_effort="high"',
      '--json',
      '/review-report docs/tasks/a.html',
    ]);
  });

  it('OpenCode reports only its own variables and never an API key', async () => {
    process.env.MOCK_REPORT_ENV = [
      'BAYMAX_OPENCODE_API_KEY',
      'OPENCODE_CONFIG_CONTENT',
      INHERITED,
    ].join(',');
    const adapter = new OpenCodeAdapter({
      binaryPath: binary,
      model: 'm',
      baseUrl: 'http://localhost:9/v1',
      apiKey: 'sk-very-secret',
      modelRunner: localModels,
    });
    const invocations: HarnessInvocation[] = [];

    const result = await adapter.execute('hello', tmpDir, {
      onInvocation: (invocation) => invocations.push(invocation),
    });
    adapter.dispose();

    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.env).toEqual({
      OPENCODE_CONFIG_CONTENT: REDACTED_ENV_VALUE,
      BAYMAX_OPENCODE_API_KEY: REDACTED_ENV_VALUE,
    });
    expect(JSON.stringify(invocations[0])).not.toContain('sk-very-secret');
    // The process still received the real key and the inherited environment.
    const seen = spawned(result.stdout);
    expect(seen.env.BAYMAX_OPENCODE_API_KEY).toBe('sk-very-secret');
    expect(
      JSON.parse(seen.env.OPENCODE_CONFIG_CONTENT!).provider['baymax-local'].options.baseURL,
    ).toBe('http://localhost:9/v1');
    expect(seen.env[INHERITED]).toBe('from-the-daemon');
    expect(invocations[0]!.args).toEqual(seen.args);
  });

  it('OpenCode still spawns with the inherited environment plus its own', () => {
    const adapter = new OpenCodeAdapter({ model: 'local', baseUrl: 'http://localhost:9/v1' });
    const env = adapter.buildEnv();
    adapter.dispose();

    expect(env[INHERITED]).toBe('from-the-daemon');
    expect(env.PATH).toBe(process.env.PATH);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).provider['baymax-local'].options.baseURL).toBe(
      'http://localhost:9/v1',
    );
  });

  it('HomeLab reports the routed server and model with its endpoint', async () => {
    process.env.MOCK_REPORT_ENV = ['HOMELAB_SERVER', 'OPENCODE_CONFIG_CONTENT'].join(',');
    const adapter = new HomeLabAdapter({
      binaryPath: binary,
      model: 'gemma-4-26b',
      server: 'llm-server',
      fetchFn: async () => new Response(JSON.stringify({ data: [{ id: 'gemma-4-26b' }] })),
      modelRunner: localModels,
    });
    const invocations: HarnessInvocation[] = [];

    const result = await adapter.execute('hello', tmpDir, {
      onInvocation: (invocation) => invocations.push(invocation),
    });
    adapter.dispose();

    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.env).toEqual({
      OPENCODE_CONFIG_CONTENT: REDACTED_ENV_VALUE,
      BAYMAX_OPENCODE_API_KEY: REDACTED_ENV_VALUE,
      HOMELAB_SERVER: 'llm-server',
      HOMELAB_MODEL: 'gemma-4-26b',
    });
    const seen = spawned(result.stdout);
    expect(seen.env.HOMELAB_SERVER).toBe('llm-server');
    expect(
      JSON.parse(seen.env.OPENCODE_CONFIG_CONTENT!).provider['baymax-local'].options.baseURL,
    ).toBe('http://llm-server:8080/v1');
    expect(invocations[0]!.args).toEqual(seen.args);
    expect(adapter.buildEnv().HOMELAB_MODEL).toBe('gemma-4-26b');
  });

  it('reports the invocation before the process starts, including one that cannot start', async () => {
    const adapter = new CodexAdapter({ binaryPath: path.join(tmpDir, 'no-such-cli') });
    const invocations: HarnessInvocation[] = [];

    const result = await adapter.execute('hello', tmpDir, {
      onInvocation: (invocation) => invocations.push(invocation),
    });
    adapter.dispose();

    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.command).toBe(path.join(tmpDir, 'no-such-cli'));
    expect(result.exitCode).not.toBe(0);
    expect(result.timedOut).toBe(false);
  });

  describe.each([
    ['Claude', () => new ClaudeCodeAdapter({ connectionRegistry: null, binaryPath: binary })],
    ['Codex', () => new CodexAdapter({ binaryPath: binary })],
    ['OpenCode', () => new OpenCodeAdapter({ binaryPath: binary })],
  ] as const)('%s result', (_name, create) => {
    it('carries a clean exit', async () => {
      const adapter = create();
      const result = await adapter.execute('hello', tmpDir);
      adapter.dispose();

      expect(result).toMatchObject({
        exitCode: 0,
        processExitCode: 0,
        signal: null,
        timedOut: false,
      });
    });

    it('carries a failing exit code', async () => {
      const adapter = create();
      const result = await adapter.execute('fail', tmpDir);
      adapter.dispose();

      expect(result).toMatchObject({
        exitCode: 7,
        processExitCode: 7,
        signal: null,
        timedOut: false,
      });
    });

    it('carries timedOut when the CLI exits 0 on SIGTERM', async () => {
      const adapter = create();
      const result = await adapter.execute('hang-exit-0', tmpDir, {
        timeoutMs: STARTUP_ALLOWANCE_MS,
      });
      adapter.dispose();

      // The handler was in place when the signal came: the exit below is the handler's own.
      expect(result.stdout).toContain(HANDLER_READY);
      expect(result).toMatchObject({
        exitCode: 0,
        processExitCode: 0,
        signal: null,
        timedOut: true,
      });
    }, 15_000);

    it('carries the signal and no process exit code when the kill ends it', async () => {
      const adapter = create();
      const result = await adapter.execute('hang-ignore', tmpDir, {
        timeoutMs: STARTUP_ALLOWANCE_MS,
      });
      adapter.dispose();

      // The handler was in place when SIGTERM came, so the process ignored it and was killed.
      expect(result.stdout).toContain(HANDLER_READY);
      expect(result).toMatchObject({
        exitCode: 124,
        processExitCode: null,
        signal: 'SIGKILL',
        timedOut: true,
      });
    }, 15_000);
  });
});
