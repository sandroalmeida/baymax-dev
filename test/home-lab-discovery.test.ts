import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabaseManager,
  MigrationRunner,
  HarnessModelStore,
  seedDefaultSkills,
  PipelineStore,
  type DatabaseManager,
} from '../src/db/index.js';
import { HomeLabServerStore, homeLabModelKey } from '../src/db/homeLabServers.js';
import {
  refreshHomeLabServers,
  getModelCatalog,
  affectedHomeLabPipelines,
} from '../src/supervisor/modelDiscovery.js';
import { buildApp } from '../src/server/app.js';
import { catalogModelProblem } from '../src/server/routes/pipelines.js';
import {
  runVerificationCall,
  verifyCatalogModel,
  LOCAL_VERIFY_FILE,
  LOCAL_VERIFY_CONTENT,
} from '../src/supervisor/modelVerification.js';

let manager: DatabaseManager;
let servers: HomeLabServerStore;
let models: HarnessModelStore;
const answers: Record<string, string[] | 'offline' | 'malformed'> = {};
const fetchFn: typeof fetch = async (input) => {
  const name = new URL(String(input)).hostname;
  const answer = answers[name];
  if (answer === 'offline') throw new Error('connection refused');
  return new Response(
    JSON.stringify(
      answer === 'malformed'
        ? { data: [{ id: 4 }] }
        : { data: (answer ?? []).map((id) => ({ id })) },
    ),
  );
};
const refresh = () => refreshHomeLabServers(manager.getDatabase(), { fetchFn });

beforeEach(() => {
  manager = createDatabaseManager({ dbPath: ':memory:' });
  new MigrationRunner(manager.getDatabase()).runPendingMigrations();
  servers = new HomeLabServerStore(manager.getDatabase());
  models = new HarnessModelStore(manager.getDatabase());
  seedDefaultSkills(manager.getDatabase());
  answers['llm-server'] = ['gemma-old'];
  answers['tesla-server'] = ['qwen-old'];
});
afterEach(() => manager.close());

describe('persistent per-server home lab discovery', () => {
  it.each(['llm-server', 'tesla-server'])(
    'replaces the advertisement of %s without rewriting other servers or pipelines',
    async (server) => {
      await refresh();
      answers[server] = ['completely-new-model'];
      await refresh();
      const old = server === 'llm-server' ? 'gemma-old' : 'qwen-old';
      expect(models.get('homelab', homeLabModelKey(server, old))?.stale).toBe(true);
      expect(
        models.get('homelab', homeLabModelKey(server, 'completely-new-model'))?.capabilities
          ?.localRoute,
      ).toEqual({
        serverId: server,
        apiModel: 'completely-new-model',
        endpointUrl: `http://${server}:8080/v1`,
      });
      const other = server === 'llm-server' ? 'tesla-server' : 'llm-server';
      expect(
        models.get(
          'homelab',
          homeLabModelKey(other, other === 'llm-server' ? 'gemma-old' : 'qwen-old'),
        )?.stale,
      ).toBe(false);
    },
  );
  it('retires a registered scoped ID after authoritative server discovery loses it', async () => {
    const key = homeLabModelKey('llm-server', 'manual-model');
    models.register('homelab', key);
    answers['llm-server'] = ['manual-model'];
    await refresh();
    models.recordVerification('homelab', key, true);
    answers['llm-server'] = [];
    await refresh();
    expect(models.get('homelab', key)).toMatchObject({
      source: 'registered',
      stale: true,
      verificationStatus: 'verified',
    });
    answers['llm-server'] = ['manual-model'];
    await refresh();
    expect(models.get('homelab', key)?.stale).toBe(false);
  });
  it('keeps duplicate API IDs separate with independent verification and retirement', async () => {
    answers['llm-server'] = ['shared'];
    answers['tesla-server'] = ['shared'];
    await refresh();
    const left = homeLabModelKey('llm-server', 'shared'),
      right = homeLabModelKey('tesla-server', 'shared');
    models.recordVerification('homelab', left, true);
    answers['tesla-server'] = [];
    await refresh();
    expect(models.get('homelab', left)).toMatchObject({
      stale: false,
      verificationStatus: 'verified',
    });
    expect(models.get('homelab', right)).toMatchObject({
      stale: true,
      verificationStatus: 'unverified',
    });
  });
  it.each(['offline', 'malformed'] as const)(
    'preserves last successful data on %s while healthy servers update',
    async (problem) => {
      await refresh();
      const previous = servers.get('llm-server')!;
      const before = models.get('homelab', homeLabModelKey('llm-server', 'gemma-old'));
      answers['llm-server'] = problem;
      answers['tesla-server'] = ['qwen-new'];
      await refresh();
      expect(servers.get('llm-server')!.discovery).toMatchObject({
        online: false,
        models: ['gemma-old'],
      });
      expect(servers.get('llm-server')!.lastSuccessfulAt).toBe(previous.lastSuccessfulAt);
      expect(models.get('homelab', homeLabModelKey('llm-server', 'gemma-old'))).toEqual(before);
      expect(models.get('homelab', homeLabModelKey('tesla-server', 'qwen-new'))?.stale).toBe(false);
    },
  );
  it('persists registration and invalidates URL verification without changing the stable ID', async () => {
    servers.save('my_node', 'My Node', 'http://my-node:8080', true);
    answers['my-node'] = ['/exact/model.gguf'];
    await refresh();
    const key = homeLabModelKey('my_node', '/exact/model.gguf');
    models.recordVerification('homelab', key, true);
    servers.save('my_node', 'Renamed', 'http://another-node:8080');
    expect(new HomeLabServerStore(manager.getDatabase()).get('my_node')).toEqual({
      id: 'my_node',
      name: 'Renamed',
      url: 'http://another-node:8080/v1',
      maxConcurrentPhases: 1,
    });
    expect(models.get('homelab', key)).toMatchObject({
      stale: true,
      verificationStatus: 'unverified',
    });
  });
  it('does not let an old endpoint observation overwrite an endpoint edit', async () => {
    await refresh();
    const old = servers.get('llm-server')!.discovery!;
    servers.save('llm-server', 'Edited', 'http://new-node:8080');
    servers.record(old);
    expect(servers.get('llm-server')!.discovery).toBeUndefined();
  });
  it('reports affected selections without changing saved routes or a task snapshot', async () => {
    await refresh();
    const stage = {
      harness: 'homelab',
      model: 'gemma-old',
      skill: 'refine-report',
      parameters: { server: 'llm-server', endpointUrl: 'http://llm-server:8080/v1' },
    };
    const store = new PipelineStore(manager.getDatabase());
    const pipeline = store.createPipeline({
      name: 'Local',
      refine: stage,
      implement: { ...stage, skill: 'implement-report' },
      review: { ...stage, skill: 'review-report' },
      rework: { ...stage, skill: 'address-report-review' },
    });
    const snapshot = JSON.parse(JSON.stringify(pipeline));
    answers['llm-server'] = ['gemma-new'];
    await refresh();
    expect(affectedHomeLabPipelines(manager.getDatabase())).toHaveLength(4);
    expect(store.getPipeline(pipeline.id)).toEqual(snapshot);
    expect(getModelCatalog(manager.getDatabase()).affectedPipelines?.[0]?.reason).toContain(
      'no longer advertised',
    );
  });
  it.each(['http://LLM-SERVER:8080/', 'http://llm-server:8080/v1/'])(
    'accepts equivalent endpoint %s without false change evidence or rewriting saved parameters',
    async (endpoint) => {
      await refresh();
      const stage = {
        harness: 'homelab',
        model: 'gemma-old',
        skill: 'refine-report',
        parameters: {
          server: 'llm-server',
          endpoint,
          endpointUrl: 'http://wrong-node:8080/v1',
        },
      };
      expect(catalogModelProblem(models, { refine: stage })).toBeNull();
      const store = new PipelineStore(manager.getDatabase());
      const pipeline = store.createPipeline({
        name: 'Equivalent route',
        refine: stage,
        implement: stage,
        review: stage,
        rework: stage,
      });
      expect(affectedHomeLabPipelines(manager.getDatabase())).toEqual([]);
      expect(store.getPipeline(pipeline.id)?.refine.parameters).toEqual(stage.parameters);
      servers.save('llm-server', 'Changed', 'http://new-node:8080');
      expect(affectedHomeLabPipelines(manager.getDatabase())).toHaveLength(4);
      expect(affectedHomeLabPipelines(manager.getDatabase())[0].reason).toContain(
        'endpoint changed',
      );
    },
  );
  it('refuses saving a failed current local route and allows it after a successful retry', async () => {
    await refresh();
    const key = homeLabModelKey('llm-server', 'gemma-old');
    const stage = {
      harness: 'homelab',
      model: 'gemma-old',
      parameters: { server: 'llm-server', endpointUrl: 'http://llm-server:8080/v1' },
    };
    models.recordVerification('homelab', key, false, 'Timed out');
    expect(catalogModelProblem(models, { refine: stage })).toContain('failed');
    models.recordVerification('homelab', key, true);
    expect(catalogModelProblem(models, { refine: stage })).toBeNull();
  });
  it('exposes registry registration, edit and refresh APIs and rejects identity mutation', async () => {
    const app = buildApp({ db: manager, modelDiscovery: { homelab: { fetchFn } } });
    await app.ready();
    try {
      const create = await app.inject({
        method: 'POST',
        url: '/api/homelab/servers',
        payload: { id: 'third', name: 'Third', url: 'http://third:8080' },
      });
      expect(create.statusCode).toBe(201);
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/homelab/servers/third',
            payload: { id: 'fourth', name: 'Changed', url: 'http://fourth:8080' },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/homelab/servers/third',
            payload: { name: 'Third renamed', url: 'http://third-new:8080' },
          })
        ).statusCode,
      ).toBe(200);
      const result = await app.inject({ method: 'POST', url: '/api/homelab/refresh' });
      expect(result.statusCode).toBe(200);
      expect(result.json().data.servers).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});

describe('local tool compatibility proof', () => {
  it('does not attest to a changed endpoint when an old verification finishes late', async () => {
    await refresh();
    const key = homeLabModelKey('llm-server', 'gemma-old');
    const result = await verifyCatalogModel(
      manager.getDatabase(),
      { harness: 'homelab', model: key },
      {
        adapterFactory: (stage) => ({
          kind: 'opencode',
          name: 'Old endpoint fixture',
          async execute(_prompt, cwd, options) {
            expect(stage.parameters).toMatchObject({ endpointUrl: 'http://llm-server:8080/v1' });
            servers.save('llm-server', 'Changed', 'http://new-node:8080');
            servers.record({
              server: 'llm-server',
              url: 'http://new-node:8080/v1',
              online: true,
              latencyMs: 1,
              models: ['gemma-old'],
              defaultModel: '',
              checkedAt: new Date().toISOString(),
            });
            await fs.writeFile(path.join(cwd, LOCAL_VERIFY_FILE), LOCAL_VERIFY_CONTENT);
            for (const name of ['write', 'read']) {
              options?.onEvent?.({ kind: 'tool_call', id: name, name, input: {}, raw: {} });
              options?.onEvent?.({
                kind: 'tool_result',
                id: name,
                output: LOCAL_VERIFY_CONTENT,
                isError: false,
                raw: {},
              });
            }
            return { exitCode: 0, stdout: 'OK', stderr: '', durationMs: 1 };
          },
        }),
      },
    );
    expect(result.verificationStatus).toBe('unverified');
    expect(result.capabilities?.localRoute?.endpointUrl).toBe('http://new-node:8080/v1');
  });
  it.each(['text-only', 'working', 'read-error'])(
    'requires both observable file work and native tool events (tools=%s)',
    async (tools) => {
      const stage = {
        harness: 'homelab',
        model: 'local',
        parameters: { endpointUrl: 'http://local:8080/v1' },
      };
      const result = await runVerificationCall(stage, {
        adapterFactory: () => ({
          kind: 'opencode',
          name: 'Fixture',
          async execute(_prompt, cwd, options) {
            if (tools !== 'text-only') {
              await fs.writeFile(path.join(cwd, LOCAL_VERIFY_FILE), LOCAL_VERIFY_CONTENT);
              options?.onEvent?.({ kind: 'tool_call', id: 'w', name: 'write', input: {}, raw: {} });
              options?.onEvent?.({
                kind: 'tool_result',
                id: 'w',
                output: 'written',
                isError: false,
                raw: {},
              });
              options?.onEvent?.({ kind: 'tool_call', id: 'r', name: 'read', input: {}, raw: {} });
              options?.onEvent?.({
                kind: 'tool_result',
                id: 'r',
                output: LOCAL_VERIFY_CONTENT,
                isError: tools === 'read-error',
                raw: {},
              });
            }
            return { exitCode: 0, stdout: 'OK', stderr: '', durationMs: 1 };
          },
        }),
      });
      expect(result.passed).toBe(tools === 'working');
    },
  );
});
