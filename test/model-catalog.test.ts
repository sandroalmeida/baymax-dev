import { homeLabModelKey } from '../src/db/homeLabServers.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseManager,
  DEFAULT_MIGRATIONS,
  HarnessModelStore,
  MigrationRunner,
  type DatabaseManager,
} from '../src/db/index.js';
import { buildApp, createDaemonServer } from '../src/server/index.js';
import {
  parseEffortLevels,
  readCodexModels,
  refreshModelCatalog,
  type ModelDiscoveryOptions,
} from '../src/supervisor/modelDiscovery.js';

/** The `--effort` and `--model` lines as `claude --help` prints them. */
const CLAUDE_HELP = `Options:
  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --environment <environment_id>        Create a new cloud session that runs on
  --model <model>                       Model for the current session. Provide
                                        an alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet') or a
                                        model's full name.`;

function codexCache(models: Array<{ slug: string; visibility?: string; efforts?: string[] }>) {
  return JSON.stringify({
    fetched_at: new Date().toISOString(),
    client_version: '0.159.0',
    models: models.map((model) => ({
      slug: model.slug,
      display_name: model.slug.toUpperCase(),
      visibility: model.visibility ?? 'list',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: (model.efforts ?? ['low', 'high']).map((effort) => ({
        effort,
        description: effort,
      })),
    })),
  });
}

/** A fetch that answers `/v1/models` for each home-lab server from a mutable table. */
function homelabFetch(models: Record<string, string[] | 'offline'>) {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const server = Object.keys(models).find((key) => url.includes(`//${key}:`))!;
    const answer = models[server];
    if (answer === 'offline') throw new Error('connect ECONNREFUSED');
    return new Response(JSON.stringify({ data: answer!.map((id) => ({ id })) }), { status: 200 });
  }) as typeof fetch;
}

const SERVERS = {
  'llm-server': { name: 'llm-server', url: 'http://llm-server:8080/v1', defaultModel: 'gemma' },
};

describe('harness model catalog (M7.2·1)', () => {
  let directory: string;
  let dbManager: DatabaseManager;
  let cachePath: string;
  let homelab: Record<string, string[] | 'offline'>;

  const options = (): ModelDiscoveryOptions => ({
    automaticRefresh: true,
    codexCachePath: cachePath,
    helpRunner: async () => CLAUDE_HELP,
    claudeModelRunner: async () => ({ models: [] }),
    agyRunner: async (_binary, args) =>
      args[0] === 'models'
        ? 'gemini-flash\tGemini Flash'
        : '--effort low|medium|high|xhigh|max (low|medium|high|xhigh|max)',
    homelab: { servers: SERVERS, fetchFn: homelabFetch(homelab), timeoutMs: 200 },
  });
  const models = (harness: string) => new HarnessModelStore(dbManager.getDatabase()).list(harness);

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-models-'));
    cachePath = path.join(directory, 'models_cache.json');
    homelab = { 'llm-server': ['gemma-4-26b', 'qwen-3.8-27b'] };
    dbManager = createDatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
  });

  afterEach(async () => {
    dbManager.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  describe('sources', () => {
    it('parses the effort levels claude --help documents', () => {
      expect(parseEffortLevels(CLAUDE_HELP)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(parseEffortLevels('--model <model>  Model for the session')).toBeNull();
    });

    it('reads listed codex models with their reasoning levels and skips hidden ones', async () => {
      await fs.writeFile(
        cachePath,
        codexCache([
          { slug: 'gpt-6.1-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
          { slug: 'gpt-reserve', visibility: 'hide' },
        ]),
      );
      const report = await readCodexModels(cachePath);
      expect(report).toEqual({
        harness: 'codex',
        complete: true,
        models: [
          {
            model: 'gpt-6.1-sol',
            displayName: 'GPT-6.1-SOL',
            efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          },
        ],
      });
    });
  });

  describe('refresh and the API', () => {
    it('serves every harness with its efforts and models', async () => {
      await fs.writeFile(cachePath, codexCache([{ slug: 'gpt-6.1-sol' }]));
      await refreshModelCatalog(dbManager.getDatabase(), options());

      const app = buildApp({ db: dbManager, logger: false });
      try {
        const res = await app.inject({ method: 'GET', url: '/api/harnesses/models' });
        expect(res.statusCode).toBe(200);
        const harnesses = res.json().data.harnesses as Array<{
          harness: string;
          efforts: string[];
          models: Array<
            { capabilities?: { localRoute?: { apiModel: string } } } & Record<string, unknown>
          >;
        }>;
        expect(harnesses.map((entry) => entry.harness)).toEqual([
          'claude',
          'codex',
          'opencode',
          'homelab',
          'agy',
        ]);
        const byHarness = Object.fromEntries(harnesses.map((entry) => [entry.harness, entry]));
        expect(byHarness.claude!.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
        expect(byHarness.claude!.models).toEqual([]);
        expect(byHarness.codex!.models).toEqual([
          expect.objectContaining({
            model: 'gpt-6.1-sol',
            displayName: 'GPT-6.1-SOL',
            source: 'discovered',
            efforts: ['low', 'high'],
            verificationStatus: 'unverified',
            stale: false,
            lastSeenAt: expect.any(String),
          }),
        ]);
        expect(
          byHarness.homelab!.models.map((model) => model.capabilities?.localRoute?.apiModel),
        ).toEqual(['gemma-4-26b', 'qwen-3.8-27b']);
        expect(byHarness.opencode).toEqual({
          harness: 'opencode',
          efforts: [],
          sandboxModes: [],
          unsandboxedModes: [],
          models: [],
        });
        // Each harness lists the sandbox modes a stage may set, and which of them have no sandbox.
        expect(byHarness.codex).toMatchObject({
          sandboxModes: ['read-only', 'workspace-write', 'danger-full-access'],
          unsandboxedModes: ['danger-full-access'],
        });
        expect(byHarness.claude).toMatchObject({
          sandboxModes: ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'],
          unsandboxedModes: ['bypassPermissions'],
        });
        expect(byHarness.homelab).toMatchObject({ sandboxModes: [], unsandboxedModes: [] });
      } finally {
        await app.close();
      }
    });

    it('refresh endpoint re-reads the sources and returns the catalog', async () => {
      await fs.writeFile(cachePath, codexCache([{ slug: 'gpt-6-luna' }]));
      const app = buildApp({ db: dbManager, logger: false, modelDiscovery: options() });
      try {
        const res = await app.inject({ method: 'POST', url: '/api/harnesses/models/refresh' });
        expect(res.statusCode).toBe(200);
        const codex = (
          res.json().data.harnesses as Array<{ harness: string; models: unknown[] }>
        ).find((entry) => entry.harness === 'codex')!;
        expect(codex.models).toEqual([expect.objectContaining({ model: 'gpt-6-luna' })]);
      } finally {
        await app.close();
      }
    });

    it('adds new models, refreshes last seen, and marks models no longer reported as stale', async () => {
      await fs.writeFile(cachePath, codexCache([{ slug: 'gpt-6-sol' }, { slug: 'gpt-5.5' }]));
      await refreshModelCatalog(dbManager.getDatabase(), options());
      dbManager
        .getDatabase()
        .prepare("UPDATE harness_models SET last_seen_at = '2026-01-01 00:00:00'")
        .run();

      await fs.writeFile(cachePath, codexCache([{ slug: 'gpt-6-sol' }, { slug: 'gpt-6.1-sol' }]));
      homelab['llm-server'] = ['gemma-4-26b'];
      await refreshModelCatalog(dbManager.getDatabase(), options());

      const codex = Object.fromEntries(models('codex').map((row) => [row.model, row]));
      expect(Object.keys(codex).sort()).toEqual(['gpt-5.5', 'gpt-6-sol', 'gpt-6.1-sol']);
      expect(codex['gpt-5.5']!.stale).toBe(true);
      expect(codex['gpt-6-sol']!.stale).toBe(false);
      expect(codex['gpt-6-sol']!.lastSeenAt).not.toBe('2026-01-01 00:00:00');
      expect(codex['gpt-6.1-sol']!.source).toBe('discovered');
      const lab = Object.fromEntries(models('homelab').map((row) => [row.model, row.stale]));
      expect(lab).toEqual({
        [homeLabModelKey('llm-server', 'gemma-4-26b')]: false,
        [homeLabModelKey('llm-server', 'qwen-3.8-27b')]: true,
      });

      // Reported again: no longer stale.
      await fs.writeFile(cachePath, codexCache([{ slug: 'gpt-5.5' }, { slug: 'gpt-6-sol' }]));
      await refreshModelCatalog(dbManager.getDatabase(), options());
      expect(models('codex').find((row) => row.model === 'gpt-5.5')!.stale).toBe(false);
    });

    it('leaves a harness untouched when its source fails', async () => {
      await fs.writeFile(cachePath, codexCache([{ slug: 'gpt-6-sol' }]));
      await refreshModelCatalog(dbManager.getDatabase(), options());
      const before = { codex: models('codex'), homelab: models('homelab') };

      await fs.rm(cachePath);
      homelab['llm-server'] = 'offline';
      const catalog = await refreshModelCatalog(dbManager.getDatabase(), options());

      expect(models('codex')).toEqual(before.codex);
      expect(models('homelab')).toEqual(before.homelab);
      expect(catalog.errors?.map((failure) => failure.harness).sort()).toEqual([
        'codex',
        'homelab',
        'opencode',
      ]);
    });

    it('never marks a registered model stale', async () => {
      await fs.writeFile(cachePath, codexCache([]));
      dbManager
        .getDatabase()
        .prepare(
          "INSERT INTO harness_models (harness, model, source) VALUES ('codex', 'mine', 'registered')",
        )
        .run();
      await refreshModelCatalog(dbManager.getDatabase(), options());
      expect(models('codex')).toEqual([expect.objectContaining({ model: 'mine', stale: false })]);
    });
  });

  describe('migration 009', () => {
    it('backfills every model an existing pipeline uses, archived pipelines included', () => {
      const legacy = createDatabaseManager({ dbPath: ':memory:' });
      try {
        const db = legacy.getDatabase();
        const upTo008 = DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 8);
        new MigrationRunner(db, upTo008).runPendingMigrations();
        const insert = db.prepare(
          `INSERT INTO pipelines (
            id, name, refine_harness, refine_model, implement_harness, implement_model,
            review_harness, review_model, rework_harness, rework_model, archived_at
          ) VALUES (?, ?, 'claude', ?, 'codex', ?, 'codex', ?, 'claude', ?, ?)`,
        );
        insert.run('p1', 'Active', 'opus', 'gpt-5-codex', 'gpt-5-codex', 'sonnet', null);
        insert.run('p2', 'Old', 'opus', 'gpt-4o', 'gpt-4o', 'haiku', '2026-09-01 00:00:00');

        new MigrationRunner(db, DEFAULT_MIGRATIONS).runPendingMigrations();

        const rows = new HarnessModelStore(db).list();
        expect(rows.map((row) => `${row.harness}/${row.model}`)).toEqual([
          'claude/haiku',
          'claude/opus',
          'claude/sonnet',
          'codex/gpt-4o',
          'codex/gpt-5-codex',
        ]);
        for (const row of rows) {
          expect(row).toMatchObject({ source: 'registered', verificationStatus: 'unverified' });
        }
      } finally {
        legacy.close();
      }
    });
  });

  describe('daemon start', () => {
    it('logs a discovery failure and still listens', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const daemon = createDaemonServer({
        dbPath: path.join(directory, 'baymax.db'),
        port: 0,
        modelDiscovery: {
          automaticRefresh: true,
          codexCachePath: path.join(directory, 'missing.json'),
          helpRunner: async () => {
            throw new Error('ENOENT');
          },
          homelab: { servers: {} },
        },
      });
      try {
        await daemon.start();
        expect(daemon.app.server.listening).toBe(true);
        await vi.waitFor(() => expect(warn).toHaveBeenCalled());
        const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
        expect(logged).toContain('model discovery (codex)');
        expect(logged).toContain('model discovery (claude)');
        const res = await daemon.app.inject({ method: 'GET', url: '/api/health' });
        expect(res.statusCode).toBe(200);
      } finally {
        await daemon.stop();
        warn.mockRestore();
      }
    });

    it('fills the catalog in the background after the daemon starts', async () => {
      await fs.writeFile(cachePath, codexCache([{ slug: 'gpt-6-luna' }]));
      const daemon = createDaemonServer({
        dbPath: path.join(directory, 'baymax.db'),
        port: 0,
        modelDiscovery: options(),
      });
      try {
        await daemon.start();
        await vi.waitFor(async () => {
          const res = await daemon.app.inject({ method: 'GET', url: '/api/harnesses/models' });
          const codex = (
            res.json().data.harnesses as Array<{ harness: string; models: unknown[] }>
          ).find((entry) => entry.harness === 'codex')!;
          expect(codex.models).toContainEqual(
            expect.objectContaining({ model: 'gpt-6-luna', source: 'discovered' }),
          );
        });
      } finally {
        await daemon.stop();
      }
    });
  });
});
