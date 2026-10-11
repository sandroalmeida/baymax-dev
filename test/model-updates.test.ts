import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import { DEFAULT_MIGRATIONS, HarnessModelStore, MigrationRunner } from '../src/db/index.js';
import { ModelDiscoverySourceStore } from '../src/db/modelDiscoverySources.js';
import { migration024 } from '../src/db/migrations/024_model_discovery_sources.js';
import { PipelineStore } from '../src/db/pipelines.js';
import { QueueStore } from '../src/db/queue.js';
import { verifyCatalogModel } from '../src/supervisor/modelVerification.js';
import { ClaudeConnectionRegistry } from '../src/supervisor/claudeConnections.js';
import {
  modelUpdateSuggestions,
  sourceTimestampFresh,
  type UpdateCatalog,
  type UpdateStage,
} from '../src/types/modelUpdates.js';
import {
  getModelCatalog,
  refreshModelCatalog,
  type ModelDiscoveryOptions,
} from '../src/supervisor/modelDiscovery.js';

const fresh = () => new Date().toISOString();
function catalog(
  harness: string,
  route: string,
  models: UpdateCatalog['harnesses'][number]['models'],
): UpdateCatalog {
  return {
    harnesses: [{ harness, models }],
    sources: [
      {
        id: route,
        harness,
        name: route,
        checkedAt: fresh(),
        lastSuccessfulAt: fresh(),
        ...(harness === 'codex' ? { upstreamFetchedAt: fresh() } : {}),
        complete: true,
        fresh: true,
        modelIds: models.map((entry) => entry.model),
        newModelIds: [],
      },
    ],
  };
}
const native = (model: string, efforts = ['low', 'high']) => ({
  model,
  efforts,
  capabilities: { provider: 'anthropic' },
});
describe('conservative model updates', () => {
  it.each(['missing', 'invalid', 'future', 'expired'])(
    'rejects independently %s Codex upstream timestamps in a cached catalog',
    (state) => {
      const at = Date.now();
      const listing = catalog('codex', 'codex:native', [
        { model: 'old', capabilities: { provider: 'openai', upgradeTarget: 'new' } },
        { model: 'new', efforts: ['high'], verificationStatus: 'verified', verifiedEffort: 'high' },
      ]);
      const source = listing.sources![0]!;
      source.upstreamFetchedAt = new Date(at - 14 * 60 * 1000).toISOString();
      const stage = { harness: 'codex', model: 'old', effort: 'high' };
      expect(modelUpdateSuggestions(stage, listing)).toHaveLength(1);
      if (state === 'missing') delete source.upstreamFetchedAt;
      else if (state === 'invalid') source.upstreamFetchedAt = 'not a timestamp';
      else if (state === 'future') source.upstreamFetchedAt = new Date(at + 1000).toISOString();
      else vi.spyOn(Date, 'now').mockReturnValue(at + 2 * 60 * 1000);
      expect(sourceTimestampFresh(source.lastSuccessfulAt)).toBe(true);
      expect(modelUpdateSuggestions(stage, listing)).toEqual([]);
      vi.restoreAllMocks();
    },
  );
  it('excludes provider candidates explicitly lacking tools while keeping a compatible sibling', () => {
    const rows = ['old', 'text-only', 'tools'].map((release) => ({
      model: `p/${release}`,
      capabilities: {
        provider: 'p',
        family: 'family',
        releaseDate: release === 'old' ? '2026-01-01' : '2026-10-01',
        toolCall: release !== 'text-only',
      },
    }));
    const listing = catalog('opencode', 'opencode:p', rows);
    expect(
      modelUpdateSuggestions({ harness: 'opencode', model: 'p/old' }, listing).map(
        (entry) => entry.proposedModel,
      ),
    ).toEqual(['p/tools']);
  });
  it.each(['opus', 'sonnet', 'haiku'])(
    'suggests discovered %s 5.5 but not an already current alias',
    (family) => {
      const rows = [
        native(`claude-${family}-5`),
        native(`claude-${family}-5-5`),
        {
          ...native(family),
          capabilities: { provider: 'anthropic', resolvedModel: `claude-${family}-5-5` },
        },
      ];
      const listing = catalog('claude', 'claude:subscription', rows);
      expect(
        modelUpdateSuggestions(
          { harness: 'claude-code', model: rows[0]!.model, effort: 'high' },
          listing,
        ),
      ).toMatchObject([{ proposedModel: `claude-${family}-5-5`, effort: 'high', verified: false }]);
      expect(modelUpdateSuggestions({ harness: 'claude', model: family }, listing)).toEqual([]);
    },
  );
  it('keeps API duplicates in their selected connection and discloses effort changes', () => {
    const rows = ['a', 'b'].flatMap((connectionId) =>
      ['claude-haiku-5', 'claude-haiku-5-5'].map((apiModel) => ({
        ...native(`claude:${connectionId}:${apiModel}`, ['low']),
        capabilities: {
          provider: 'anthropic',
          lifecycle: 'active',
          deprecatedAt: '2027-01-01',
          claudeRoute: { connectionId, apiModel, revision: connectionId },
        },
      })),
    );
    const listing = catalog('claude', 'claude:a', rows);
    expect(
      modelUpdateSuggestions(
        {
          harness: 'claude',
          model: 'claude-haiku-5',
          effort: 'max',
          parameters: { connection: 'a' },
        },
        listing,
      ),
    ).toMatchObject([
      { catalogModel: 'claude:a:claude-haiku-5-5', effort: 'low', route: 'claude:a' },
    ]);
    expect(modelUpdateSuggestions({ harness: 'claude', model: 'claude-haiku-5' }, listing)).toEqual(
      [],
    );
  });
  it('uses explicit Codex upgrade targets, hides candidates, and does not guess unknown families', () => {
    const rows = [
      { model: 'old', capabilities: { provider: 'openai', hidden: true, upgradeTarget: 'new' } },
      { model: 'new', efforts: ['high'] },
      { model: 'newer' },
    ];
    const listing = catalog('codex', 'codex:native', rows);
    expect(
      modelUpdateSuggestions({ harness: 'codex', model: 'old', effort: 'max' }, listing),
    ).toMatchObject([{ proposedModel: 'new', effort: 'high' }]);
    expect(modelUpdateSuggestions({ harness: 'codex', model: 'new' }, listing)).toEqual([]);
    rows[1] = {
      model: 'new',
      capabilities: { provider: 'openai', hidden: true, upgradeTarget: 'newer' },
    };
    expect(modelUpdateSuggestions({ harness: 'codex', model: 'old' }, listing)).toEqual([]);
  });
  it('uses Gemini exact family versions and source-owned provider release dates', () => {
    expect(
      modelUpdateSuggestions(
        { harness: 'agy', model: 'gemini-3.1-pro' },
        catalog('agy', 'agy:native', [
          native('gemini-3.1-pro'),
          native('gemini-3.2-pro'),
          native('gemini-3.3-flash'),
        ]),
      ),
    ).toMatchObject([{ proposedModel: 'gemini-3.2-pro' }]);
    const rows = ['a', 'b'].flatMap((provider) =>
      ['old', 'new'].map((release) => ({
        model: `${provider}/${release}`,
        capabilities: {
          provider,
          family: 'test',
          releaseDate: release === 'old' ? '2026-01-01' : '2026-10-01',
        },
      })),
    );
    expect(
      modelUpdateSuggestions(
        { harness: 'opencode', model: 'a/old' },
        catalog('opencode', 'opencode:a', rows),
      ),
    ).toMatchObject([{ proposedModel: 'a/new' }]);
  });
  it.each(['llm-server', 'tesla-server'])(
    'flags local replacements only on %s and matching endpoints',
    (server) => {
      const rows = ['llm-server', 'tesla-server'].map((serverId) => ({
        model: `local:${serverId}:same`,
        capabilities: {
          provider: serverId,
          localRoute: { serverId, endpointUrl: `http://${serverId}:8080/v1`, apiModel: 'same' },
        },
      }));
      const listing = catalog('homelab', `homelab:${server}`, rows);
      const stage: UpdateStage = {
        harness: 'opencode',
        model: 'disappeared',
        parameters: { server, baseUrl: `http://${server}:8080` },
      };
      expect(modelUpdateSuggestions(stage, listing)).toMatchObject([
        { proposedModel: 'same', kind: 'replacement', catalogModel: `local:${server}:same` },
      ]);
      expect(
        modelUpdateSuggestions(
          { ...stage, parameters: { server, endpoint: 'http://elsewhere:8080' } },
          listing,
        ),
      ).toEqual([]);
    },
  );
  it.each(['stale', 'failed', 'hidden', 'deprecated', 'retired'])(
    'excludes %s candidates and failed/stale sources',
    (state) => {
      const candidate = {
        ...native('claude-opus-5-5'),
        ...(state === 'stale' ? { stale: true } : {}),
        ...(state === 'failed' ? { verificationStatus: 'failed' } : {}),
        capabilities: {
          provider: 'anthropic',
          ...(state === 'hidden' ? { hidden: true } : {}),
          ...(['retired', 'deprecated'].includes(state) ? { lifecycle: state } : {}),
        },
      };
      const listing = catalog('claude', 'claude:subscription', [
        native('claude-opus-5'),
        candidate,
      ]);
      expect(
        modelUpdateSuggestions({ harness: 'claude', model: 'claude-opus-5' }, listing),
      ).toEqual([]);
      listing.harnesses[0]!.models[1] = native('claude-opus-5-5');
      listing.sources![0]!.complete = false;
      expect(
        modelUpdateSuggestions({ harness: 'claude', model: 'claude-opus-5' }, listing),
      ).toEqual([]);
      listing.sources![0]!.complete = true;
      listing.sources![0]!.lastSuccessfulAt = '2020-01-01';
      expect(
        modelUpdateSuggestions({ harness: 'claude', model: 'claude-opus-5' }, listing),
      ).toEqual([]);
    },
  );
  it('blocks unsupported inherited native effort and verifies only matching effort', () => {
    const candidate = {
      ...native('claude-haiku-5-5', []),
      verificationStatus: 'verified',
      verifiedEffort: null as string | null,
    };
    const listing = catalog('claude', 'claude:subscription', [candidate]);
    expect(
      modelUpdateSuggestions(
        { harness: 'claude', model: 'claude-haiku-5', effort: 'high' },
        listing,
      ),
    ).toMatchObject([{ clearEffort: true, blocked: expect.any(String) }]);
    candidate.efforts = ['low'];
    candidate.verifiedEffort = 'high';
    expect(
      modelUpdateSuggestions(
        { harness: 'claude', model: 'claude-haiku-5', effort: 'high' },
        listing,
      )[0]?.verified,
    ).toBe(false);
  });
  it('rejects future, invalid and expired timestamps', () => {
    expect(sourceTimestampFresh('bad')).toBe(false);
    expect(sourceTimestampFresh(new Date(Date.now() + 1000).toISOString())).toBe(false);
    expect(sourceTimestampFresh(new Date(Date.now() - 900000).toISOString())).toBe(false);
  });
});

describe('common source refresh ledger', () => {
  let manager: DatabaseManager;
  let directory: string;
  let version: number;
  let failed: boolean;
  let options: ModelDiscoveryOptions;
  beforeEach(() => {
    manager = createDatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(manager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-updates-'));
    const keyFile = path.join(directory, 'key');
    fs.writeFileSync(keyFile, 'fixture-private', { mode: 0o600 });
    const configPath = path.join(directory, 'connections.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        connections: ['a', 'b'].map((id) => ({
          id,
          name: id,
          billingMode: 'api',
          credentialFile: keyFile,
          maxBudgetUsd: 0.5,
          workspaceId: `wrkspc_${id}`,
        })),
      }),
    );
    version = 1;
    failed = false;
    options = {
      automaticRefresh: true,
      helpRunner: async () => '--effort <level> (low, high)',
      claudeModelRunner: async () => {
        if (failed) throw Error('offline');
        return { models: [native(version === 1 ? 'claude-opus-5' : 'claude-opus-5-5')] };
      },
      codexModelRunner: async () => ({
        models: [{ model: `codex-${version}`, efforts: ['high'] }],
        upstreamFetchedAt: failed ? '2020-01-01' : fresh(),
      }),
      agyRunner: async (_binary, args) =>
        args[0] === 'models' ? `gemini-3.${version}-pro\tGemini Pro` : '--effort (low|high)',
      opencodeRunner: async () =>
        `provider/model-${version}\n${JSON.stringify({ id: `model-${version}`, providerID: 'provider', name: 'Model', family: 'same', release_date: `2026-0${version}-01`, capabilities: { toolcall: true } })}`,
      homelab: {
        servers: {
          'llm-server': { name: 'llm-server', url: 'http://llm-server:8080/v1', defaultModel: '' },
          'tesla-server': {
            name: 'tesla-server',
            url: 'http://tesla-server:8080/v1',
            defaultModel: '',
          },
        },
        fetchFn: (async () =>
          new Response(JSON.stringify({ data: [{ id: `local-${version}` }] }))) as typeof fetch,
      },
      claude: {
        configPath,
        homeDir: directory,
        dataDir: directory,
        fetchFn: (async (_url, init) => {
          const workspace = String(
            (init?.headers as Record<string, string> | undefined)?.['anthropic-workspace-id'] ?? '',
          );
          if (failed && workspace === 'fail') return new Response('{}', { status: 500 });
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: version === 1 ? 'claude-haiku-5' : 'claude-haiku-5-5',
                  display_name: 'Haiku',
                  capabilities: { effort: { supported: true, low: { supported: true } } },
                },
              ],
              has_more: false,
            }),
          );
        }) as typeof fetch,
      },
    };
  });
  afterEach(() => {
    manager.close();
    fs.rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  it('discovers independent new releases across all sources without changing pipelines/snapshots', async () => {
    const db = manager.getDatabase();
    const pipelines = new PipelineStore(db);
    const stage = { harness: 'claude', model: 'claude-opus-5', effort: 'high' };
    const pipeline = pipelines.createPipeline({
      name: 'Saved choices',
      refine: stage,
      implement: stage,
      review: stage,
      rework: stage,
    });
    const queue = new QueueStore(db);
    db.prepare('INSERT INTO projects (id,name,path) VALUES (?,?,?)').run(
      'p',
      'Fixture',
      '/tmp/fixture',
    );
    const [item] = queue.stage('p', [
      {
        href: 'docs/tasks/fixture.html',
        id: 'fixture',
        title: 'Fixture',
        type: 'task',
        milestoneId: 'm',
        milestoneTitle: 'M',
        pipelineId: pipeline.id,
      },
    ]);
    queue.snapshotPipeline(item!.queueId, pipeline);
    const before = JSON.stringify({ pipelines: pipelines.listPipelines(), queue: queue.list('p') });
    await refreshModelCatalog(db, options);
    version = 2;
    const next = await refreshModelCatalog(db, options);
    expect(
      next.sources?.filter((source) => source.complete && source.fresh).map((source) => source.id),
    ).toEqual(
      expect.arrayContaining([
        'claude:subscription',
        'claude:a',
        'claude:b',
        'codex:native',
        'agy:native',
        'opencode:provider',
        'homelab:llm-server',
        'homelab:tesla-server',
      ]),
    );
    expect(next.sources?.every((source) => source.newModelIds.length === 1)).toBe(true);
    const claude = next.harnesses.find((entry) => entry.harness === 'claude')!.models;
    expect(claude.filter((entry) => entry.model.includes('claude-haiku-5-5'))).toHaveLength(2);
    expect(
      claude
        .filter((entry) => entry.model.includes('claude-haiku-5-5'))
        .every((entry) => !entry.stale),
    ).toBe(true);
    expect(JSON.stringify({ pipelines: pipelines.listPipelines(), queue: queue.list('p') })).toBe(
      before,
    );
  });
  it('retains prior catalog and success time after failed native listing or stale upstream data', async () => {
    const db = manager.getDatabase();
    const first = await refreshModelCatalog(db, options);
    failed = true;
    version = 2;
    const next = await refreshModelCatalog(db, options);
    for (const id of ['claude:subscription', 'codex:native']) {
      const source = next.sources!.find((entry) => entry.id === id)!;
      expect(source).toMatchObject({
        complete: false,
        fresh: false,
        lastSuccessfulAt: first.sources!.find((entry) => entry.id === id)!.lastSuccessfulAt,
        newModelIds: [],
      });
      expect(
        next.harnesses
          .find((entry) => entry.harness === source.harness)!
          .models.find((entry) => entry.model === source.modelIds[0])?.stale,
      ).toBe(false);
    }
  });
  it.each([false, { supported: false }])(
    'excludes discovered API tool_call %j even after a text-only verification passes',
    async (tool_call) => {
      const db = manager.getDatabase();
      options.claude!.fetchFn = (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'claude-sonnet-5', capabilities: { tool_call: true } },
              { id: 'claude-sonnet-5-5', capabilities: { tool_call } },
              { id: 'claude-sonnet-5-6', capabilities: { tool_call: { supported: true } } },
              { id: 'claude-sonnet-5-7' },
            ],
            has_more: false,
          }),
        )) as typeof fetch;
      const first = await refreshModelCatalog(db, options);
      const badKey = 'claude:a:claude-sonnet-5-5';
      expect(
        new HarnessModelStore(db).get('claude', badKey)?.capabilities?.nativeCapabilities
          ?.tool_call,
      ).toEqual(tool_call);
      const stage = {
        harness: 'claude',
        model: 'claude-sonnet-5',
        parameters: { connection: 'a' },
      };
      const expected = ['claude-sonnet-5-6', 'claude-sonnet-5-7'];
      expect(modelUpdateSuggestions(stage, first).map((entry) => entry.proposedModel)).toEqual(
        expected,
      );
      const execute = vi.fn(async () => ({ exitCode: 0, stdout: 'OK', stderr: '', durationMs: 1 }));
      const verified = await verifyCatalogModel(
        db,
        { harness: 'claude', model: badKey },
        {
          claude: options.claude,
          adapterFactory: () => ({ kind: 'claude', name: 'Offline fixture', execute }),
        },
      );
      expect(verified.verificationStatus).toBe('verified');
      expect(execute).toHaveBeenCalledOnce();
      const retained = getModelCatalog(db, options.claude);
      for (const phase of ['refine', 'implement', 'review', 'rework']) {
        const suggestions = modelUpdateSuggestions(stage, retained);
        expect(
          suggestions.map((entry) => entry.proposedModel),
          phase,
        ).toEqual(expected);
        expect(
          suggestions.every((entry) => !entry.verified),
          phase,
        ).toBe(true);
      }
    },
  );
  it('coalesces manual/startup requests and gates automatic attempts including failures', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = vi.fn(async () => {
      await gate;
      throw Error('failed');
    });
    options.claudeModelRunner = runner;
    const db = manager.getDatabase();
    const a = refreshModelCatalog(db, options, true);
    const b = refreshModelCatalog(db, options);
    expect(a).toBe(b);
    release();
    await a;
    await refreshModelCatalog(db, options, true);
    expect(runner).toHaveBeenCalledTimes(1);
    await refreshModelCatalog(db, options);
    expect(runner).toHaveBeenCalledTimes(2);
    db.prepare("UPDATE app_config SET value=? WHERE key='model_catalog.last_attempt'").run(
      '2020-01-01',
    );
    await refreshModelCatalog(db, options, true);
    expect(runner).toHaveBeenCalledTimes(3);
  });
  it('retains a partial API connection and offline local server while sibling sources update', async () => {
    const db = manager.getDatabase();
    await refreshModelCatalog(db, options);
    version = 2;
    const apiFetch = options.claude!.fetchFn!;
    options.claude!.fetchFn = (async (url, init) => {
      const headers = init?.headers as Record<string, string>;
      if (headers['anthropic-workspace-id'] === 'wrkspc_b') {
        if (String(url).includes('after_id=')) return new Response('{}', { status: 500 });
        return new Response(
          JSON.stringify({
            data: [{ id: 'partial-model' }],
            has_more: true,
            last_id: 'partial-model',
          }),
        );
      }
      return apiFetch(url, init);
    }) as typeof fetch;
    const localFetch = options.homelab!.fetchFn!;
    options.homelab!.fetchFn = (async (url, init) => {
      if (String(url).includes('tesla-server')) throw Error('offline');
      return localFetch(url, init);
    }) as typeof fetch;
    const next = await refreshModelCatalog(db, options);
    expect(next.sources!.find((entry) => entry.id === 'claude:b')).toMatchObject({
      complete: false,
      fresh: false,
      modelIds: ['claude:b:claude-haiku-5'],
    });
    expect(next.sources!.find((entry) => entry.id === 'claude:a')).toMatchObject({
      complete: true,
      modelIds: ['claude:a:claude-haiku-5-5'],
    });
    expect(next.sources!.find((entry) => entry.id === 'homelab:tesla-server')).toMatchObject({
      complete: false,
      fresh: false,
      modelIds: ['local:tesla-server:local-1'],
    });
    expect(next.sources!.find((entry) => entry.id === 'homelab:llm-server')).toMatchObject({
      complete: true,
      modelIds: ['local:llm-server:local-2'],
    });
    expect(new HarnessModelStore(db).get('claude', 'claude:b:partial-model')).toBeNull();
  });
  it('invalidates verified metadata changes and rolls back only the discovery ledger', async () => {
    const db = manager.getDatabase();
    const store = new HarnessModelStore(db);
    store.recordDiscovery('claude', [native('claude-opus-5-5')], true, undefined, true);
    store.recordVerification('claude', 'claude-opus-5-5', true, undefined, 'high');
    store.recordDiscovery('claude', [native('claude-opus-5-5', ['low'])], true, undefined, true);
    expect(store.get('claude', 'claude-opus-5-5')?.verificationStatus).toBe('unverified');
    new ModelDiscoverySourceStore(db).attempt();
    expect(getModelCatalog(db).lastAttemptAt).toBeTruthy();
    migration024.down(db);
    expect(store.get('claude', 'claude-opus-5-5')).toBeTruthy();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='pipelines'").get()).toBeTruthy();
    migration024.up(db);
    expect(new ModelDiscoverySourceStore(db).attemptedAt()).toBeUndefined();
  });
  it('does not attest to capabilities/efforts that changed while verification ran', async () => {
    const db = manager.getDatabase();
    const store = new HarnessModelStore(db);
    store.recordDiscovery('codex', [native('candidate')], true);
    const result = await verifyCatalogModel(
      db,
      { harness: 'codex', model: 'candidate', effort: 'high' },
      {
        adapterFactory: () => ({
          kind: 'codex',
          name: 'Fixture',
          execute: async () => {
            store.recordDiscovery('codex', [native('candidate', ['low'])], true);
            return { exitCode: 0, stdout: 'OK', stderr: '', durationMs: 1 };
          },
        }),
      },
    );
    expect(result.verificationStatus).toBe('unverified');
  });
  it('refuses subscription verification on a different native account', async () => {
    const db = manager.getDatabase();
    const store = new HarnessModelStore(db);
    const auth = {
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      subscriptionType: 'max',
      email: 'first@example.test',
      orgId: 'fixture',
    };
    const registry = new ClaudeConnectionRegistry({
      ...options.claude,
      authRunner: async () => auth,
    });
    const binding = (await registry.prepare()).binding;
    store.recordDiscovery(
      'claude',
      [
        {
          ...native('claude-opus-5-5'),
          capabilities: {
            provider: 'anthropic',
            subscriptionBinding: {
              revision: binding.revision,
              accountFingerprint: binding.accountFingerprint,
            },
          },
        },
      ],
      true,
      undefined,
      true,
    );
    const execute = vi.fn();
    await expect(
      verifyCatalogModel(
        db,
        { harness: 'claude', model: 'claude-opus-5-5' },
        {
          claude: {
            ...registry.options,
            authRunner: async () => ({ ...auth, email: 'second@example.test' }),
          },
          adapterFactory: () => ({ kind: 'claude', name: 'Fixture', execute }),
        },
      ),
    ).rejects.toThrow('account/configuration changed');
    expect(execute).not.toHaveBeenCalled();
  });
});
