import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DiscoveredModel, ModelCapabilities } from '../db/harnessModels.js';
import { ProcessSupervisor } from './supervisor.js';
import type { ActiveProcess, ProcessExecutionResult } from './types.js';

export const OPENCODE_LIST_TIMEOUT_MS = 10_000;
export const OPENCODE_LIST_MAX_BYTES = 4 * 1024 * 1024;
export interface OpenCodeModelRunOptions {
  supervisor?: ProcessSupervisor;
  /** Remaining execution budget; standalone discovery retains its own ten-second bound. */
  timeoutMs?: number;
}
export type OpenCodeModelRunner = (
  binary: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  options?: OpenCodeModelRunOptions,
) => Promise<string>;

/** Carries termination metadata without exposing native provider output or credentials. */
export class OpenCodeModelRunError extends Error {
  readonly result: ProcessExecutionResult;
  constructor(
    message: string,
    result: ProcessExecutionResult,
    readonly phaseTimedOut = false,
  ) {
    super(message);
    this.result = { ...result, stdout: '', stderr: message };
  }
}

export const defaultOpenCodeModelRunner: OpenCodeModelRunner = async (
  binary,
  args,
  cwd,
  env,
  options,
) => {
  // OpenCode 1.18.35 can exit before its pipe buffer drains. A private file descriptor
  // gives its native model listing synchronous output without accepting truncated metadata.
  const directory = mkdtempSync(path.join(tmpdir(), 'baymax-opencode-models-'));
  const output = path.join(directory, 'models.txt');
  const descriptor = openSync(output, 'w', 0o600);
  const supervisor = options?.supervisor ?? new ProcessSupervisor();
  let active: ActiveProcess | undefined;
  let failure: string | undefined;
  const bound = setInterval(() => {
    if (statSync(output).size > OPENCODE_LIST_MAX_BYTES) {
      failure = 'OpenCode model listing exceeded its output limit';
      active?.kill('SIGKILL');
    }
  }, 25);
  try {
    const result = await supervisor.spawnProcess({
      command: binary,
      args,
      cwd,
      env,
      timeoutMs: Math.min(options?.timeoutMs ?? OPENCODE_LIST_TIMEOUT_MS, OPENCODE_LIST_TIMEOUT_MS),
      stdoutFileDescriptor: descriptor,
      maxStderrBytes: OPENCODE_LIST_MAX_BYTES,
      quiet: true,
      onSpawn: (process) => {
        active = process;
      },
    });
    if (statSync(output).size > OPENCODE_LIST_MAX_BYTES)
      failure = 'OpenCode model listing exceeded its output limit';
    if (result.outputLimitExceeded)
      failure = 'OpenCode model listing exceeded its error output limit';
    if (failure || result.timedOut || result.canceled || result.exitCode !== 0) {
      const message =
        failure ??
        (result.timedOut
          ? 'OpenCode model listing timed out'
          : result.canceled
            ? 'OpenCode model listing canceled'
            : `OpenCode model listing exited ${result.exitCode}`);
      throw new OpenCodeModelRunError(
        message,
        // An output-bound kill is a listing failure, rather than a user cancellation.
        failure ? { ...result, canceled: false } : result,
        result.timedOut &&
          options?.timeoutMs !== undefined &&
          options.timeoutMs <= OPENCODE_LIST_TIMEOUT_MS,
      );
    }
    return readFileSync(output, 'utf8');
  } finally {
    clearInterval(bound);
    if (!options?.supervisor) supervisor.destroy();
    closeSync(descriptor);
    rmSync(directory, { recursive: true, force: true });
  }
};

export function openCodeModelProblem(model: string): string | null {
  return /^[a-z0-9][a-z0-9._-]*\/[^\s]+$/i.test(model)
    ? null
    : 'OpenCode requires an explicit provider/model identifier (for example openrouter/qwen/qwen3.7-flash)';
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const number = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The installed CLI prints each qualified ID followed by a multiline JSON metadata object. */
export function parseOpenCodeModels(listing: string): DiscoveredModel[] {
  // CLI terminal decoration is not part of the provider/model protocol.
  // eslint-disable-next-line no-control-regex
  const lines = listing.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const model = lines[i]!.trim();
    if (!model) continue;
    if (openCodeModelProblem(model) || seen.has(model))
      throw new Error('OpenCode returned an invalid or duplicate model identifier');
    // JSON.parse decides where the metadata ends; braces inside strings cannot terminate it.
    let json = '';
    let meta: Record<string, unknown> | undefined;
    while (++i < lines.length) {
      json += `${lines[i]}\n`;
      try {
        meta = record(JSON.parse(json));
        break;
      } catch {
        /* More lines may follow. */
      }
    }
    const provider = model.slice(0, model.indexOf('/'));
    const id = model.slice(model.indexOf('/') + 1);
    if (!meta || meta.providerID !== provider || meta.id !== id || typeof meta.name !== 'string')
      throw new Error(`OpenCode returned malformed metadata for ${model}`);
    const limits = record(meta.limit);
    const price = record(meta.cost);
    const cache = record(price.cache);
    const capabilities: ModelCapabilities = {
      provider,
      ...(typeof meta.family === 'string' ? { family: meta.family } : {}),
      ...(typeof meta.release_date === 'string' ? { releaseDate: meta.release_date } : {}),
      ...(typeof record(meta.capabilities).toolcall === 'boolean'
        ? { toolCall: record(meta.capabilities).toolcall as boolean }
        : {}),
      ...(number(limits.context) === undefined ? {} : { contextLimit: number(limits.context) }),
      ...(number(limits.output) === undefined ? {} : { outputLimit: number(limits.output) }),
      prices: {
        ...(number(price.input) === undefined ? {} : { input: number(price.input) }),
        ...(number(price.output) === undefined ? {} : { output: number(price.output) }),
        ...(number(cache.read) === undefined ? {} : { cacheRead: number(cache.read) }),
        ...(number(cache.write) === undefined ? {} : { cacheWrite: number(cache.write) }),
      },
    };
    const efforts = Object.keys(record(meta.variants)).filter(
      (key) => record(record(meta.variants)[key]).disabled !== true,
    );
    models.push({ model, displayName: meta.name, efforts, capabilities });
    seen.add(model);
  }
  if (!models.length)
    throw new Error(
      'OpenCode returned no configured provider models; configure a provider with opencode auth login or its documented environment key',
    );
  return models;
}

export function openCodeSettingProblem(model: DiscoveredModel, effort?: string): string | null {
  if (model.capabilities?.toolCall === false)
    return `${model.model} does not support the tool calls required by a Baymax phase`;
  if (effort && !model.efforts?.includes(effort))
    return `${model.model} does not support variant "${effort}"; supported variants: ${model.efforts?.join(', ') || 'CLI default only'}`;
  return null;
}
