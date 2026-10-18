/**
 * What a harness prints when its account has reached a usage limit. The exact wording differs by
 * CLI and is not recorded in this repository, so these are a starting set: extend them here.
 */
export const USAGE_LIMIT_PATTERNS: readonly RegExp[] = [
  /usage limit/i,
  /limit reached/i,
  /rate[\s-]?limit(?:ed)?/i,
  /quota/i,
];

/** The first line of a failed run's text that names a usage limit, or null when none does. */
export function usageLimitText(failure: string): string | null {
  for (const line of failure.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed))) return trimmed;
  }
  return null;
}

/** The halt message of a run that stopped on a usage limit. */
export function usageLimitMessage(harness: string | undefined, line: string): string {
  return `The ${harness ?? 'harness'} account reached a usage limit: ${line}`;
}

/**
 * How a harness process that exited non-zero halts: on the usage limit its text names, or as a
 * failed execution with `failedMessage`. A time-out is decided before this and never reaches it.
 */
export function failedExitHalt(
  failure: string,
  harness: string | undefined,
  failedMessage: string,
): { haltReason: 'USAGE_LIMIT_REACHED' | 'HARNESS_EXECUTION_FAILED'; error: string } {
  const line = usageLimitText(failure);
  return line
    ? { haltReason: 'USAGE_LIMIT_REACHED', error: usageLimitMessage(harness, line) }
    : { haltReason: 'HARNESS_EXECUTION_FAILED', error: failedMessage };
}
