/**
 * The sandbox a pipeline stage may set for its harness, and the CLI flag that carries it. This is
 * the only list: the routes, the pipeline store, the adapters, the preflight and the editor read
 * it. A value is one of these exact strings or nothing; it is never free-form arguments.
 *
 * Read from `codex exec --help`, `claude --help`, and `agy --help` (CLI 1.3.1).
 * OpenCode and home-lab have no verified flag, so they accept no value.
 */
export const SANDBOX_SETTINGS = {
  claude: {
    flag: '--permission-mode',
    modes: ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'],
  },
  codex: {
    flag: '--sandbox',
    modes: ['read-only', 'workspace-write', 'danger-full-access'],
  },
  agy: { flag: '--sandbox', modes: ['sandbox', 'accept-edits', 'plan'] },
} as const;

export type SandboxHarness = keyof typeof SANDBOX_SETTINGS;

/** The modes that let the agent run without a sandbox on the daemon host. */
export const UNSANDBOXED_MODES: readonly string[] = ['danger-full-access', 'bypassPermissions'];

/** The harness whose list applies to a stage's harness name, or null when it has none. */
export function sandboxHarness(harness: string): SandboxHarness | null {
  const name = harness.trim().toLowerCase();
  if (name === 'claude' || name === 'claude-code') return 'claude';
  if (name === 'codex') return 'codex';
  if (name === 'agy') return 'agy';
  return null;
}

/** The modes a stage on this harness may set; empty when the harness accepts none. */
export function sandboxModes(harness: string): readonly string[] {
  const key = sandboxHarness(harness);
  return key ? SANDBOX_SETTINGS[key].modes : [];
}

/** The CLI flag that carries the mode for this harness, or null when it has none. */
export function sandboxFlag(harness: string): string | null {
  const key = sandboxHarness(harness);
  return key ? SANDBOX_SETTINGS[key].flag : null;
}

/** Why `mode` cannot be set on a stage that runs `harness`, or null when it can. */
export function sandboxProblem(harness: string, mode: unknown): string | null {
  if (mode === undefined || mode === null) return null;
  const modes = sandboxModes(harness);
  if (modes.length === 0) {
    return `harness "${harness}" accepts no sandbox setting`;
  }
  if (typeof mode !== 'string' || !modes.includes(mode)) {
    return `sandbox "${String(mode)}" is not valid for harness "${harness}" (allowed: ${modes.join(', ')})`;
  }
  return null;
}

/** A stage holds a sandbox value its harness does not list; it must never reach a command line. */
export class InvalidStageSandboxError extends Error {}

/**
 * The arguments that carry a stage's sandbox to its CLI: none when unset, the flag and the value
 * when set (Antigravity uses a boolean flag). Throws for a value the harness does not list.
 */
export function sandboxArgs(harness: string, mode: string | undefined | null): string[] {
  if (mode === undefined || mode === null || mode === '') return [];
  const problem = sandboxProblem(harness, mode);
  if (problem) throw new InvalidStageSandboxError(`Invalid pipeline stage sandbox: ${problem}`);
  if (sandboxHarness(harness) === 'agy') {
    return mode === 'sandbox' ? ['--sandbox'] : ['--mode', mode];
  }
  return [sandboxFlag(harness)!, mode];
}
