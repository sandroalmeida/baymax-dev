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

const execFileAsync = promisify(execFile);

export const VERIFY_PROMPT = 'Reply with the single word OK.';
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
/** How much harness output a failed verification keeps. */
export const VERIFY_ERROR_LIMIT = 2048;

export interface ModelVerificationOptions {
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
    adapter = options.adapterFactory?.(stage) ?? resolveHarnessAdapter(stage, directory);
    const started = Date.now();
    const result = await adapter.execute(VERIFY_PROMPT, directory, {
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
    if (result.exitCode === 0) return { passed: true };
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
  const outcome = await runVerificationCall(stage, options);
  const store = new HarnessModelStore(db);
  store.recordVerification(stage.harness, stage.model, outcome.passed, outcome.error, stage.effort);
  return store.get(stage.harness, stage.model)!;
}
