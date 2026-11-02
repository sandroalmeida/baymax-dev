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

/**
 * The modes in which a headless run can write the working directory. Every phase writes: refine
 * the report, implement the code and the writeup, review its verdict into both, rework its fixes
 * and replies. A stage on one of these harnesses with any other mode, or with none, cannot finish
 * its phase, so a queue run refuses to start or resume on it and the pipeline editor warns.
 *
 * - Claude: a phase never sees the owner's settings, so their `permissions.defaultMode` does not
 *   apply: subscription phases run with `--setting-sources ''`, API phases with `--bare` and a
 *   configuration directory of their own. With no mode, and in `manual` and `dontAsk`, every edit
 *   and most shell commands wait for an approval a headless run refuses; `plan` writes nothing.
 * - Codex: `codex exec` with no `--sandbox` runs read-only unless `sandbox_mode` is set in the
 *   Codex configuration. Baymax does not read that file (nor its profiles, nor `CODEX_HOME`) to
 *   guess: the stage names its mode, and the execution records it.
 * - Antigravity: a print-mode run with no `--mode` waits for an approval before an edit and is
 *   refused (a queue probe on CLI 1.3.3 halted this way); `--sandbox` restricts the terminal and
 *   leaves that as it is.
 * - OpenCode and home-lab stages take no mode, and need none: the default build agent of
 *   `opencode run` allows every tool in the project (`opencode debug agent build`, 1.18.35) and
 *   asks only outside it.
 */
export const WRITING_MODES: Record<SandboxHarness, readonly string[]> = {
  claude: ['auto', 'acceptEdits', 'bypassPermissions'],
  codex: ['workspace-write', 'danger-full-access'],
  agy: ['accept-edits'],
};

/**
 * The writing modes a stage is told to pick: only sandboxed ones. Baymax never picks a mode for a
 * stage itself, and never suggests one of `UNSANDBOXED_MODES`. Claude's `acceptEdits` lets edits
 * through but still refuses most shell commands (tests, git), so `auto` comes first.
 */
export const SUGGESTED_WRITING_MODES: Record<SandboxHarness, readonly string[]> = {
  claude: ['auto', 'acceptEdits'],
  codex: ['workspace-write'],
  agy: ['accept-edits'],
};

/**
 * Whether a stage on this harness, with this mode, can write in a headless run. A harness that
 * takes no mode is not checked (see `WRITING_MODES`), so it can. Neither is a mode the harness
 * does not list: `sandboxArgs` refuses that one before any process starts.
 */
export function stageCanWrite(harness: string, mode: string | undefined | null): boolean {
  const key = sandboxHarness(harness);
  if (!key) return true;
  if (mode === undefined || mode === null || mode === '') return false;
  return (
    !(SANDBOX_SETTINGS[key].modes as readonly string[]).includes(mode) ||
    WRITING_MODES[key].includes(mode)
  );
}

/**
 * Whether a stage may hold the browser endpoint (`browserEndpoint`): Chrome started by the daemon
 * outside the agent's sandbox, for a stage whose sandbox stops every browser at launch. That is a
 * Codex stage on `workspace-write`. Any other mode has no use for it: `danger-full-access` can
 * launch a browser itself, and a stage that cannot write cannot finish its review.
 */
export function stageCanUseBrowserEndpoint(harness: string, mode: string | undefined | null) {
  return sandboxHarness(harness) === 'codex' && mode === 'workspace-write';
}

/** Why `stageName` cannot hold the browser endpoint on this harness and mode, or null when it can. */
export function browserEndpointProblem(
  stageName: string,
  harness: string,
  mode: string | undefined | null,
): string | null {
  if (stageName !== 'review') return 'only the review stage can use the browser endpoint';
  if (stageCanUseBrowserEndpoint(harness, mode)) return null;
  return `the browser endpoint needs a codex stage on workspace-write, not ${harness} on ${mode || 'no mode'}`;
}

/** The modes to suggest for a stage on this harness, as `a or b`; empty when it takes none. */
export function suggestedWritingModes(harness: string): string {
  const key = sandboxHarness(harness);
  return key ? SUGGESTED_WRITING_MODES[key].join(' or ') : '';
}
