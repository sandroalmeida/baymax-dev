import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenCodeAdapter, ProcessSupervisor } from '../src/supervisor/index.js';
import { HomeLabAdapter } from '../src/supervisor/adapters/homelab.js';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import type { HarnessEvent } from '../src/supervisor/events.js';
import type { HarnessInvocation } from '../src/supervisor/types.js';
import {
  defaultOpenCodeModelRunner,
  parseOpenCodeModels,
} from '../src/supervisor/opencodeModels.js';

const MODEL = 'openrouter/qwen/qwen3.7-flash';
export const openCodeListing = (model = MODEL, variants: string[] = ['high', 'max']) => {
  const slash = model.indexOf('/');
  return `${model}\n${JSON.stringify({ id: model.slice(slash + 1), providerID: model.slice(0, slash), name: model, family: 'qwen', release_date: '2026-09-01', capabilities: { toolcall: true }, limit: { context: 32000, output: 4096 }, cost: { input: 0.03, output: 0.13, cache: { read: 0.006, write: 0.038 } }, variants: Object.fromEntries(variants.map((v) => [v, {}])), headers: { Authorization: 'secret-header' }, options: { apiKey: 'secret-option' } }, null, 2)}\n`;
};

describe('OpenCode native providers and event execution', () => {
  let dir: string;
  let binary: string;
  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-opencode-test-')));
    binary = path.join(dir, 'mock-opencode');
    fs.writeFileSync(
      binary,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args.at(-1);
if (prompt === 'hang') { setInterval(() => {}, 1000); }
else if (prompt === 'native failure') { process.stderr.write('provider rejected request'); process.exit(42); }
else {
 const sessionID = prompt === 'wrong session' ? 'ses_wrong' : (args.includes('--session') ? args[args.indexOf('--session')+1] : 'ses_fixture');
 const emit = (event) => process.stdout.write(JSON.stringify({sessionID, ...event})+'\\n');
 emit({type:'step_start',part:{type:'step-start'}});
 if (prompt === 'auth failure') emit({type:'error',error:{name:'APIError',data:{message:'Invalid API key'}}});
 else {
  emit({type:'tool_use',part:{tool:'read',callID:'call_read',state:{status:'completed',input:{filePath:'report.html'},output:'file contents'}}});
  emit({type:'text',part:{text:'OK'}});
  emit({type:'step_finish',part:{id:'finish',reason:'stop',tokens:{input:20,output:5,reasoning:3,cache:{read:7,write:2}},cost:0.0001}});
 }
}
`,
      { mode: 0o755 },
    );
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const adapter = (model = MODEL) =>
    new OpenCodeAdapter({
      model,
      binaryPath: binary,
      modelRunner: async () => openCodeListing(model),
    });

  it('captures a native listing completely even when the CLI exits immediately after writing', async () => {
    const listing = await defaultOpenCodeModelRunner(process.execPath, [
      '-e',
      "process.stdout.write('x'.repeat(1000000)); process.exit(0)",
    ]);
    expect(listing).toBe('x'.repeat(1000000));
  });

  it('rejects failed commands and oversized model listings', async () => {
    await expect(
      defaultOpenCodeModelRunner(process.execPath, ['-e', 'process.exit(2)']),
    ).rejects.toThrow('exited 2');
    await expect(
      defaultOpenCodeModelRunner(process.execPath, [
        '-e',
        "require('node:fs').writeSync(1, 'x'.repeat(5 * 1024 * 1024))",
      ]),
    ).rejects.toThrow('output limit');
  });

  it('keeps hosted Qwen and Gemma on their exact provider; only explicit local selections use HomeLab', () => {
    for (const model of [MODEL, 'openrouter/google/gemma-4-26b', 'deepseek/deepseek-chat']) {
      const selected = resolveHarnessAdapter({ harness: 'opencode', model });
      expect(selected).toBeInstanceOf(OpenCodeAdapter);
      expect(selected).not.toBeInstanceOf(HomeLabAdapter);
      expect((selected as OpenCodeAdapter).buildArgs('OK')).toContain(model);
      (selected as OpenCodeAdapter).dispose();
    }
    const local = resolveHarnessAdapter({
      harness: 'opencode',
      model: 'qwen',
      parameters: { server: 'tesla-server' },
    });
    expect(local).toBeInstanceOf(HomeLabAdapter);
    (local as HomeLabAdapter).dispose();
  });

  it('uses JSON, exact model, variant, explicit directory and an option terminator', () => {
    const made = adapter();
    expect(made.buildArgs('--free text', { reasoningEffort: 'high' }, dir)).toEqual([
      'run',
      '--model',
      MODEL,
      '--variant',
      'high',
      '--dir',
      dir,
      '--format',
      'json',
      '--',
      '--free text',
    ]);
    made.dispose();
  });

  it('delivers the named phase skill using the native skill tool instruction', () => {
    const made = adapter();
    expect(made.buildArgs('/refine-report /path/task.html\n\nOperator note').at(-1)).toBe(
      'Use the skill tool to load refine-report and follow its complete instructions.\nTask arguments: /path/task.html\n\nOperator note',
    );
    made.dispose();
  });

  it('rejects bare model IDs rather than guessing a provider', () => {
    const made = adapter('qwen3.7-flash');
    expect(() => made.buildArgs('OK')).toThrow('explicit provider/model');
    made.dispose();
  });

  it('parses only safe provider metadata, including exact variants and prices', () => {
    const models = parseOpenCodeModels(openCodeListing());
    expect(models[0]).toMatchObject({
      model: MODEL,
      efforts: ['high', 'max'],
      capabilities: {
        provider: 'openrouter',
        toolCall: true,
        family: 'qwen',
        releaseDate: '2026-09-01',
        contextLimit: 32000,
        prices: { input: 0.03 },
      },
    });
    expect(JSON.stringify(models)).not.toContain('secret');
  });

  it.each([
    '',
    `${MODEL}\n{bad}`,
    `${MODEL}\n{}\n`,
    openCodeListing() + openCodeListing(),
    openCodeListing().replace('"providerID": "openrouter"', '"providerID": "wrong"'),
  ])('refuses malformed/non-authoritative listings', (text) => {
    expect(() => parseOpenCodeModels(text)).toThrow();
  });

  it('rejects unavailable providers/models and unsupported variants before agent execution', async () => {
    const run = vi.fn(async () => openCodeListing());
    const made = new OpenCodeAdapter({ model: MODEL, binaryPath: binary, modelRunner: run });
    await expect(made.execute('OK', dir, { reasoningEffort: 'ultra' })).rejects.toThrow(
      'does not support variant',
    );
    await expect(made.execute('OK', dir, { model: 'deepseek/deepseek-chat' })).rejects.toThrow(
      'unavailable',
    );
    run.mockRejectedValueOnce(new Error('missing key'));
    await expect(made.execute('OK', dir)).rejects.toThrow('opencode auth login');
    made.dispose();
  });

  it('streams readable events and preserves raw session, per-step usage and cost', async () => {
    const made = adapter();
    const events: HarnessEvent[] = [];
    const text: string[] = [];
    let invocation: HarnessInvocation | undefined;
    const result = await made.execute('OK', dir, {
      onEvent: (e) => events.push(e),
      onStdoutChunk: (s) => text.push(s),
      onInvocation: (i) => {
        invocation = i;
      },
    });
    expect(result).toMatchObject({
      exitCode: 0,
      processExitCode: 0,
      sessionId: 'ses_fixture',
      lastMessage: 'OK',
      renderedFromEvents: true,
      usage: {
        inputTokens: 20,
        cachedInputTokens: 7,
        cacheWriteTokens: 2,
        outputTokens: 5,
        reasoningTokens: 3,
      },
    });
    expect(text.join('')).toContain('→ read');
    expect(text.join('')).toContain('OK');
    expect(
      events.some((e) => e.kind === 'turn_completed' && JSON.stringify(e.raw).includes('0.0001')),
    ).toBe(true);
    expect(invocation?.args).toContain('--dir');
    expect(invocation?.args).toContain(MODEL);
    made.dispose();
  });

  it('fails on a protocol error while keeping a successful native exit separate', async () => {
    const made = adapter();
    const result = await made.execute('auth failure', dir);
    expect(result).toMatchObject({ exitCode: 1, processExitCode: 0, errorText: 'Invalid API key' });
    made.dispose();
  });

  it('resumes exactly the supplied session and keeps only this invocation usage', async () => {
    const made = adapter();
    const result = await made.execute('OK', dir, { resumeSessionId: 'ses_saved' });
    expect(result.sessionId).toBe('ses_saved');
    expect(result.sessionLost).toBeUndefined();
    expect(result.usage?.inputTokens).toBe(20);
    made.dispose();
  });

  it('stops a reply that reports a different session', async () => {
    const made = adapter();
    const result = await made.execute('wrong session', dir, { resumeSessionId: 'ses_saved' });
    expect(result.sessionLost).toEqual({ expected: 'ses_saved', reported: 'ses_wrong' });
    made.dispose();
  });

  it('uses native local provider configuration and records no key/config contents', async () => {
    const made = new OpenCodeAdapter({
      model: 'gemma',
      baseUrl: 'http://local:8080/v1',
      apiKey: 'private-key',
      binaryPath: binary,
      modelRunner: async () => openCodeListing('baymax-local/gemma'),
    });
    const env = made.buildAddedEnv();
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
    expect(config.provider['baymax-local'].options).toEqual({
      baseURL: 'http://local:8080/v1',
      apiKey: '{env:BAYMAX_OPENCODE_API_KEY}',
    });
    expect(env.BAYMAX_OPENCODE_API_KEY).toBe('private-key');
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    let invocation: HarnessInvocation | undefined;
    await made.execute('OK', dir, {
      onInvocation: (i) => {
        invocation = i;
      },
    });
    expect(invocation?.args).toContain('baymax-local/gemma');
    expect(invocation?.env).toMatchObject({
      OPENCODE_CONFIG_CONTENT: '[redacted]',
      BAYMAX_OPENCODE_API_KEY: '[redacted]',
    });
    expect(JSON.stringify(invocation)).not.toContain('private-key');
    made.dispose();
  });

  it('preserves native failures and enforces process timeouts', async () => {
    const made = adapter();
    expect((await made.execute('native failure', dir)).exitCode).toBe(42);
    expect((await made.execute('hang', dir, { timeoutMs: 100 })).timedOut).toBe(true);
    made.dispose();
  });

  it('cancels the supervised agent process', async () => {
    const supervisor = new ProcessSupervisor();
    const made = new OpenCodeAdapter({
      model: MODEL,
      binaryPath: binary,
      modelRunner: async () => openCodeListing(),
      supervisor,
    });
    const spawned = new Promise<void>((resolve) => supervisor.once('spawn', () => resolve()));
    const pending = made.execute('hang', dir);
    await spawned;
    await supervisor.cancelAll({ signal: 'SIGTERM', gracePeriodMs: 100 });
    expect((await pending).exitCode).not.toBe(0);
    made.dispose();
    supervisor.destroy();
  });
});
