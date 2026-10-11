import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HomeLabAdapter,
  normalizeEndpointUrl,
  resolveHomeLabEndpoint,
  ProcessSupervisor,
} from '../src/supervisor/index.js';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import { assertHomeLabPipelineAvailable } from '../src/supervisor/homelabProbe.js';
import type { PipelineRecord } from '../src/db/types.js';

const listing: typeof fetch = async () =>
  new Response(JSON.stringify({ data: [{ id: '/models/new-model.gguf' }, { id: 'qwen-next' }] }));

describe('HomeLab explicit discovered routes', () => {
  let directory: string;
  let binary: string;
  let supervisor: ProcessSupervisor;
  beforeEach(() => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-local-route-')));
    binary = path.join(directory, 'opencode');
    fs.writeFileSync(
      binary,
      `#!/usr/bin/env node
const c=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT); const provider=c.provider['baymax-local']; const m=Object.keys(provider.models)[0];
if(process.argv[2]==='models') { process.stdout.write('baymax-local/'+m+'\\n'+JSON.stringify({id:m,name:m,providerID:'baymax-local',variants:{}})+'\\n'); }
else {process.stdout.write(JSON.stringify({type:'text',sessionID:'ses_local',part:{text:JSON.stringify({model:m,url:provider.options.baseURL,server:process.env.HOMELAB_SERVER})}})+'\\n');}
`,
      { mode: 0o755 },
    );
    supervisor = new ProcessSupervisor();
  });
  afterEach(() => {
    supervisor.destroy();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const adapter = (options = {}) =>
    new HomeLabAdapter({
      model: '/models/new-model.gguf',
      server: 'node-3',
      endpointUrl: 'http://node-3:8080/v1',
      fetchFn: listing,
      supervisor,
      binaryPath: binary,
      ...options,
    });

  it('normalizes a configured endpoint without permitting credentials or non-HTTP URLs', () => {
    expect(normalizeEndpointUrl('http://node-3:8080/')).toBe('http://node-3:8080/v1');
    expect(normalizeEndpointUrl('http://node-3:8080/custom/v1/')).toBe(
      'http://node-3:8080/custom/v1',
    );
    for (const url of [
      'file:///tmp',
      'http://a:b@node-3',
      'http://node-3?key=a',
      'http://node-3#fragment',
    ])
      expect(() => normalizeEndpointUrl(url)).toThrow();
  });
  it('never derives a server or model from a family name', () => {
    expect(() => resolveHomeLabEndpoint('gemma-4-26b')).toThrow('explicit endpoint');
    expect(() => resolveHomeLabEndpoint(undefined, 'http://node-3:8080')).toThrow(
      'exact advertised',
    );
    expect(resolveHomeLabEndpoint('arbitrary', 'http://new-node:8080', 'stable-node')).toEqual({
      url: 'http://new-node:8080/v1',
      server: 'stable-node',
      model: 'arbitrary',
    });
  });
  it('uses exact advertised IDs, saved endpoints and stable server IDs for native invocation', async () => {
    const route = adapter();
    const result = await route.execute('hello', directory);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      model: '/models/new-model.gguf',
      url: 'http://node-3:8080/v1',
      server: 'node-3',
    });
  });
  it.each(['endpointUrl', 'baseUrl'] as const)(
    'uses endpoint ahead of conflicting %s for task preflight and actual phase invocation',
    async (alias) => {
      const parameters = {
        server: 'node-3',
        endpoint: 'http://node-3:8080',
        [alias]: 'http://wrong-node:8080/v1',
      };
      const stage = { harness: 'homelab', model: '/models/new-model.gguf', parameters };
      const queried: string[] = [];
      const fetchFn: typeof fetch = async (input) => {
        queried.push(String(input));
        return listing(input);
      };
      await assertHomeLabPipelineAvailable(
        {
          id: 'fixture',
          name: 'Fixture',
          maxReviewRounds: 3,
          isDefault: false,
          isBuiltin: false,
          createdAt: '',
          updatedAt: '',
          refine: stage,
          implement: stage,
          review: stage,
          rework: stage,
        } satisfies PipelineRecord,
        { fetchFn },
      );
      expect(
        (resolveHarnessAdapter(stage, directory, supervisor) as HomeLabAdapter).getEndpointConfig()
          .url,
      ).toBe('http://node-3:8080/v1');
      const route = adapter({ ...parameters, fetchFn });
      const result = await route.execute('hello', directory, parameters);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.trim()).url).toBe('http://node-3:8080/v1');
      expect(queried).toEqual(['http://node-3:8080/v1/models', 'http://node-3:8080/v1/models']);
    },
  );
  it('keeps the chosen server when a model changes explicitly', () => {
    const route = adapter();
    expect(
      route.buildArgs('hello', {
        model: 'qwen-next',
        server: 'node-3',
        endpointUrl: 'http://node-3:8080/v1',
      }),
    ).toContain('baymax-local/qwen-next');
  });
  it('refuses unavailable or offline models before any native process starts', async () => {
    await expect(adapter({ model: 'old-model' }).execute('hello', directory)).rejects.toThrow(
      'no longer advertised',
    );
    await expect(
      adapter({
        fetchFn: async () => {
          throw new Error('offline');
        },
      }).execute('hello', directory),
    ).rejects.toThrow('unavailable');
    expect(supervisor.getActiveProcesses()).toHaveLength(0);
  });
  it('accounts for endpoint discovery in the phase deadline even if fetch ignores abort', async () => {
    const route = adapter({ fetchFn: () => new Promise<Response>(() => {}), timeoutMs: 50 });
    const start = Date.now();
    const result = await route.execute('hello', directory);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
    expect(Date.now() - start).toBeLessThan(300);
    expect(supervisor.getActiveProcesses()).toHaveLength(0);
  });
  it('cancels endpoint discovery before native execution', async () => {
    const route = adapter({ fetchFn: () => new Promise<Response>(() => {}) });
    const run = route.execute('hello', directory);
    setTimeout(() => supervisor.killAll(), 30);
    const result = await run;
    expect(result.exitCode).toBe(130);
    expect(supervisor.getActiveProcesses()).toHaveLength(0);
  });
  it('dispatches arbitrary registered servers through the existing phase factory', () => {
    const route = resolveHarnessAdapter(
      {
        harness: 'homelab',
        model: 'brand-new',
        parameters: { server: 'new-id', endpointUrl: 'http://new-node:8080/v1' },
      },
      directory,
      supervisor,
    ) as HomeLabAdapter;
    expect(route.getEndpointConfig()).toEqual({
      url: 'http://new-node:8080/v1',
      server: 'new-id',
      model: 'brand-new',
    });
  });
});
