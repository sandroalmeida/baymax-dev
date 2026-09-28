const TERMINATION_SIGNALS: Record<'SIGINT' | 'SIGTERM' | 'SIGHUP', number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

/** How long a stop may take before the process exits anyway; the exit handler still kills harnesses. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Turns SIGINT, SIGTERM and SIGHUP into a graceful daemon stop (the queue run stops, harness
 * groups are killed, the database closes) followed by exit. If the stop hangs, the process exits
 * after `timeoutMs`, and the supervisors' `exit` handler SIGKILLs any harness still running.
 */
export function stopOnTerminationSignals(
  daemon: { stop(): Promise<void> },
  target: Pick<NodeJS.Process, 'on' | 'exit'> = process,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
): void {
  let stopping = false;
  for (const [signal, code] of Object.entries(TERMINATION_SIGNALS)) {
    // Kept installed: a second signal during the stop exits at once, through the exit handler.
    target.on(signal, () => {
      if (stopping) {
        target.exit(code);
        return;
      }
      stopping = true;
      const timer = setTimeout(() => target.exit(code), timeoutMs);
      void daemon
        .stop()
        .catch(() => undefined)
        .finally(() => {
          clearTimeout(timer);
          target.exit(code);
        });
    });
  }
}
