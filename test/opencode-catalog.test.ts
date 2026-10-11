import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseManager,
  HarnessModelStore,
  MigrationRunner,
  SkillStore,
  type DatabaseManager,
} from '../src/db/index.js';
import { readOpenCodeModels } from '../src/supervisor/modelDiscovery.js';
import { verifyCatalogModel } from '../src/supervisor/modelVerification.js';
import { catalogModelProblem } from '../src/server/routes/pipelines.js';
import { buildApp } from '../src/server/index.js';
import { seedDefaultSkills } from '../src/db/seeds/skills.js';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import { HomeLabServerStore } from '../src/db/homeLabServers.js';
import { HomeLabAdapter } from '../src/supervisor/adapters/homelab.js';

const phases = ['refine', 'implement', 'review', 'rework'] as const;
const selectors = ['endpoint', 'endpointUrl', 'baseUrl', 'server'] as const;
const routeCases = phases.flatMap((phase) => selectors.map((selector) => ({ phase, selector })));

const MODEL = 'openrouter/qwen/qwen3.7-flash';
const metadata = (variants: string[] = ['high']) =>
  `${MODEL}\n${JSON.stringify({ id: 'qwen/qwen3.7-flash', providerID: 'openrouter', name: 'Qwen', capabilities: { toolcall: true }, variants: Object.fromEntries(variants.map((v) => [v, {}])), options: { apiKey: 'private-key' }, headers: { Authorization: 'private-header' } })}\n`;

describe('OpenCode discovery and verified setting identity', () => {
  let manager: DatabaseManager;
  let store: HarnessModelStore;
  beforeEach(() => {
    manager = createDatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(manager.getDatabase()).runPendingMigrations();
    store = new HarnessModelStore(manager.getDatabase());
  });
  afterEach(() => manager.close());
  it('refreshes native provider metadata without persisting provider secrets', async () => {
    const run = vi.fn(async () => metadata());
    const report = await readOpenCodeModels(run);
    expect(run).toHaveBeenCalledWith('opencode', ['models', '--refresh', '--verbose']);
    expect(report.complete).toBe(true);
    store.recordDiscovery(report.harness, report.models, report.complete);
    expect(store.get('opencode', MODEL)).toMatchObject({
      capabilities: { provider: 'openrouter', toolCall: true },
      efforts: ['high'],
      verificationStatus: 'unverified',
    });
    expect(JSON.stringify(store.list())).not.toContain('private-');
  });
  it.each(['discovered', 'registered'])(
    'does not retire a %s model after an incomplete or failed listing',
    async (source) => {
      if (source === 'registered') store.register('opencode', MODEL);
      const good = await readOpenCodeModels(async () => metadata());
      store.recordDiscovery(good.harness, good.models, good.complete);
      const bad = await readOpenCodeModels(async () => {
        throw new Error('offline');
      });
      expect(bad.complete).toBe(false);
      store.recordDiscovery(bad.harness, bad.models, bad.complete);
      expect(store.get('opencode', MODEL)?.stale).toBe(false);
    },
  );
  it('invalidates previous verification when model capabilities/variants change, including an empty variant list', async () => {
    const first = await readOpenCodeModels(async () => metadata());
    store.recordDiscovery('opencode', first.models, true);
    store.recordVerification('opencode', MODEL, true, undefined, 'high');
    store.recordDiscovery('opencode', first.models, true);
    expect(store.get('opencode', MODEL)).toMatchObject({
      verificationStatus: 'verified',
      verifiedEffort: 'high',
    });
    const changed = await readOpenCodeModels(async () => metadata([]));
    store.recordDiscovery('opencode', changed.models, true);
    expect(store.get('opencode', MODEL)).toMatchObject({
      verificationStatus: 'unverified',
      efforts: [],
    });
  });
  it('records only the setting the test actually ran', async () => {
    const report = await readOpenCodeModels(async () => metadata());
    store.recordDiscovery('opencode', report.models, true);
    const entry = await verifyCatalogModel(
      manager.getDatabase(),
      { harness: 'opencode', model: MODEL, effort: 'high' },
      {
        adapterFactory: () => ({
          kind: 'opencode',
          name: 'fixture',
          execute: async () => ({ exitCode: 0, stdout: 'OK', stderr: '', durationMs: 1 }),
        }),
      },
    );
    expect(entry).toMatchObject({ verificationStatus: 'verified', verifiedEffort: 'high' });
  });
  it('checks an effort-only pipeline edit against the effective saved provider/model', async () => {
    const report = await readOpenCodeModels(async () => metadata());
    store.recordDiscovery('opencode', report.models, true);
    const existing = {
      refine: { harness: 'opencode', model: MODEL, effort: 'high' },
    } as Parameters<typeof catalogModelProblem>[2];
    expect(catalogModelProblem(store, { refine: { effort: 'ultra' } }, existing)).toContain(
      'does not support variant',
    );
    expect(catalogModelProblem(store, { refine: { effort: null } }, existing)).toBeNull();
  });
  it.each(['endpoint', 'endpointUrl', 'baseUrl', 'server'])(
    'preserves explicit local %s stages when clearing a saved effort',
    (key) => {
      store.register('opencode', 'qwen-local');
      const parameters = { [key]: key === 'server' ? 'tesla-server' : 'http://localhost:8080/v1' };
      const existing = {
        refine: { harness: 'opencode', model: 'qwen-local', effort: 'high', parameters },
      } as Parameters<typeof catalogModelProblem>[2];
      expect(catalogModelProblem(store, { refine: { effort: null } }, existing)).toBeNull();
      const fresh = catalogModelProblem(store, {
        refine: { harness: 'opencode', model: 'qwen-local', parameters },
      });
      if (key === 'server') expect(fresh).toContain('selected server/model route is unavailable');
      else expect(fresh).toBeNull();
    },
  );
  it.each(['discovered', 'registered'])(
    'rejects a retired %s hosted model while preserving saved selections and test history',
    async (source) => {
      if (source === 'registered') store.register('opencode', MODEL);
      const report = await readOpenCodeModels(async () => metadata());
      store.recordDiscovery('opencode', report.models, true);
      store.recordVerification('opencode', MODEL, true, undefined, 'high');
      store.recordDiscovery('opencode', [], true);
      expect(store.get('opencode', MODEL)).toMatchObject({
        source,
        stale: true,
        verificationStatus: 'verified',
        verifiedEffort: 'high',
      });
      expect(
        catalogModelProblem(store, { refine: { harness: 'opencode', model: MODEL } }),
      ).toContain('no longer available');
      const existing = {
        refine: { harness: 'opencode', model: MODEL, effort: 'high' },
      } as Parameters<typeof catalogModelProblem>[2];
      expect(catalogModelProblem(store, { refine: { effort: null } }, existing)).toBeNull();
      store.recordDiscovery('opencode', report.models, true);
      expect(store.get('opencode', MODEL)).toMatchObject({
        source,
        stale: false,
        verificationStatus: 'verified',
        verifiedEffort: 'high',
      });
    },
  );
  it('retains a registered bare local OpenCode model when hosted discovery succeeds', () => {
    store.register('opencode', 'qwen-local');
    store.recordVerification('opencode', 'qwen-local', true);
    store.recordDiscovery('opencode', [], true);
    expect(store.get('opencode', 'qwen-local')).toMatchObject({
      source: 'registered',
      stale: false,
      verificationStatus: 'verified',
    });
  });
  it.each(routeCases)(
    'accepts and clears top-level $phase/$selector routing with store precedence',
    async ({ phase, selector }) => {
      seedDefaultSkills(new SkillStore(manager.getDatabase()));
      store.register('opencode', 'qwen-local');
      store.register('opencode', MODEL);
      new HomeLabServerStore(manager.getDatabase()).record({
        server: 'tesla-server',
        url: 'http://tesla-server:8080/v1',
        online: true,
        latencyMs: 1,
        models: ['qwen-local'],
        defaultModel: '',
        checkedAt: new Date().toISOString(),
      });
      const app = buildApp({ db: manager, logger: false });
      const parameters = {
        [selector]: selector === 'server' ? 'tesla-server' : 'http://localhost:8080/v1',
        timeoutMs: 12345,
        ...(selector === 'server' ? { endpointUrl: 'http://tesla-server:8080/v1' } : {}),
      };
      const stages = Object.fromEntries(
        phases.map((key) => [
          key,
          {
            harness: 'opencode',
            model: MODEL,
            skill: key === 'rework' ? 'address-report-review' : `${key}-report`,
          },
        ]),
      );
      try {
        const create = await app.inject({
          method: 'POST',
          url: '/api/pipelines',
          payload: {
            name: 'Local override',
            ...stages,
            [phase]: { ...stages[phase], model: 'qwen-local' },
            stageOverrides: { [phase]: parameters },
          },
        });
        expect(create.statusCode, create.body).toBe(201);
        const saved = create.json().data;
        expect(saved[phase].parameters).toEqual(parameters);
        const adapter = resolveHarnessAdapter(saved[phase]);
        expect(adapter).toBeInstanceOf(HomeLabAdapter);
        (adapter as HomeLabAdapter).dispose();
        // Removing a route without choosing a native provider/model must stop at validation.
        const invalid = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${saved.id}`,
          payload: { stageOverrides: { [phase]: { timeoutMs: 1000 } } },
        });
        expect(invalid.statusCode).toBe(400);
        expect(invalid.json().error.message).toContain('explicit provider/model');
        const hosted = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${saved.id}`,
          payload: { [phase]: { model: MODEL }, stageOverrides: { [phase]: { timeoutMs: 1000 } } },
        });
        expect(hosted.statusCode, hosted.body).toBe(200);
        expect(hosted.json().data[phase].parameters).toEqual({ timeoutMs: 1000 });
        const local = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${saved.id}`,
          payload: { [phase]: { model: 'qwen-local' }, stageOverrides: { [phase]: parameters } },
        });
        expect(local.statusCode, local.body).toBe(200);
        // Inline parameters replace that phase's override object, including explicit empty objects.
        const precedence = await app.inject({
          method: 'PUT',
          url: `/api/pipelines/${saved.id}`,
          payload: {
            [phase]: { model: MODEL, parameters: {} },
            stageOverrides: { [phase]: parameters },
          },
        });
        expect(precedence.statusCode, precedence.body).toBe(200);
        expect(precedence.json().data[phase].parameters).toEqual({});
      } finally {
        await app.close();
      }
    },
  );
  it('rejects invalid provider IDs and incompatible verification settings without changing a good entry', async () => {
    const report = await readOpenCodeModels(async () => metadata());
    store.recordDiscovery('opencode', report.models, true);
    store.recordVerification('opencode', MODEL, true, undefined, 'high');
    const app = buildApp({ db: manager, logger: false });
    try {
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/harnesses/models',
        payload: { harness: 'opencode', model: 'qwen' },
      });
      expect(invalid.statusCode).toBe(400);
      const unsupported = await app.inject({
        method: 'POST',
        url: '/api/harnesses/models/verify',
        payload: { harness: 'opencode', model: MODEL, effort: 'ultra' },
      });
      expect(unsupported.statusCode).toBe(400);
      expect(store.get('opencode', MODEL)?.verificationStatus).toBe('verified');
    } finally {
      await app.close();
    }
  });
});
