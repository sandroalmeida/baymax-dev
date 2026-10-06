import type { HarnessExecutionResult, HarnessInvocation, ProcessExecutionResult } from './types.js';

export const REDACTED_ENV_VALUE = '[redacted]';

/** Variables whose value is a credential (e.g. OPENAI_API_KEY); recorded by name only. */
const SECRET_ENV_NAME = /(_KEY|_TOKEN|_SECRET|PASSWORD)$/i;

/**
 * Describes the process an adapter is about to spawn. `addedEnv` is what the adapter itself sets,
 * never the inherited environment, and credentials in it are redacted.
 */
export function describeInvocation(
  command: string,
  args: string[],
  cwd: string,
  addedEnv: NodeJS.ProcessEnv | undefined,
): HarnessInvocation {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(addedEnv ?? {})) {
    if (value === undefined) continue;
    env[name] = SECRET_ENV_NAME.test(name) ? REDACTED_ENV_VALUE : value;
  }
  return { command, args: [...args], cwd, env };
}

/** Maps the supervisor's result to an adapter's, keeping how the process really ended. */
export function toHarnessResult(result: ProcessExecutionResult): HarnessExecutionResult {
  return {
    exitCode: result.exitCode ?? (result.timedOut ? 124 : 1),
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    signal: result.signal,
    processExitCode: result.exitCode,
  };
}
