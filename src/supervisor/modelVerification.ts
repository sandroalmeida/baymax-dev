import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { HarnessModelStore, type HarnessModelRecord } from '../db/harnessModels.js';
import type { PipelineStageConfig } from '../db/types.js';
import { resolveHarnessAdapter } from '../orchestrator/phases/refine.js';
import { harnessFailureText } from './invocation.js';
import type { HarnessAdapter } from './types.js';
import { ClaudeConnectionRegistry, type ClaudeConnectionOptions } from './claudeConnections.js';

const execFileAsync = promisify(execFile);

export const LOCAL_VERIFY_FILE = 'baymax-local-tool-verification.txt';
export const LOCAL_VERIFY_CONTENT = 'Baymax local tool verification';
export const VERIFY_PROMPT = 'Reply with the single word OK.';
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
/** How much harness output a failed verification keeps. */
export const VERIFY_ERROR_LIMIT = 2048;

export interface ModelVerificationOptions {
  claude?: ClaudeConnectionOptions;
  /** Builds the adapter for the stage; defaults to the drain's own `resolveHarnessAdapter`. */
  adapterFactory?: (stage: PipelineStageConfig) => HarnessAdapter;
  timeoutMs?: number;
}

export interface VerificationOutcome {
  passed: boolean;
  error?: string;
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > VERIFY_ERROR_LIMIT ? trimmed.slice(-VERIFY_ERROR_LIMIT) : trimmed;
}

/**
 * Runs one minimal real call through the harness with the model (and effort), in a temporary
 * directory that is removed afterwards, never in a managed repository. Passing means exit code 0.
 */
export async function runVerificationCall(
  stage: PipelineStageConfig,
  options: ModelVerificationOptions = {},
): Promise<VerificationOutcome> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-verify-'));
  let adapter: HarnessAdapter | undefined;
  try {
    // `codex exec` refuses to run outside a Git repository, as the harness smoke repository
    // (src/supervisor/smoke.ts) already accounts for; an empty repository is enough.
    await execFileAsync('git', ['init', '-q', directory]);
    // Throws UnsupportedHarnessError for a harness Baymax cannot run (callers check first).
    adapter =
      options.adapterFactory?.(stage) ??
      resolveHarnessAdapter(
        stage,
        directory,
        undefined,
        new ClaudeConnectionRegistry(options.claude),
      );
    const started = Date.now();
    const local = stage.harness === 'homelab';
    const prompt = local
      ? `Use your file tools to write ${LOCAL_VERIFY_FILE} containing exactly "${LOCAL_VERIFY_CONTENT}", then read it back. Do not use a shell. Reply OK after reading it.`
      : VERIFY_PROMPT;
    const localTools = new Set<string>();
    const toolNames = new Map<string, string>();
    const result = await adapter.execute(prompt, directory, {
      onEvent: (event) => {
        if (event.kind === 'tool_call' && event.id) toolNames.set(event.id, event.name);
        if (event.kind === 'tool_result' && event.id && !event.isError) {
          const name = toolNames.get(event.id);
          if (name && (name !== 'read' || event.output.includes(LOCAL_VERIFY_CONTENT)))
            localTools.add(name);
        }
      },
      timeoutMs,
      model: stage.model,
      reasoningEffort: stage.effort,
    });
    // Time first: a CLI stopped at the bound may still exit 0 (codex does on SIGTERM).
    const elapsed = Math.max(result.durationMs ?? 0, Date.now() - started);
    if (elapsed >= timeoutMs) {
      const bound = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
      return { passed: false, error: `Timed out after ${bound}` };
    }
    if (result.exitCode === 0) {
      if (local) {
        const content = await fs
          .readFile(path.join(directory, LOCAL_VERIFY_FILE), 'utf8')
          .catch(() => '');
        if (
          content.trim() !== LOCAL_VERIFY_CONTENT ||
          !localTools.has('read') ||
          ![...localTools].some((tool) => ['write', 'edit', 'apply_patch'].includes(tool))
        )
          return {
            passed: false,
            error:
              'Local tool verification did not write and read the expected fixture; text-only responses do not verify phase compatibility',
          };
      }
      return { passed: true };
    }
    const output = tail(harnessFailureText(result));
    return {
      passed: false,
      error: output || `${stage.harness} exited with code ${result.exitCode} and no output`,
    };
  } catch (error) {
    return { passed: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    (adapter as { dispose?: () => void } | undefined)?.dispose?.();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/** Runs the test call for a catalog model and records the result on it. */
export async function verifyCatalogModel(
  db: SqliteDatabase,
  stage: { harness: string; model: string; effort?: string },
  options?: ModelVerificationOptions,
): Promise<HarnessModelRecord> {
  const store = new HarnessModelStore(db);
  const entry = store.get(stage.harness, stage.model);
  const route = entry?.capabilities?.localRoute;
  const claudeRoute = entry?.capabilities?.claudeRoute;
  const registry = new ClaudeConnectionRegistry(options?.claude);
  if (
    claudeRoute &&
    (entry?.stale || registry.revision(claudeRoute.connectionId) !== claudeRoute.revision)
  )
    throw new Error('Claude API connection/model changed; refresh discovery first');
  if (route && entry?.stale)
    throw new Error('This route is unavailable; refresh server discovery first');
  const subscription = entry?.capabilities?.subscriptionBinding;
  const binding = claudeRoute
    ? (await registry.prepare(claudeRoute.connectionId)).binding
    : subscription
      ? (await registry.prepare()).binding
      : undefined;
  if (
    subscription &&
    (binding?.revision !== subscription.revision ||
      binding?.accountFingerprint !== subscription.accountFingerprint)
  )
    throw new Error(
      'Claude subscription account/configuration changed; refresh discovery before verification',
    );
  if (claudeRoute && binding?.revision !== claudeRoute.revision)
    throw new Error('Claude API connection changed before verification; refresh discovery');
  const execution = route
    ? {
        ...stage,
        harness: 'homelab',
        model: route.apiModel,
        parameters: { server: route.serverId, endpointUrl: route.endpointUrl },
      }
    : claudeRoute
      ? {
          ...stage,
          model: claudeRoute.apiModel,
          parameters: { connection: claudeRoute.connectionId },
          claudeConnection: binding,
        }
      : subscription
        ? { ...stage, parameters: { connection: 'subscription' }, claudeConnection: binding }
        : stage;
  const outcome = await runVerificationCall(execution, options);
  const current = store.get(stage.harness, stage.model)!;
  // A verification of an old endpoint cannot attest to a newly discovered route.
  if (
    current.stale ||
    JSON.stringify(current.capabilities) !== JSON.stringify(entry?.capabilities) ||
    JSON.stringify(current.efforts) !== JSON.stringify(entry?.efforts)
  )
    return current;
  if (claudeRoute && registry.revision(claudeRoute.connectionId) !== claudeRoute.revision)
    return current;
  if (subscription) {
    const latest = (await registry.prepare()).binding;
    if (
      latest.revision !== binding?.revision ||
      latest.accountFingerprint !== binding?.accountFingerprint
    )
      return current;
  }
  store.recordVerification(stage.harness, stage.model, outcome.passed, outcome.error, stage.effort);
  return store.get(stage.harness, stage.model)!;
}
