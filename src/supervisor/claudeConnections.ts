import fs from 'node:fs';
import { getAgentsHomeDir } from '../db/paths.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { ProcessSupervisor } from './supervisor.js';
import type { ClaudeConnectionBinding } from '../types/claudeConnection.js';

const execFileAsync = promisify(execFile);
const id = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const absolutePath = z.string().refine(path.isAbsolute);
const profileSchema = z.discriminatedUnion('billingMode', [
  z
    .object({
      id: z.literal('subscription'),
      name: z.string().min(1),
      billingMode: z.literal('subscription'),
      configDirectory: absolutePath.optional(),
    })
    .strict(),
  z
    .object({
      id,
      name: z.string().min(1),
      billingMode: z.literal('api'),
      credentialFile: absolutePath,
      workspaceId: z
        .string()
        .regex(/^wrkspc_[A-Za-z0-9]+$/)
        .optional(),
      maxBudgetUsd: z.number().finite().positive(),
    })
    .strict(),
]);
const configSchema = z.object({ connections: z.array(profileSchema) }).strict();
export type ClaudeConnectionProfile = z.infer<typeof profileSchema>;
export interface ClaudeConnectionOptions {
  configPath?: string;
  homeDir?: string;
  dataDir?: string;
  fetchFn?: typeof fetch;
  /** Trusted injection for native authentication fixtures; never a stage parameter. */
  authRunner?: (
    binary: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>;
}
export interface ClaudeConnectionStatus {
  id: string;
  name: string;
  billingMode: 'subscription' | 'api';
  status: 'configured' | 'unavailable';
  error?: string;
  workspaceId?: string;
  maxBudgetUsd?: number;
}
export interface PreparedClaudeConnection {
  binding: ClaudeConnectionBinding;
  env: NodeJS.ProcessEnv;
  args: string[];
  /** The selected secret, held only in memory for process/output sanitization. */
  redact: (text: string) => string;
  streamRedactor: () => { push: (text: string) => string; flush: () => string };
}
class ClaudeDiscoveryError extends Error {}
/** The plugin subscription phases load the native skills through. */
export const PHASE_PLUGIN = 'baymax-phase';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Prevent inherited provider/credential/header choices from overriding a deliberate connection. */
export function isolatedClaudeEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(parent))
    if (
      name.startsWith('ANTHROPIC_') ||
      /^CLAUDE_CODE_(USE_|OAUTH_|API_KEY)/.test(name) ||
      [
        'CLAUDE_CONFIG_DIR',
        'CLAUDE_CODE_SIMPLE',
        'CLAUDE_CODE_DISABLE_AUTH',
        'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
      ].includes(name)
    )
      env[name] = undefined;
  env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
  return env;
}

function privateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error(
      'Claude API configuration requires private, user-owned directories without symlinks',
    );
}

function redactors(secret?: string) {
  const redact = (text: string) => (secret ? text.split(secret).join('[redacted]') : text);
  return {
    redact,
    streamRedactor: () => {
      let pending = '';
      return {
        push(text: string) {
          if (!secret) return text;
          const combined = redact(pending + text);
          let suffix = Math.min(secret.length - 1, combined.length);
          while (suffix > 0 && !secret.startsWith(combined.slice(-suffix))) suffix--;
          pending = suffix ? combined.slice(-suffix) : '';
          return suffix ? combined.slice(0, -suffix) : combined;
        },
        flush() {
          const remaining = pending ? '[redacted]' : '';
          pending = '';
          return remaining;
        },
      };
    },
  };
}

/** Owner-local profiles. HTTP clients can reference an ID, never supply a key/file/helper. */
export class ClaudeConnectionRegistry {
  readonly homeDir: string;
  readonly dataDir: string;
  readonly configPath: string;
  constructor(readonly options: ClaudeConnectionOptions = {}) {
    this.homeDir = options.homeDir ?? getAgentsHomeDir();
    this.dataDir = options.dataDir ?? process.env.BAYMAX_HOME ?? path.join(this.homeDir, '.baymax');
    this.configPath = options.configPath ?? path.join(this.dataDir, 'claude-connections.json');
  }
  profiles(): ClaudeConnectionProfile[] {
    const native: ClaudeConnectionProfile = {
      id: 'subscription',
      name: 'Claude subscription',
      billingMode: 'subscription',
    };
    if (!fs.existsSync(this.configPath)) return [native];
    let parsed;
    try {
      parsed = configSchema.safeParse(JSON.parse(fs.readFileSync(this.configPath, 'utf8')));
    } catch {
      throw new Error(
        'Claude connection configuration is unreadable; repair the local profile file',
      );
    }
    if (!parsed.success)
      throw new Error(
        'Invalid Claude connection profiles; use IDs, billing modes and trusted file references only',
      );
    const profiles = parsed.data.connections;
    if (new Set(profiles.map((p) => p.id)).size !== profiles.length)
      throw new Error('Duplicate Claude connection IDs');
    if (profiles.some((p) => p.id === 'subscription' && p.billingMode !== 'subscription'))
      throw new Error('The default subscription ID cannot use API billing');
    return profiles.some((p) => p.id === 'subscription') ? profiles : [native, ...profiles];
  }
  profile(connection = 'subscription'): ClaudeConnectionProfile {
    const profile = this.profiles().find((p) => p.id === connection);
    if (!profile)
      throw new Error(
        `Claude connection "${connection}" is not configured; choose an existing connection`,
      );
    return profile;
  }
  private apiKey(profile: Extract<ClaudeConnectionProfile, { billingMode: 'api' }>): string {
    try {
      const stat = fs.lstatSync(profile.credentialFile);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid()) ||
        stat.size > 4096
      )
        throw new Error();
      const key = fs.readFileSync(profile.credentialFile, 'utf8').trim();
      if (!key || /\s/.test(key)) throw new Error();
      return key;
    } catch {
      throw new Error(
        `Claude connection "${profile.id}" needs a private, user-owned credential file containing one API key`,
      );
    }
  }
  statuses(): ClaudeConnectionStatus[] {
    return this.profiles().map((profile) => {
      let error: string | undefined;
      if (profile.billingMode === 'api')
        try {
          this.apiKey(profile);
        } catch (e) {
          error = (e as Error).message;
        }
      return {
        id: profile.id,
        name: profile.name,
        billingMode: profile.billingMode,
        status: error ? 'unavailable' : 'configured',
        ...(error ? { error } : {}),
        ...(profile.billingMode === 'api'
          ? { workspaceId: profile.workspaceId, maxBudgetUsd: profile.maxBudgetUsd }
          : {}),
      };
    });
  }
  /** Configuration + credential identity. Does not authenticate or copy native OAuth. */
  revision(connection: string): string {
    const profile = this.profile(connection);
    return hash(
      JSON.stringify(profile) + (profile.billingMode === 'api' ? hash(this.apiKey(profile)) : ''),
    );
  }
  /**
   * A link to the native skills folder the alignment gate checks, created or verified in place.
   * With `repoint`, a link Baymax left naming another home is swapped for this one in one rename.
   */
  private nativeSkillLink(link: string, label: string, repoint = false): void {
    const source = path.join(this.homeDir, '.claude', 'skills');
    const existing = fs.lstatSync(link, { throwIfNoEntry: false });
    if (!existing) fs.symlinkSync(source, link, 'dir');
    else if (!existing.isSymbolicLink())
      throw new Error(`${label} location is not the expected native skill link`);
    else if (fs.readlinkSync(link) !== source) {
      if (!repoint) throw new Error(`${label} location is not the expected native skill link`);
      const next = `${link}.${process.pid}.${Date.now()}`;
      fs.symlinkSync(source, next, 'dir');
      fs.renameSync(next, link);
    }
  }
  /** The plugin a subscription phase loads its skills from: only a manifest and the skill link. */
  private phasePlugin(): string {
    const root = path.join(this.dataDir, 'claude-phase-plugin');
    const manifestFolder = path.join(root, '.claude-plugin');
    const manifest = path.join(manifestFolder, 'plugin.json');
    const content = JSON.stringify({ name: PHASE_PLUGIN }) + '\n';
    privateDirectory(root);
    privateDirectory(manifestFolder);
    const stat = fs.lstatSync(manifest, { throwIfNoEntry: false });
    if (stat && !stat.isFile())
      throw new Error('Subscription phase-plugin manifest is not a regular file');
    if (!stat || fs.readFileSync(manifest, 'utf8') !== content)
      fs.writeFileSync(manifest, content, { mode: 0o600 });
    // One plugin serves every agents home this data directory is used with.
    this.nativeSkillLink(path.join(root, 'skills'), 'Subscription phase-skill', true);
    return root;
  }
  async prepare(
    connection = 'subscription',
    binary = 'claude',
    timeoutMs = 10_000,
    expected?: ClaudeConnectionBinding,
    authRunner?: ClaudeConnectionOptions['authRunner'],
  ): Promise<PreparedClaudeConnection> {
    const profile = this.profile(connection);
    const revision = this.revision(connection);
    if (
      expected &&
      (expected.id !== connection ||
        expected.revision !== revision ||
        expected.billingMode !== profile.billingMode)
    )
      throw new Error(
        'Claude connection changed since this task/session started; start a new task snapshot with the current connection',
      );
    const env = isolatedClaudeEnv();
    const configDirectory =
      profile.billingMode === 'subscription'
        ? (profile.configDirectory ?? path.join(this.homeDir, '.claude'))
        : path.join(this.dataDir, 'claude-api', profile.id);
    if (
      profile.billingMode === 'api' &&
      this.profiles().some(
        (p) =>
          p.billingMode === 'subscription' &&
          path.resolve(p.configDirectory ?? path.join(this.homeDir, '.claude')) ===
            path.resolve(configDirectory),
      )
    )
      throw new Error('API and subscription configuration directories must be separate');
    // Leaving the default directory implicit preserves the native Keychain namespace.
    if (profile.billingMode === 'api' || profile.configDirectory)
      env.CLAUDE_CONFIG_DIR = configDirectory;
    let accountFingerprint: string;
    let secret: string | undefined;
    let args: string[];
    if (profile.billingMode === 'api') {
      secret = this.apiKey(profile);
      env.ANTHROPIC_API_KEY = secret;
      if (profile.workspaceId)
        env.ANTHROPIC_CUSTOM_HEADERS = `anthropic-workspace-id: ${profile.workspaceId}`;
      privateDirectory(path.dirname(configDirectory));
      privateDirectory(configDirectory);
      for (const native of this.profiles().filter((p) => p.billingMode === 'subscription')) {
        const nativePath = native.configDirectory ?? path.join(this.homeDir, '.claude');
        if (!fs.existsSync(nativePath)) continue;
        const relative = path.relative(
          fs.realpathSync(nativePath),
          fs.realpathSync(configDirectory),
        );
        if (
          relative === '' ||
          (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
        )
          throw new Error(
            'API configuration cannot live inside a subscription configuration directory',
          );
      }
      // Explicit bare-mode skills have the same source that Baymax's alignment gate checked.
      const root = path.join(configDirectory, 'phase-skills');
      const folder = path.join(root, '.claude');
      privateDirectory(root);
      privateDirectory(folder);
      this.nativeSkillLink(path.join(folder, 'skills'), 'API phase-skill');
      args = ['--bare', '--add-dir', root, '--max-budget-usd', String(profile.maxBudgetUsd)];
      accountFingerprint = hash(secret + ':' + (profile.workspaceId ?? 'workspace-scoped'));
    } else {
      // No user, project or local settings: their hooks, permissions and plugins stay out.
      const isolated = ['--setting-sources', ''];
      // That also drops the native skills, so a Baymax-owned plugin brings back the same folder
      // the alignment gate checked. A plugin's skills are named `baymax-phase:<skill>`; with no
      // other source of the name, `/<skill>` still resolves to it.
      // No MCP servers either: without --mcp-config this drops the account's claude.ai connectors
      // (mail, documents) as well as any project or plugin server.
      args = [...isolated, '--strict-mcp-config', '--plugin-dir', this.phasePlugin()];
      let status: Record<string, unknown>;
      try {
        const runner = this.options.authRunner ?? authRunner;
        status = runner
          ? await runner(
              binary,
              [...isolated, 'auth', 'status', '--json'],
              { ...process.env, ...env },
              timeoutMs,
            )
          : (JSON.parse(
              (
                await execFileAsync(binary, [...isolated, 'auth', 'status', '--json'], {
                  env: { ...process.env, ...env },
                  timeout: timeoutMs,
                  maxBuffer: 128 * 1024,
                })
              ).stdout,
            ) as Record<string, unknown>);
      } catch {
        throw new Error(
          'Claude subscription authentication preflight failed; sign in with the selected native configuration directory',
        );
      }
      if (
        status.loggedIn !== true ||
        status.authMethod !== 'claude.ai' ||
        status.apiProvider !== 'firstParty' ||
        !['pro', 'max', 'team', 'enterprise'].includes(
          String(status.subscriptionType).toLowerCase(),
        ) ||
        !status.email ||
        !status.orgId
      )
        throw new Error(
          'Selected Claude subscription connection is not using a native subscription login; sign in before running',
        );
      accountFingerprint = hash(JSON.stringify([status.email, status.orgId]));
    }
    if (this.revision(connection) !== revision)
      throw new Error('Claude connection changed during authentication; retry explicitly');
    if (expected && expected.accountFingerprint !== accountFingerprint)
      throw new Error(
        'Claude account/workspace changed since this session started; resumption refused',
      );
    const binding: ClaudeConnectionBinding = {
      id: profile.id,
      name: profile.name,
      billingMode: profile.billingMode,
      revision,
      accountFingerprint,
      configDirectory,
      ...(profile.billingMode === 'api'
        ? {
            credentialReference: profile.credentialFile,
            workspaceId: profile.workspaceId,
            maxBudgetUsd: profile.maxBudgetUsd,
          }
        : {}),
    };
    return { binding, env, args, ...redactors(secret) };
  }
  async listModels(connection: string, timeoutMs = 20_000) {
    const profile = this.profile(connection);
    if (profile.billingMode !== 'api')
      throw new Error('Subscription models do not use API discovery');
    const key = this.apiKey(profile);
    const revision = this.revision(connection);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const models: Array<Record<string, unknown>> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 100; page++) {
        const url = new URL('https://api.anthropic.com/v1/models');
        url.searchParams.set('limit', '100');
        if (cursor) url.searchParams.set('after_id', cursor);
        const response = await (this.options.fetchFn ?? fetch)(url, {
          signal: controller.signal,
          headers: {
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            ...(profile.workspaceId ? { 'anthropic-workspace-id': profile.workspaceId } : {}),
          },
        });
        if (!response.ok) {
          const reason =
            response.status === 401 || response.status === 403
              ? 'credential or workspace access rejected'
              : response.status === 429
                ? 'rate limited; retry discovery later'
                : response.status === 400
                  ? 'workspace selection or API request rejected; check the trusted workspace ID'
                  : `HTTP ${response.status}; retry discovery later`;
          throw new ClaudeDiscoveryError(`Anthropic API ${reason}`);
        }
        const data = (await response.json()) as Record<string, unknown>;
        if (!Array.isArray(data.data) || typeof data.has_more !== 'boolean')
          throw new ClaudeDiscoveryError('Malformed Anthropic model listing');
        for (const row of data.data) {
          if (
            !row ||
            typeof row !== 'object' ||
            typeof row.id !== 'string' ||
            !row.id ||
            /\s/.test(row.id)
          )
            throw new ClaudeDiscoveryError('Malformed Anthropic model ID');
          models.push(row as Record<string, unknown>);
        }
        if (!data.has_more) {
          if (this.revision(connection) !== revision)
            throw new ClaudeDiscoveryError(
              'Claude API connection changed during discovery; refresh again',
            );
          return { models, revision, checkedAt: new Date().toISOString() };
        }
        if (typeof data.last_id !== 'string' || !data.last_id || cursors.has(data.last_id))
          throw new ClaudeDiscoveryError('Malformed Anthropic model pagination');
        cursor = data.last_id;
        cursors.add(cursor);
      }
      throw new ClaudeDiscoveryError('Anthropic model listing exceeded the page limit');
    } catch (e) {
      // Transport errors can contain secrets; do not retain their cause.
      // eslint-disable-next-line preserve-caught-error
      if (controller.signal.aborted) throw new Error('Anthropic model discovery timed out');
      if (e instanceof ClaudeDiscoveryError) throw e;
      // Fetch/custom transport errors may echo authentication headers; never retain them.
      // eslint-disable-next-line preserve-caught-error
      throw new Error('Anthropic model discovery failed; check connectivity and retry');
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Read-only native auth uses the phase supervisor so cancellation reaches its process tree. */
export function supervisedClaudeAuth(
  supervisor: ProcessSupervisor,
  cwd: string,
): NonNullable<ClaudeConnectionOptions['authRunner']> {
  return async (command, args, env, timeoutMs) => {
    const result = await supervisor.spawnProcess({
      command,
      args,
      env,
      cwd,
      timeoutMs,
      quiet: true,
      maxStderrBytes: 128 * 1024,
    });
    if (result.exitCode !== 0 || result.timedOut || result.canceled)
      throw new Error('Native authentication failed');
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
}
