import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProcessSupervisor } from './supervisor.js';
import type { ActiveProcess } from './types.js';
import {
  ClaudeConnectionRegistry,
  supervisedClaudeAuth,
  type ClaudeConnectionOptions,
} from './claudeConnections.js';
import type { DiscoveredModel } from '../db/harnessModels.js';

export const NATIVE_LIST_TIMEOUT_MS = 20_000;
const MAX_BYTES = 4 * 1024 * 1024;
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Malformed native model metadata');
  return value as Record<string, unknown>;
};
const identifier = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._:/-]*$/i.test(value))
    throw new Error('Malformed native model identifier');
  return value;
};
const levels = (value: unknown): string[] => {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || !/^[a-z][a-z0-9-]*$/.test(item))
  )
    throw new Error('Malformed native effort metadata');
  return [...new Set(value as string[])];
};
export interface NativeListing {
  models: DiscoveredModel[];
  upstreamFetchedAt?: string;
}

/** Only initialization/model-list messages; never starts a conversation or sends a prompt. */
export async function nativeModelRpc<T>(
  kind: 'claude' | 'codex',
  args: string[],
  env: NodeJS.ProcessEnv,
  exchange: (
    request: (body: Record<string, unknown>) => Promise<unknown>,
    notify: (body: Record<string, unknown>) => void,
  ) => Promise<T>,
  supervisor = new ProcessSupervisor(),
  timeoutMs = NATIVE_LIST_TIMEOUT_MS,
): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-native-models-'));
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let active: ActiveProcess | undefined;
  let buffer = '';
  let bytes = 0;
  let counter = 0;
  let failure: Error | undefined;
  const send = (body: Record<string, unknown>) => {
    if (!active?.writeStdin) throw new Error('Native model transport unavailable');
    active.writeStdin(JSON.stringify(body) + '\n');
  };
  const request = (body: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = String(++counter);
      pending.set(id, { resolve, reject });
      try {
        send(
          kind === 'claude'
            ? { type: 'control_request', request_id: id, request: body }
            : { id, ...body },
        );
      } catch {
        pending.delete(id);
        reject(new Error('Native model transport closed'));
      }
    });
  const fail = (message: string) => {
    failure = new Error(message);
    for (const entry of pending.values()) entry.reject(failure);
    pending.clear();
    active?.kill('SIGKILL');
  };
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const process = supervisor.spawnProcess({
    command: kind,
    args,
    cwd: directory,
    env,
    timeoutMs,
    stdinOpen: true,
    quiet: true,
    maxStderrBytes: MAX_BYTES,
    onSpawn: (handle) => {
      active = handle;
      start();
    },
    onStdout: (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BYTES) {
        fail('Native model listing exceeded its output limit');
        return;
      }
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        let message: Record<string, unknown>;
        try {
          message = object(JSON.parse(line));
        } catch {
          fail('Malformed native model protocol');
          return;
        }
        const response =
          kind === 'claude' ? (message.response as Record<string, unknown> | undefined) : message;
        const id = response?.[kind === 'claude' ? 'request_id' : 'id'];
        if (typeof id !== 'string' || !pending.has(id)) continue;
        const entry = pending.get(id)!;
        pending.delete(id);
        if (response?.error || response?.subtype === 'error')
          entry.reject(
            new Error('Native model listing rejected; check CLI authentication and version'),
          );
        else entry.resolve(response?.[kind === 'claude' ? 'response' : 'result']);
      }
    },
  });
  void process.then((result) => {
    start();
    fail(result.timedOut ? 'Native model listing timed out' : 'Native model transport closed');
  });
  try {
    await started;
    if (failure) throw failure;
    const result = await exchange(request, send);
    if (failure) throw failure;
    return result;
  } finally {
    active?.endStdin?.();
    if (active?.cancel)
      await active.cancel({ signal: 'SIGTERM', gracePeriodMs: 100, killProcessTree: true });
    await process;
    supervisor.destroy();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export function parseClaudeModelMetadata(
  value: unknown,
  binding: { revision: string; accountFingerprint: string },
): DiscoveredModel[] {
  const response = object(value);
  if (!Array.isArray(response.models) || !response.models.length)
    throw new Error('Claude initialization returned no model list');
  const models = new Map<string, DiscoveredModel>();
  const aliases = new Set<string>();
  for (const item of response.models) {
    const row = object(item);
    const alias = identifier(row.value);
    if (aliases.has(alias)) throw new Error('Claude initialization contains duplicate aliases');
    aliases.add(alias);
    const resolved = identifier(row.resolvedModel ?? row.value);
    const efforts = levels(row.supportedEffortLevels ?? []);
    if (row.displayName !== undefined && typeof row.displayName !== 'string')
      throw new Error('Malformed Claude display name');
    for (const model of new Set([alias, resolved]))
      models.set(model, {
        model,
        ...(typeof row.displayName === 'string' ? { displayName: row.displayName } : {}),
        efforts,
        capabilities: {
          provider: 'anthropic',
          resolvedModel: resolved,
          subscriptionBinding: binding,
        },
      });
  }
  return [...models.values()];
}

export async function readNativeClaudeModels(
  options?: ClaudeConnectionOptions,
): Promise<NativeListing> {
  const supervisor = new ProcessSupervisor();
  const started = Date.now();
  try {
    const registry = new ClaudeConnectionRegistry(options);
    const prepared = await registry.prepare(
      'subscription',
      'claude',
      10_000,
      undefined,
      supervisedClaudeAuth(supervisor, os.tmpdir()),
    );
    const binding = {
      revision: prepared.binding.revision,
      accountFingerprint: prepared.binding.accountFingerprint,
    };
    const response = await nativeModelRpc(
      'claude',
      [
        ...prepared.args,
        '--safe-mode',
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--tools',
        '',
      ],
      prepared.env,
      async (request) => request({ subtype: 'initialize' }),
      supervisor,
      Math.max(1, NATIVE_LIST_TIMEOUT_MS - (Date.now() - started)),
    );
    if (registry.revision('subscription') !== binding.revision)
      throw new Error('Claude subscription configuration changed during discovery');
    return { models: parseClaudeModelMetadata(response, binding) };
  } finally {
    supervisor.destroy();
  }
}

export function parseCodexModelMetadata(value: unknown): {
  models: DiscoveredModel[];
  cursor?: string;
} {
  const response = object(value);
  if (!Array.isArray(response.data)) throw new Error('Codex returned no model list');
  const models = response.data.map((item): DiscoveredModel => {
    const row = object(item);
    const model = identifier(row.model);
    if (
      typeof row.displayName !== 'string' ||
      typeof row.hidden !== 'boolean' ||
      !Array.isArray(row.supportedReasoningEfforts)
    )
      throw new Error('Malformed Codex model metadata');
    const efforts = levels(
      row.supportedReasoningEfforts.map((item) => object(item).reasoningEffort),
    );
    const upgrade = row.upgrade ?? (row.upgradeInfo ? object(row.upgradeInfo).model : undefined);
    return {
      model,
      displayName: row.displayName,
      efforts,
      capabilities: {
        provider: 'openai',
        hidden: row.hidden,
        ...(upgrade ? { upgradeTarget: identifier(upgrade) } : {}),
      },
    };
  });
  if (
    response.nextCursor !== null &&
    response.nextCursor !== undefined &&
    (typeof response.nextCursor !== 'string' || !response.nextCursor)
  )
    throw new Error('Malformed Codex pagination cursor');
  return { models, ...(response.nextCursor ? { cursor: response.nextCursor as string } : {}) };
}

export async function readNativeCodexModels(cachePath: string): Promise<NativeListing> {
  const models = await nativeModelRpc(
    'codex',
    ['app-server', '--listen', 'stdio://'],
    {},
    async (request, notify) => {
      await request({
        method: 'initialize',
        params: { clientInfo: { name: 'baymax-model-discovery', version: '0.1.0' } },
      });
      notify({ method: 'initialized', params: {} });
      const models: DiscoveredModel[] = [];
      const cursors = new Set<string>();
      const ids = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 100; page++) {
        const result = parseCodexModelMetadata(
          await request({
            method: 'model/list',
            params: { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) },
          }),
        );
        for (const model of result.models) {
          if (ids.has(model.model)) throw new Error('Codex model listing contains duplicate IDs');
          ids.add(model.model);
          models.push(model);
        }
        if (!result.cursor) return models;
        if (cursors.has(result.cursor)) throw new Error('Codex model pagination repeated a cursor');
        cursors.add(result.cursor);
        cursor = result.cursor;
      }
      throw new Error('Codex model pagination exceeded its limit');
    },
  );
  let upstreamFetchedAt: string | undefined;
  try {
    const cache = object(JSON.parse(await fs.readFile(cachePath, 'utf8')));
    if (typeof cache.fetched_at === 'string') upstreamFetchedAt = cache.fetched_at;
  } catch {
    /* Freshness remains unestablished. */
  }
  return { models, upstreamFetchedAt };
}
