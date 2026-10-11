import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import {
  HarnessModelStore,
  type DiscoveredModel,
  type HarnessModelRecord,
} from '../db/harnessModels.js';
import { defaultHelpRunner, type HelpRunner } from './compatibility.js';
import { UNSANDBOXED_MODES, sandboxModes } from '../types/sandbox.js';
import { HomeLabServerStore, homeLabModelKey } from '../db/homeLabServers.js';
import { PipelineStore } from '../db/pipelines.js';
import { ClaudeConnectionStore } from '../db/claudeConnections.js';
import { ClaudeConnectionRegistry, type ClaudeConnectionOptions } from './claudeConnections.js';
import { probeAllHomeLabServers } from './homelabProbe.js';
import type { HomeLabProbeOptions } from './types.js';
import { effectiveHomeLabEndpoint, homeLabEndpointsMatch } from '../types/homeLabRoute.js';
import {
  defaultOpenCodeModelRunner,
  parseOpenCodeModels,
  type OpenCodeModelRunner,
} from './opencodeModels.js';

const execFileAsync = promisify(execFile);
const defaultAgyRunner: HelpRunner = async (binary, args) => {
  if (args[0] === '--help') return defaultHelpRunner(binary, args);
  // A partial listing from a failed process cannot make absences authoritative.
  const { stdout } = await execFileAsync(binary, args, {
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
};

/** Harnesses a pipeline stage can name, in the order the catalog lists them. */
export const CATALOG_HARNESSES = ['claude', 'codex', 'opencode', 'homelab', 'agy'] as const;

export interface ModelDiscoveryOptions {
  claude?: ClaudeConnectionOptions;
  /** Codex keeps its model list here; defaults to `~/.codex/models_cache.json`. */
  codexCachePath?: string;
  /** Runs `<binary> --help`; defaults to the compatibility preflight's runner. */
  helpRunner?: HelpRunner;
  /** Runs the installed Antigravity CLI's read-only listing/help; injectable for fixtures. */
  agyRunner?: HelpRunner;
  opencodeRunner?: OpenCodeModelRunner;
  /** Home-lab probe options (servers, fetch, timeout). */
  homelab?: HomeLabProbeOptions;
}

/** What one source reported: `complete` means it answered in full, so absences are meaningful. */
export interface SourceReport {
  harness: string;
  complete: boolean;
  models: DiscoveredModel[];
  efforts?: string[];
  error?: string;
}

export interface CatalogHarness {
  harness: string;
  /** Effort levels the harness accepts for any model; per-model efforts are on each model. */
  efforts: string[];
  /** The sandbox modes a stage on this harness may set; empty when it accepts none. */
  sandboxModes: string[];
  /** Those of `sandboxModes` that run the agent without a sandbox on the daemon host. */
  unsandboxedModes: string[];
  models: HarnessModelRecord[];
  servers?: ReturnType<HomeLabServerStore['list']>;
  connections?: ReturnType<ClaudeConnectionStore['list']>;
}

export interface ModelCatalog {
  harnesses: CatalogHarness[];
  /** Sources that could not answer during the last refresh (only on refresh responses). */
  errors?: Array<{ harness: string; error: string }>;
  homeLabServers?: ReturnType<HomeLabServerStore['list']>;
  affectedPipelines?: Array<{
    pipelineId: string;
    phase: string;
    serverId: string;
    model: string;
    reason: string;
  }>;
}

interface CodexCache {
  models?: Array<{
    slug?: string;
    display_name?: string;
    visibility?: string;
    supported_reasoning_levels?: Array<{ effort?: string }>;
  }>;
}

/** Codex's own model cache: listed models with the reasoning levels each accepts. */
export async function readCodexModels(cachePath: string): Promise<SourceReport> {
  try {
    const cache = JSON.parse(await fs.readFile(cachePath, 'utf8')) as CodexCache;
    if (!Array.isArray(cache.models)) throw new Error('models_cache.json has no models list');
    const models = cache.models
      .filter((entry) => entry.visibility === 'list' && typeof entry.slug === 'string')
      .map((entry) => {
        const efforts = (entry.supported_reasoning_levels ?? [])
          .map((level) => level.effort)
          .filter((effort): effort is string => typeof effort === 'string' && effort.length > 0);
        return {
          model: entry.slug!,
          ...(entry.display_name ? { displayName: entry.display_name } : {}),
          ...(efforts.length > 0 ? { efforts } : {}),
        };
      });
    return { harness: 'codex', complete: true, models };
  } catch (error) {
    return {
      harness: 'codex',
      complete: false,
      models: [],
      error: `Codex model cache unreadable (${cachePath}): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The `(a, b, c)` list documented for `--effort <level>` in a CLI's help text. */
export function parseEffortLevels(help: string): string[] | null {
  const match = /--effort\s+<[^>]+>([\s\S]{0,400}?)\(([^)]*)\)/.exec(help);
  if (!match) return null;
  const levels = match[2]!
    .split(',')
    .map((level) => level.trim())
    .filter((level) => /^[a-z][a-z0-9-]*$/i.test(level));
  return levels.length > 0 ? levels : null;
}

/** Claude Code lists no models; only its effort levels are discoverable, from `--help`. */
export async function readClaudeEfforts(helpRunner: HelpRunner): Promise<SourceReport> {
  try {
    const efforts = parseEffortLevels(await helpRunner('claude', ['--help']));
    if (!efforts) throw new Error('claude --help documents no --effort levels');
    // Not a model listing: `complete: false` so registered Claude models are never touched.
    return { harness: 'claude', complete: false, models: [], efforts };
  } catch (error) {
    return {
      harness: 'claude',
      complete: false,
      models: [],
      error: `claude --help: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Tab-separated model slugs/display names printed by `agy models` (CLI 1.3.1). */
export function parseAgyModels(listing: string): DiscoveredModel[] {
  const models = new Map<string, DiscoveredModel>();
  for (const line of listing.split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9._:/-]*)\t(.+)$/.exec(line.trim());
    if (match) models.set(match[1]!, { model: match[1]!, displayName: match[2]!.trim() });
  }
  return [...models.values()];
}

export async function readAgyModels(run: HelpRunner): Promise<SourceReport> {
  try {
    const listing = await run('agy', ['models']);
    const models = parseAgyModels(listing);
    if (!models.length) throw new Error('agy models returned no recognizable model listing');
    const help = await run('agy', ['--help']);
    const levels = /--effort[^\n]*\(([^)]+)\)/.exec(help)?.[1]?.split('|');
    if (!levels?.length || levels.some((level) => !/^[a-z]+$/.test(level)))
      throw new Error('agy --help documents no effort list');
    return { harness: 'agy', complete: true, models, efforts: levels };
  } catch (error) {
    return {
      harness: 'agy',
      complete: false,
      models: [],
      error: `Antigravity discovery: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function readOpenCodeModels(run: OpenCodeModelRunner): Promise<SourceReport> {
  try {
    return {
      harness: 'opencode',
      complete: true,
      models: parseOpenCodeModels(await run('opencode', ['models', '--refresh', '--verbose'])),
    };
  } catch (error) {
    return {
      harness: 'opencode',
      complete: false,
      models: [],
      error: `OpenCode discovery: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Models loaded on the home-lab servers; complete only when every server answered. */
export async function readHomeLabModels(options?: HomeLabProbeOptions): Promise<SourceReport> {
  const summary = await probeAllHomeLabServers(options);
  const models = summary.servers.flatMap((server) =>
    server.models.map((model) => ({
      model: homeLabModelKey(server.server, model),
      displayName: `${server.server} · ${model.split('/').pop() || model}`,
      capabilities: {
        provider: server.server,
        localRoute: {
          serverId: server.server,
          endpointUrl: server.url,
          apiModel: model,
        },
      },
    })),
  );
  const offline = summary.servers.filter((server) => !server.online);
  return {
    harness: 'homelab',
    complete: summary.totalCount > 0 && offline.length === 0,
    models,
    ...(offline.length > 0
      ? {
          error: offline
            .map((server) => `${server.server}: ${server.error ?? 'offline'}`)
            .join('; '),
        }
      : {}),
  };
}

/** The catalog as the API serves it: every known harness, its efforts and its models. */
export function getModelCatalog(
  db: SqliteDatabase,
  claude?: ClaudeConnectionOptions,
): ModelCatalog {
  const store = new HarnessModelStore(db);
  const registry = new ClaudeConnectionRegistry(claude);
  const rows = store.list().map((row) => {
    const route = row.capabilities?.claudeRoute;
    if (!route) return row;
    let current = false;
    try {
      current = registry.revision(route.connectionId) === route.revision;
    } catch {
      /* Unavailable connection */
    }
    return current
      ? row
      : {
          ...row,
          stale: true,
          verificationStatus: 'unverified' as const,
          verificationError: undefined,
          verifiedAt: undefined,
          verifiedEffort: null,
        };
  });
  let connections: ReturnType<ClaudeConnectionStore['list']>;
  try {
    connections = new ClaudeConnectionStore(db, registry).list();
  } catch {
    connections = [
      {
        id: 'subscription',
        name: 'Claude subscription',
        billingMode: 'subscription',
        status: 'unavailable',
        error: 'Invalid local Claude connection configuration; repair profiles before execution',
      },
    ];
  }
  const efforts = store.harnessEfforts();
  const harnesses = [
    ...CATALOG_HARNESSES,
    ...[...new Set(rows.map((row) => row.harness))].filter(
      (harness) => !(CATALOG_HARNESSES as readonly string[]).includes(harness),
    ),
  ];
  return {
    homeLabServers: new HomeLabServerStore(db).list(),
    affectedPipelines: affectedHomeLabPipelines(db),
    harnesses: harnesses.map((harness) => ({
      harness,
      efforts: efforts[harness] ?? [],
      sandboxModes: [...sandboxModes(harness)],
      unsandboxedModes: sandboxModes(harness).filter((mode) => UNSANDBOXED_MODES.includes(mode)),
      models: rows.filter((row) => row.harness === harness),
      ...(harness === 'homelab' ? { servers: new HomeLabServerStore(db).list() } : {}),
      ...(harness === 'claude'
        ? {
            connections,
          }
        : {}),
    })),
  };
}

/**
 * Asks every source what it can run and records the answers. A source that fails changes
 * nothing for its harness; the refresh itself never throws for a source failure.
 */
export async function refreshModelCatalog(
  db: SqliteDatabase,
  options: ModelDiscoveryOptions = {},
): Promise<ModelCatalog> {
  const reports = await Promise.all([
    readClaudeEfforts(options.helpRunner ?? defaultHelpRunner),
    readCodexModels(
      options.codexCachePath ?? path.join(os.homedir(), '.codex', 'models_cache.json'),
    ),
    refreshHomeLabServers(db, options.homelab).then((summary): SourceReport => ({
      harness: 'homelab',
      models: [],
      complete: false,
      ...(summary.servers.some((server) => !server.online)
        ? {
            error: summary.servers
              .filter((server) => !server.online)
              .map((server) => `${server.server}: ${server.error}`)
              .join('; '),
          }
        : {}),
    })),
    readAgyModels(options.agyRunner ?? options.helpRunner ?? defaultAgyRunner),
    readOpenCodeModels(options.opencodeRunner ?? options.helpRunner ?? defaultOpenCodeModelRunner),
  ]);
  const claudeErrors = await new ClaudeConnectionStore(
    db,
    new ClaudeConnectionRegistry(options.claude),
  ).refresh();
  const store = new HarnessModelStore(db);
  for (const report of reports) {
    store.recordDiscovery(report.harness, report.models, report.complete);
    if (report.efforts) store.setHarnessEfforts(report.harness, report.efforts);
  }
  const errors = [
    ...claudeErrors,
    ...reports.flatMap((report) =>
      report.error ? [{ harness: report.harness, error: report.error }] : [],
    ),
  ];
  return { ...getModelCatalog(db, options.claude), ...(errors.length > 0 ? { errors } : {}) };
}

/** Refreshes registered sources independently. Late results cannot overwrite URL edits. */
export async function refreshHomeLabServers(db: SqliteDatabase, options?: HomeLabProbeOptions) {
  const store = new HomeLabServerStore(db);
  const servers =
    options?.servers ??
    Object.fromEntries(
      store
        .list()
        .map((server) => [server.id, { name: server.name, url: server.url, defaultModel: '' }]),
    );
  const summary = await probeAllHomeLabServers({ ...options, servers });
  for (const health of summary.servers) store.record(health);
  return { ...summary, servers: store.health().filter((server) => server.server in servers) };
}

/** Read-only change evidence; owner selections and task snapshots are never rewritten. */
export function affectedHomeLabPipelines(
  db: SqliteDatabase,
): NonNullable<ModelCatalog['affectedPipelines']> {
  const servers = new HomeLabServerStore(db);
  return new PipelineStore(db).listPipelines().flatMap((pipeline) =>
    (['refine', 'implement', 'review', 'rework'] as const).flatMap((phase) => {
      const stage = pipeline[phase];
      const params = stage.parameters ?? pipeline.stageOverrides?.[phase];
      const endpoint = effectiveHomeLabEndpoint(params);
      if (!['opencode', 'homelab'].includes(stage.harness.toLowerCase()) || !params?.server)
        return [];
      const server = servers.get(String(params.server));
      const reason = !server
        ? 'Server is no longer registered'
        : !homeLabEndpointsMatch(endpoint, server.url)
          ? 'Server endpoint changed; review the saved route'
          : !server.discovery?.online
            ? 'Server discovery unavailable; last known advertisement retained'
            : !server.discovery.models.includes(stage.model)
              ? 'Selected model is no longer advertised; choose a model explicitly'
              : undefined;
      return reason
        ? [
            {
              pipelineId: pipeline.id,
              phase,
              serverId: String(params.server),
              model: stage.model,
              reason,
            },
          ]
        : [];
    }),
  );
}
