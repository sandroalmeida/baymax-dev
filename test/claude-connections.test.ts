import { DEFAULT_MIGRATIONS, MigrationRunner } from '../src/db/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeConnectionRegistry,
  PHASE_PLUGIN,
  isolatedClaudeEnv,
} from '../src/supervisor/claudeConnections.js';
import { ClaudeCodeAdapter } from '../src/supervisor/adapters/claude.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';
import { ClaudeConnectionStore } from '../src/db/claudeConnections.js';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import { HarnessModelStore } from '../src/db/harnessModels.js';
import { PipelineStore } from '../src/db/pipelines.js';
import { ExecutionStore } from '../src/db/executions.js';
import { getModelCatalog } from '../src/supervisor/modelDiscovery.js';
import { catalogModelProblem, createPipelineSchema } from '../src/server/routes/pipelines.js';
import { recordExecutionCost } from '../src/cost/ledger.js';
import { migration023 } from '../src/db/migrations/023_claude_connections.js';

const KEY = 'sk-ant-fixture-private-value';
const native = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  subscriptionType: 'max',
  email: 'owner@example.test',
  orgId: 'org-fixture',
};

describe('Claude connection boundary', () => {
  let directory: string;
  let registry: ClaudeConnectionRegistry;
  let manager: DatabaseManager;
  let keyFile: string;
  let configPath: string;
  const config = (workspaceId = 'wrkspc_fixture') => ({
    connections: [
      {
        id: 'api',
        name: 'API fixture',
        billingMode: 'api',
        credentialFile: keyFile,
        workspaceId,
        maxBudgetUsd: 0.5,
      },
    ],
  });
  const response = (ids: string[], more = false, cursor?: string) =>
    new Response(
      JSON.stringify({
        data: ids.map((id) => ({
          id,
          display_name: id,
          created_at: '2026-10-01',
          line: 'haiku',
          lifecycle: 'active',
          deprecated_at: '2027-01-01',
          retires_at: '2027-02-01',
          capabilities: { tool_call: true, effort: { supported: true, low: { supported: true } } },
        })),
        has_more: more,
        last_id: cursor,
      }),
      { status: 200 },
    );
  beforeEach(() => {
    directory = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-claude-connections-')),
    );
    keyFile = path.join(directory, 'key');
    configPath = path.join(directory, 'connections.json');
    fs.writeFileSync(keyFile, KEY, { mode: 0o600 });
    fs.writeFileSync(configPath, JSON.stringify(config()));
    registry = new ClaudeConnectionRegistry({
      configPath,
      homeDir: directory,
      dataDir: directory,
      authRunner: async () => native,
    });
    manager = createDatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(manager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
  });
  afterEach(() => {
    manager.close();
    fs.rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('defaults to native Max and discards inherited API, gateway, cloud and token selectors', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', KEY);
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'other-token');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://gateway.invalid');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    const prepared = await registry.prepare();
    expect(prepared.binding.billingMode).toBe('subscription');
    expect(prepared.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(prepared.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(prepared.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(prepared.env.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    expect(prepared.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(prepared.args).not.toContain('--bare');
    expect(JSON.stringify(prepared.binding)).not.toContain(KEY);
    expect(
      isolatedClaudeEnv({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' })
        .CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR,
    ).toBeUndefined();
  });
  it.each(['apiKey', 'none'])(
    'refuses a subscription preflight reporting %s rather than switching billing',
    async (authMethod) => {
      const rejected = new ClaudeConnectionRegistry({
        ...registry.options,
        authRunner: async () => ({ ...native, authMethod }),
      });
      await expect(rejected.prepare()).rejects.toThrow('native subscription login');
    },
  );
  it('isolates API configuration, explicitly loads aligned phase skills and binds workspace and budget', async () => {
    const prepared = await registry.prepare('api');
    expect(prepared.args).toContain('--bare');
    expect(prepared.args.slice(-2)).toEqual(['--max-budget-usd', '0.5']);
    expect(prepared.env.ANTHROPIC_CUSTOM_HEADERS).toBe('anthropic-workspace-id: wrkspc_fixture');
    expect(prepared.env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(prepared.binding.configDirectory).not.toBe(path.join(directory, '.claude'));
    expect(fs.readlinkSync(path.join(prepared.args[2]!, '.claude/skills'))).toBe(
      path.join(directory, '.claude/skills'),
    );
  });
  it('rejects a symlinked API configuration directory before it can write native configuration', async () => {
    const nativeDirectory = path.join(directory, '.claude');
    fs.mkdirSync(nativeDirectory);
    fs.mkdirSync(path.join(directory, 'claude-api'), { mode: 0o700 });
    fs.symlinkSync(nativeDirectory, path.join(directory, 'claude-api/api'), 'dir');
    await expect(registry.prepare('api')).rejects.toThrow('without symlinks');
    expect(fs.readdirSync(nativeDirectory)).toEqual([]);
  });
  it.each(['permissions', 'blank', 'symlink', 'missing'])(
    'rejects %s credential files without echoing secrets or file contents',
    async (kind) => {
      if (kind === 'permissions') fs.chmodSync(keyFile, 0o644);
      if (kind === 'blank') fs.writeFileSync(keyFile, '\n');
      if (kind === 'symlink') {
        fs.renameSync(keyFile, keyFile + '.real');
        fs.symlinkSync(keyFile + '.real', keyFile);
      }
      if (kind === 'missing') fs.unlinkSync(keyFile);
      await expect(registry.prepare('api')).rejects.toThrow('private, user-owned credential file');
    },
  );
  it.each(['workspace', 'credential', 'removed'])(
    'refuses frozen sessions after %s changes',
    async (kind) => {
      const original = (await registry.prepare('api')).binding;
      if (kind === 'workspace')
        fs.writeFileSync(configPath, JSON.stringify(config('wrkspc_other')));
      if (kind === 'credential') fs.writeFileSync(keyFile, 'sk-ant-new-fixture');
      if (kind === 'removed') fs.writeFileSync(configPath, '{"connections":[]}');
      await expect(registry.prepare('api', 'claude', 1000, original)).rejects.toThrow(
        /changed|not configured/,
      );
    },
  );
  it('refuses subscription resumption after the native account changes', async () => {
    const binding = (await registry.prepare()).binding;
    const other = new ClaudeConnectionRegistry({
      ...registry.options,
      authRunner: async () => ({ ...native, email: 'other@example.test' }),
    });
    await expect(other.prepare('subscription', 'claude', 1000, binding)).rejects.toThrow(
      'account/workspace changed',
    );
  });
  it('keeps subscription phases isolated while loading the aligned native skills through a Baymax plugin', async () => {
    const authArgs: string[][] = [];
    const recording = new ClaudeConnectionRegistry({
      ...registry.options,
      authRunner: async (_binary, args) => {
        authArgs.push(args);
        return native;
      },
    });
    const plugin = path.join(directory, 'claude-phase-plugin');
    const prepared = await recording.prepare();
    expect(prepared.args).toEqual([
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--plugin-dir',
      plugin,
    ]);
    expect(authArgs).toEqual([['--setting-sources', '', 'auth', 'status', '--json']]);
    expect(
      JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8')),
    ).toEqual({ name: PHASE_PLUGIN });
    expect(fs.readlinkSync(path.join(plugin, 'skills'))).toBe(
      path.join(directory, '.claude/skills'),
    );
    expect(fs.statSync(plugin).mode & 0o077).toBe(0);
    // A second phase reuses the plugin as it stands.
    expect((await recording.prepare()).args).toEqual(prepared.args);
  });
  it('re-points a subscription phase plugin left naming another home, and refuses anything but a link', async () => {
    await registry.prepare();
    const link = path.join(directory, 'claude-phase-plugin/skills');
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(directory, 'other-home/.claude/skills'), link, 'dir');
    await registry.prepare();
    expect(fs.readlinkSync(link)).toBe(path.join(directory, '.claude/skills'));
    expect(fs.readdirSync(path.join(directory, 'claude-phase-plugin'))).toEqual([
      '.claude-plugin',
      'skills',
    ]);
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    await expect(registry.prepare()).rejects.toThrow('not the expected native skill link');
  });
  it('launches a subscription phase with the plugin before its own flags, reading the aligned skill', async () => {
    const skill = path.join(directory, '.claude/skills/implement-report');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: implement-report\n---\n');
    const binary = path.join(directory, 'fixture-cli');
    // Lists the plugin's skills in its init event the way Claude names them.
    fs.writeFileSync(
      binary,
      `#!/usr/bin/env node
const fs=require('fs'),path=require('path');
const i=process.argv.indexOf('--plugin-dir');
if (process.argv[2] !== '--setting-sources' || process.argv[3] !== '' || i < 0) process.exit(8);
const root=process.argv[i+1];
const name=JSON.parse(fs.readFileSync(path.join(root,'.claude-plugin/plugin.json'),'utf8')).name;
const skills=fs.readdirSync(path.join(root,'skills')).filter((s)=>fs.existsSync(path.join(root,'skills',s,'SKILL.md'))).map((s)=>name+':'+s);
process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'fixture-session',skills})+'\\n');
process.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'done'})+'\\n');
`,
      { mode: 0o755 },
    );
    const supervisor = new ProcessSupervisor();
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: registry,
      binaryPath: binary,
      supervisor,
    });
    let init: unknown;
    let args: string[] = [];
    const result = await adapter.execute('/implement-report report.html', directory, {
      timeoutMs: 2000,
      onInvocation: (value) => {
        args = value.args;
      },
      // Claude's init event is the session event: it lists the skills the phase loaded.
      onEvent: (event) => {
        if (event.kind === 'session') init = event.raw;
      },
    });
    supervisor.destroy();
    expect(result.exitCode).toBe(0);
    expect(args.slice(0, 5)).toEqual([
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--plugin-dir',
      path.join(directory, 'claude-phase-plugin'),
    ]);
    expect(args).not.toContain('--add-dir');
    expect(args.slice(-2)).toEqual(['-p', '/implement-report report.html']);
    expect((init as { skills: string[] }).skills).toEqual([`${PHASE_PLUGIN}:implement-report`]);
  });
  it.each(['timeout', 'cancel'])(
    'does not launch a phase after authentication %s',
    async (kind) => {
      const supervisor = new ProcessSupervisor();
      const delayed = new ClaudeConnectionRegistry({
        ...registry.options,
        authRunner: async () => {
          if (kind === 'cancel') supervisor.killAll();
          await new Promise((resolve) => setTimeout(resolve, 30));
          return native;
        },
      });
      const adapter = new ClaudeCodeAdapter({ supervisor, connectionRegistry: delayed });
      const invocation = vi.fn();
      await expect(
        adapter.execute('must not launch', directory, {
          timeoutMs: kind === 'timeout' ? 10 : 200,
          onInvocation: invocation,
        }),
      ).rejects.toThrow(/timed out|canceled/);
      expect(invocation).not.toHaveBeenCalled();
      expect(supervisor.getActiveProcesses()).toEqual([]);
      supervisor.destroy();
    },
  );
  it('redacts secrets split at every possible stream boundary', async () => {
    const prepared = await registry.prepare('api');
    for (let split = 1; split < KEY.length; split++) {
      const redactor = prepared.streamRedactor();
      const text =
        redactor.push('before ' + KEY.slice(0, split)) +
        redactor.push(KEY.slice(split) + ' after') +
        redactor.flush();
      expect(text).toBe('before [redacted] after');
    }
  });
  it('paginates completely with workspace headers, keeps API IDs apart from Max aliases and retires only this connection', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(['claude-one'], true, 'claude-one'))
      .mockResolvedValueOnce(response(['claude-two']));
    const discovered = new ClaudeConnectionRegistry({ ...registry.options, fetchFn });
    const store = new ClaudeConnectionStore(manager.getDatabase(), discovered);
    const models = new HarnessModelStore(manager.getDatabase());
    models.register('claude', 'claude-one');
    expect(await store.refresh()).toEqual([]);
    expect(String(fetchFn.mock.calls[1]![0])).toContain('after_id=claude-one');
    expect(fetchFn.mock.calls[0]![1]?.headers).toMatchObject({
      'anthropic-workspace-id': 'wrkspc_fixture',
    });
    expect(models.get('claude', 'claude:api:claude-one')?.capabilities?.nativeCapabilities).toEqual(
      { tool_call: true, effort: { supported: true, low: { supported: true } } },
    );
    expect(models.get('claude', 'claude:api:claude-one')).toMatchObject({
      efforts: ['low'],
      capabilities: {
        family: 'haiku',
        lifecycle: 'active',
        deprecatedAt: '2027-01-01',
        retiresAt: '2027-02-01',
      },
    });
    expect(models.get('claude', 'claude-one')?.stale).toBe(false);
    fetchFn.mockResolvedValueOnce(response(['claude-two']));
    await store.refresh();
    expect(models.get('claude', 'claude:api:claude-one')?.stale).toBe(true);
    expect(models.get('claude', 'claude-one')?.stale).toBe(false);
  });
  it('does not replace last-good discovery on a late-page failure and sanitizes transport errors', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(response(['claude-old']));
    const discovered = new ClaudeConnectionRegistry({ ...registry.options, fetchFn });
    const store = new ClaudeConnectionStore(manager.getDatabase(), discovered);
    await store.refresh();
    const before = store.list().find((p) => p.id === 'api')!;
    fetchFn
      .mockResolvedValueOnce(response(['claude-new'], true, 'claude-new'))
      .mockRejectedValueOnce(new Error('Anthropic transport leaked ' + KEY));
    const errors = await store.refresh();
    expect(JSON.stringify(errors)).not.toContain(KEY);
    const after = store.list().find((p) => p.id === 'api')!;
    expect(after.discovery?.online).toBe(false);
    expect(after.discovery?.modelIds).toEqual(['claude-old']);
    expect(after.lastSuccessfulAt).toBe(before.lastSuccessfulAt);
    expect(
      new HarnessModelStore(manager.getDatabase()).get('claude', 'claude:api:claude-new'),
    ).toBeNull();
  });
  it('never attests an old model after credentials change during discovery', async () => {
    const fetchFn: typeof fetch = async () => {
      fs.writeFileSync(keyFile, 'new-fixture-key');
      return response(['claude-new']);
    };
    const discovered = new ClaudeConnectionRegistry({ ...registry.options, fetchFn });
    expect(
      (await new ClaudeConnectionStore(manager.getDatabase(), discovered).refresh())[0]?.error,
    ).toContain('changed');
    expect(
      new HarnessModelStore(manager.getDatabase()).get('claude', 'claude:api:claude-new'),
    ).toBeNull();
  });
  it('invalidates availability and verification on workspace rotation; rejects a new stale selection', async () => {
    const discovered = new ClaudeConnectionRegistry({
      ...registry.options,
      fetchFn: async () => response(['claude-one']),
    });
    const db = manager.getDatabase();
    await new ClaudeConnectionStore(db, discovered).refresh();
    const models = new HarnessModelStore(db);
    models.recordVerification('claude', 'claude:api:claude-one', true);
    const stage = { harness: 'claude', model: 'claude-one', parameters: { connection: 'api' } };
    expect(catalogModelProblem(models, { refine: stage }, undefined, discovered)).toBeNull();
    fs.writeFileSync(configPath, JSON.stringify(config('wrkspc_other')));
    const entry = getModelCatalog(db, discovered.options)
      .harnesses.find((h) => h.harness === 'claude')!
      .models.find((m) => m.model === 'claude:api:claude-one');
    expect(entry).toMatchObject({ stale: true, verificationStatus: 'unverified' });
    expect(catalogModelProblem(models, { refine: stage }, undefined, discovered)).toContain(
      'unavailable',
    );
  });
  it.each([0, -1, '0.5'])(
    'rejects invalid API budgets (%s) before launching',
    async (maxBudgetUsd) => {
      const data = config();
      fs.writeFileSync(
        configPath,
        JSON.stringify({ connections: [{ ...data.connections[0], maxBudgetUsd }] }),
      );
      await expect(registry.prepare('api')).rejects.toThrow('Invalid Claude connection profiles');
    },
  );
  it.each([401, 403, 429])(
    'returns an actionable HTTP %s discovery failure without persisting response secrets',
    async (status) => {
      const rejected = new ClaudeConnectionRegistry({
        ...registry.options,
        fetchFn: async () => new Response(KEY, { status }),
      });
      const errors = await new ClaudeConnectionStore(manager.getDatabase(), rejected).refresh();
      expect(errors).toHaveLength(1);
      expect(errors[0]?.error).toMatch(/rejected|rate limited/);
      expect(JSON.stringify(errors)).not.toContain(KEY);
    },
  );
  it('keeps other catalog sources available when local Claude profiles are malformed', async () => {
    fs.writeFileSync(configPath, KEY);
    const db = manager.getDatabase();
    new HarnessModelStore(db).register('codex', 'gpt-fixture');
    const errors = await new ClaudeConnectionStore(db, registry).refresh();
    expect(JSON.stringify(errors)).not.toContain(KEY);
    const catalog = getModelCatalog(db, registry.options);
    expect(catalog.harnesses.find((h) => h.harness === 'codex')?.models[0]?.model).toBe(
      'gpt-fixture',
    );
    expect(catalog.harnesses.find((h) => h.harness === 'claude')?.connections?.[0]?.status).toBe(
      'unavailable',
    );
  });
  it.each(['claude', 'claude-code'])(
    'registers %s API pipeline models under their canonical scoped identity',
    (harness) => {
      const db = manager.getDatabase();
      new PipelineStore(db).createPipeline({
        name: 'API',
        ...Object.fromEntries(
          ['refine', 'implement', 'review', 'rework'].map((phase) => [
            phase,
            { harness, model: 'api-only-id', parameters: { connection: 'api' } },
          ]),
        ),
      } as Parameters<PipelineStore['createPipeline']>[0]);
      const store = new HarnessModelStore(db);
      store.registerPipelineModels();
      expect(store.get('claude', 'api-only-id')).toBeNull();
      expect(store.get('claude', 'claude:api:api-only-id')).not.toBeNull();
    },
  );
  it.each(['refine', 'implement', 'review', 'rework'] as const)(
    'preserves legacy claude-code catalog identity and verification when editing %s effort',
    (phase) => {
      const db = manager.getDatabase();
      const pipelines = new PipelineStore(db);
      const stage = { harness: 'claude-code', model: 'legacy-only', effort: 'high' };
      const original = pipelines.createPipeline({
        name: 'Legacy',
        refine: stage,
        implement: stage,
        review: stage,
        rework: stage,
      });
      const models = new HarnessModelStore(db);
      models.registerPipelineModels();
      expect(models.get('claude', stage.model)).toBeNull();
      expect(models.get('claude-code', stage.model)).not.toBeNull();
      const patch = { [phase]: { effort: 'low' } };
      expect(catalogModelProblem(models, patch, original, registry)).toBeNull();
      pipelines.updatePipeline(original.id, patch);
      expect(pipelines.getPipeline(original.id)![phase]).toMatchObject({ ...stage, effort: 'low' });
      // A canonical registration cannot hide failed evidence on the legacy identity.
      models.register('claude', stage.model);
      models.recordVerification('claude', stage.model, true);
      models.recordVerification('claude-code', stage.model, false, 'legacy rejection');
      expect(catalogModelProblem(models, patch, original, registry)).toContain('legacy rejection');
    },
  );
  it('rejects HTTP credentials, paths and connection snapshots; permits only the stable selector', () => {
    const stage = {
      harness: 'claude',
      model: 'opus',
      skill: 'refine-report',
      parameters: { connection: 'api' },
    };
    const body = { name: 'API', refine: stage, implement: stage, review: stage, rework: stage };
    expect(createPipelineSchema.safeParse(body).success).toBe(true);
    for (const injected of [
      { credentialFile: keyFile },
      { apiKey: KEY },
      { env: { ANTHROPIC_API_KEY: KEY } },
      { connection: '../api' },
    ])
      expect(
        createPipelineSchema.safeParse({ ...body, refine: { ...stage, parameters: injected } })
          .success,
      ).toBe(false);
    expect(
      createPipelineSchema.safeParse({
        ...body,
        refine: { ...stage, claudeConnection: { secret: KEY } },
      }).success,
    ).toBe(false);
  });
  it('executes the selected API environment through a supervised native process, sanitizes events and records conversation cost', async () => {
    const binary = path.join(directory, 'fixture-cli');
    fs.writeFileSync(
      binary,
      `#!/usr/bin/env node
const key=process.env.ANTHROPIC_API_KEY;
if (!process.argv.includes('--bare') || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CLAUDE_CODE_USE_BEDROCK || process.env.ANTHROPIC_BASE_URL !== 'https://api.anthropic.com' || process.env.ANTHROPIC_CUSTOM_HEADERS !== 'anthropic-workspace-id: wrkspc_fixture') process.exit(8);
process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'fixture-session'})+'\\n');
process.stdout.write(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:key}]}})+'\\n');
process.stdout.write(JSON.stringify({type:'result',subtype:'success',result:key,total_cost_usd:0.012,structured_output:{outcome:'ready'}})+'\\n');
process.stderr.write(key.slice(0,8));setTimeout(()=>process.stderr.write(key.slice(8)),5);
`,
      { mode: 0o755 },
    );
    const supervisor = new ProcessSupervisor();
    const adapter = new ClaudeCodeAdapter({
      connection: 'api',
      connectionRegistry: registry,
      binaryPath: binary,
      supervisor,
    });
    const events: unknown[] = [];
    const raw: string[] = [];
    supervisor.on('stdout', (text) => raw.push(text));
    let invocation: unknown;
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'inherited-other');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    const result = await adapter.execute('fixture', directory, {
      timeoutMs: 2000,
      onInvocation: (value) => {
        invocation = value;
      },
      onEvent: (event) => events.push(event),
    });
    supervisor.destroy();
    expect(result.exitCode).toBe(0);
    expect(result.reportedCostUsd).toBe(0.012);
    expect(result.sessionId).toBe('fixture-session');
    expect(result.structuredOutput).toEqual({ outcome: 'ready' });
    expect(JSON.stringify([events, result, invocation, raw])).not.toContain(KEY);
    expect(result.stderr).toBe('[redacted]');
  });
  it('retains connection and conversation totals in execution records, pricing subscription consumption separately', async () => {
    const db = manager.getDatabase();
    const binding = (await registry.prepare('api')).binding;
    const store = new ExecutionStore(db);
    store.start({
      id: 'api-run',
      taskFile: 'task.html',
      phase: 'refine',
      harness: 'claude',
      model: 'claude-one',
      command: 'claude',
      args: [],
      cwd: directory,
      env: { ANTHROPIC_API_KEY: '[redacted]' },
      connection: binding,
    });
    store.finish('api-run', {
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 10,
      reportedCostUsd: 0.012,
    });
    expect(store.get('api-run')).toMatchObject({ connection: binding, reportedCostUsd: 0.012 });
    const common = {
      taskFile: 'task.html',
      phase: 'refine',
      harness: 'claude' as const,
      model: 'claude-one',
      db,
      tokens: {
        harness: 'claude' as const,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 15,
        isEstimated: false,
      },
    };
    expect(
      recordExecutionCost({
        ...common,
        executionId: 'api-run',
        billingMode: 'api',
        reportedApiCostUsd: 0.007,
      }).record,
    ).toMatchObject({ apiCostUsd: 0.007, isEstimated: true });
    expect(
      recordExecutionCost({
        ...common,
        executionId: 'max-run',
        billingMode: 'subscription',
        reportedApiCostUsd: 0.012,
      }).record.apiCostUsd,
    ).toBe(0);
    expect(JSON.stringify(store.get('api-run'))).not.toContain(KEY);
  });
  it('can roll back connection columns without disturbing legacy execution storage', () => {
    const db = manager.getDatabase();
    migration023.down(db);
    expect(db.prepare('PRAGMA table_info(executions)').all()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'connection_json' })]),
    );
    migration023.up(db);
    expect(new ExecutionStore(db).list()).toEqual([]);
  });
});
