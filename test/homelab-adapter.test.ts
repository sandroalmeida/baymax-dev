import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HomeLabAdapter,
  createHomeLabAdapter,
  HOMELAB_SERVERS,
  STATIC_MODEL_ROUTING,
  normalizeEndpointUrl,
  resolveHomeLabEndpoint,
  OpenCodeAdapter,
} from '../src/supervisor/index.js';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';

describe('HomeLabAdapter and Static Endpoint Configuration', () => {
  let tmpDir: string;
  let mockOpenCodeScript: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-homelab-test-')));
    mockOpenCodeScript = path.join(tmpDir, 'mock-opencode');
    fs.writeFileSync(
      mockOpenCodeScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
const provider = config.provider?.['baymax-local'];
if (args[0] === 'models') {
 const model = Object.keys(provider.models)[0];
 process.stdout.write('baymax-local/'+model+'\\n'+JSON.stringify({id:model,providerID:'baymax-local',name:model,variants:{}})+'\\n');
 process.exit(0);
}

process.stdout.write('ARGS:' + JSON.stringify(args) + '\\n');
process.stdout.write('BASE_URL:' + (provider?.options.baseURL || 'none') + '\\n');
process.stdout.write('OPENCODE_URL:' + (provider?.options.baseURL || 'none') + '\\n');
process.stdout.write('SERVER:' + (process.env.HOMELAB_SERVER || 'none') + '\\n');
process.stdout.write('MODEL:' + (process.env.HOMELAB_MODEL || 'none') + '\\n');
process.stdout.write('PROMPT:' + prompt + '\\n');
process.exit(0);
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

  describe('Static Constants & Server Definitions', () => {
    it('defines fixed Tailscale endpoints for llm-server and tesla-server', () => {
      expect(HOMELAB_SERVERS['llm-server']).toBeDefined();
      expect(HOMELAB_SERVERS['llm-server'].url).toBe('http://llm-server:8080/v1');
      expect(HOMELAB_SERVERS['llm-server'].defaultModel).toBe('gemma-4-26b');

      expect(HOMELAB_SERVERS['tesla-server']).toBeDefined();
      expect(HOMELAB_SERVERS['tesla-server'].url).toBe('http://tesla-server:8080/v1');
      expect(HOMELAB_SERVERS['tesla-server'].defaultModel).toBe('qwen-3.8-27b');
    });

    it('maps known model identifiers to designated static servers', () => {
      expect(STATIC_MODEL_ROUTING['gemma-4-26b'].url).toBe('http://llm-server:8080/v1');
      expect(STATIC_MODEL_ROUTING['gemma-4-26b'].server).toBe('llm-server');

      expect(STATIC_MODEL_ROUTING['gemma-26b'].url).toBe('http://llm-server:8080/v1');
      expect(STATIC_MODEL_ROUTING['gemma-26b'].server).toBe('llm-server');

      expect(STATIC_MODEL_ROUTING['qwen-3.8-27b'].url).toBe('http://tesla-server:8080/v1');
      expect(STATIC_MODEL_ROUTING['qwen-3.8-27b'].server).toBe('tesla-server');

      expect(STATIC_MODEL_ROUTING['qwen-27b'].url).toBe('http://tesla-server:8080/v1');
      expect(STATIC_MODEL_ROUTING['qwen-27b'].server).toBe('tesla-server');
    });
  });

  describe('URL Normalization', () => {
    it('appends /v1 if missing and preserves existing /v1 suffix', () => {
      expect(normalizeEndpointUrl('http://llm-server:8080')).toBe('http://llm-server:8080/v1');
      expect(normalizeEndpointUrl('http://llm-server:8080/')).toBe('http://llm-server:8080/v1');
      expect(normalizeEndpointUrl('http://llm-server:8080/v1')).toBe('http://llm-server:8080/v1');
      expect(normalizeEndpointUrl('http://tesla-server:8080/v1/')).toBe(
        'http://tesla-server:8080/v1',
      );
    });

    it('throws error on empty or invalid url string', () => {
      expect(() => normalizeEndpointUrl('')).toThrow('Endpoint URL must be a non-empty string');
      // @ts-expect-error test invalid type
      expect(() => normalizeEndpointUrl(null)).toThrow('Endpoint URL must be a non-empty string');
    });
  });

  describe('Static Routing Resolution (Architecture Decision 10)', () => {
    it('statically binds Gemma 4 26B to llm-server', () => {
      const res = resolveHomeLabEndpoint('gemma-4-26b');
      expect(res.server).toBe('llm-server');
      expect(res.url).toBe('http://llm-server:8080/v1');
      expect(res.model).toBe('gemma-4-26b');
    });

    it('statically binds Qwen 3.8 27B to tesla-server', () => {
      const res = resolveHomeLabEndpoint('qwen-3.8-27b');
      expect(res.server).toBe('tesla-server');
      expect(res.url).toBe('http://tesla-server:8080/v1');
      expect(res.model).toBe('qwen-3.8-27b');
    });

    it('resolves explicit server names directly', () => {
      const llm = resolveHomeLabEndpoint(undefined, undefined, 'llm-server');
      expect(llm.server).toBe('llm-server');
      expect(llm.url).toBe('http://llm-server:8080/v1');
      expect(llm.model).toBe('gemma-4-26b');

      const tesla = resolveHomeLabEndpoint(undefined, undefined, 'tesla-server');
      expect(tesla.server).toBe('tesla-server');
      expect(tesla.url).toBe('http://tesla-server:8080/v1');
      expect(tesla.model).toBe('qwen-3.8-27b');
    });

    it('resolves explicit custom endpoint override', () => {
      const custom = resolveHomeLabEndpoint('custom-model', 'http://node-3.mesh:8000');
      expect(custom.url).toBe('http://node-3.mesh:8000/v1');
      expect(custom.model).toBe('custom-model');
    });

    it('rejects dynamic cluster load-balancing on unmapped models without explicit endpoint', () => {
      expect(() => resolveHomeLabEndpoint('unmapped-cluster-model')).toThrow(
        /Dynamic load balancing is disabled/,
      );
    });

    it('rejects unknown server names', () => {
      expect(() => resolveHomeLabEndpoint(undefined, undefined, 'random-server')).toThrow(
        /Unknown home-lab server "random-server"/,
      );
    });

    it('throws when no routing parameters are passed', () => {
      expect(() => resolveHomeLabEndpoint()).toThrow(
        /HomeLab adapter requires at least one of model, server, or explicit endpointUrl/,
      );
    });
  });

  describe('HomeLabAdapter Implementation', () => {
    it('initializes with OpenCode kind and specialized name', () => {
      const adapter = new HomeLabAdapter({ model: 'gemma-4-26b' });
      expect(adapter.kind).toBe('opencode');
      expect(adapter.name).toBe('HomeLab OpenCode');

      const config = adapter.getEndpointConfig();
      expect(config.server).toBe('llm-server');
      expect(config.url).toBe('http://llm-server:8080/v1');
      adapter.dispose();
    });

    it('creates adapter instance via createHomeLabAdapter factory', () => {
      const adapter = createHomeLabAdapter({ model: 'qwen-3.8-27b' });
      expect(adapter).toBeInstanceOf(HomeLabAdapter);
      const config = adapter.getEndpointConfig();
      expect(config.server).toBe('tesla-server');
      expect(config.url).toBe('http://tesla-server:8080/v1');
      adapter.dispose();
    });

    it('builds native provider configuration for the Tailscale endpoint', () => {
      const adapter = new HomeLabAdapter({ model: 'gemma-4-26b' });
      const env = adapter.buildEnv();

      expect(
        JSON.parse(env.OPENCODE_CONFIG_CONTENT!).provider['baymax-local'].options.baseURL,
      ).toBe('http://llm-server:8080/v1');
      expect(env.OPENCODE_BASE_URL).toBeUndefined();
      expect(env.HOMELAB_SERVER).toBe('llm-server');
      expect(env.HOMELAB_MODEL).toBe('gemma-4-26b');
      adapter.dispose();
    });

    it('builds args passing correct model flag', () => {
      const adapter = new HomeLabAdapter({ model: 'qwen-3.8-27b' });
      const args = adapter.buildArgs('solve problem');

      expect(args).toContain('--model');
      expect(args).toContain('baymax-local/qwen-3.8-27b');
      expect(args[args.length - 1]).toBe('solve problem');
      adapter.dispose();
    });

    it('supports execution-level model and endpoint overrides', () => {
      const adapter = new HomeLabAdapter({ model: 'gemma-4-26b' });
      const env = adapter.buildEnv({ model: 'qwen-3.8-27b' });
      expect(
        JSON.parse(env.OPENCODE_CONFIG_CONTENT!).provider['baymax-local'].options.baseURL,
      ).toBe('http://tesla-server:8080/v1');
      expect(env.HOMELAB_SERVER).toBe('tesla-server');

      const args = adapter.buildArgs('test task', { model: 'qwen-3.8-27b' });
      expect(args).toContain('baymax-local/qwen-3.8-27b');
      adapter.dispose();
    });

    it('executes subprocess with Tailscale environment and model flags', async () => {
      const adapter = new HomeLabAdapter({
        model: 'gemma-4-26b',
        binaryPath: mockOpenCodeScript,
      });

      const result = await adapter.execute('test homelab prompt', tmpDir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('BASE_URL:http://llm-server:8080/v1');
      expect(result.stdout).toContain('OPENCODE_URL:http://llm-server:8080/v1');
      expect(result.stdout).toContain('SERVER:llm-server');
      expect(result.stdout).toContain('MODEL:gemma-4-26b');
      expect(result.stdout).toContain('PROMPT:test homelab prompt');
      adapter.dispose();
    });
  });

  describe('Orchestrator resolveHarnessAdapter Integration', () => {
    it('resolves HomeLabAdapter when stage specifies gemma-4-26b model', () => {
      const adapter = resolveHarnessAdapter({
        harness: 'homelab',
        model: 'gemma-4-26b',
      });

      expect(adapter).toBeInstanceOf(HomeLabAdapter);
      const homelab = adapter as HomeLabAdapter;
      expect(homelab.getEndpointConfig().server).toBe('llm-server');
    });

    it('resolves HomeLabAdapter when stage specifies qwen-3.8-27b model', () => {
      const adapter = resolveHarnessAdapter({
        harness: 'homelab',
        model: 'qwen-3.8-27b',
      });

      expect(adapter).toBeInstanceOf(HomeLabAdapter);
      const homelab = adapter as HomeLabAdapter;
      expect(homelab.getEndpointConfig().server).toBe('tesla-server');
    });

    it('resolves HomeLabAdapter when stage parameters specify llm-server endpoint', () => {
      const adapter = resolveHarnessAdapter({
        harness: 'opencode',
        model: 'custom',
        parameters: { endpoint: 'http://llm-server:8080' },
      });

      expect(adapter).toBeInstanceOf(HomeLabAdapter);
      const homelab = adapter as HomeLabAdapter;
      expect(homelab.getEndpointConfig().url).toBe('http://llm-server:8080/v1');
    });

    it('resolves regular OpenCodeAdapter for non-homelab models and endpoints', () => {
      const adapter = resolveHarnessAdapter({
        harness: 'opencode',
        model: 'deepseek-coder-v2',
      });

      expect(adapter).toBeInstanceOf(OpenCodeAdapter);
      expect(adapter).not.toBeInstanceOf(HomeLabAdapter);
    });
  });

  describe('Mutation Safeguards', () => {
    it('strictly locks llm-server URL to http://llm-server:8080/v1', () => {
      const expected = 'http://llm-server:8080/v1';
      expect(HOMELAB_SERVERS['llm-server'].url).toBe(expected);
      expect(resolveHomeLabEndpoint('gemma-4-26b').url).toBe(expected);
    });

    it('strictly locks tesla-server URL to http://tesla-server:8080/v1', () => {
      const expected = 'http://tesla-server:8080/v1';
      expect(HOMELAB_SERVERS['tesla-server'].url).toBe(expected);
      expect(resolveHomeLabEndpoint('qwen-3.8-27b').url).toBe(expected);
    });
  });
});
