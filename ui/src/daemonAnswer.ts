/** The daemon answered, with an error status; its own message says why. */
export class DaemonAnswerError extends Error {}

/** What the daemon said went wrong, or the status when it said nothing readable. */
export async function daemonAnswer(response: Response): Promise<DaemonAnswerError> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return new DaemonAnswerError(body.error?.message ?? `HTTP ${response.status}`);
  } catch {
    return new DaemonAnswerError(`HTTP ${response.status}`);
  }
}

/** A failed read in words. No answer at all is a different thing from an answer that says no. */
export function describeReadFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof DaemonAnswerError
    ? `The daemon answered with an error: ${message}`
    : `The daemon is unreachable: ${message}`;
}
