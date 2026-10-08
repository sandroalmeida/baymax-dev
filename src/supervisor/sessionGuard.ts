import type { HarnessEvent } from './events.js';
import type { ActiveProcess, HarnessExecutionResult } from './types.js';

/**
 * Watches a run that is to continue a session. The first session ID the process reports must be
 * the one it was given: when it is another, the process is stopped at once, so an answer never
 * goes on in a session that lacks the context. A guard given no session watches nothing.
 */
export class ResumedSessionGuard {
  private process: ActiveProcess | undefined;
  private reported: string | undefined;

  constructor(private readonly expected: string | undefined) {}

  /** The process the guard stops; given once it has started. */
  attach(process: ActiveProcess): void {
    this.process = process;
    if (this.answeredByAnother) this.stop();
  }

  /** Every event of the run, in order; only the first session event is judged. */
  observe(event: HarnessEvent): void {
    if (!this.expected || this.reported !== undefined || event.kind !== 'session') return;
    this.reported = event.sessionId;
    if (this.answeredByAnother) this.stop();
  }

  /**
   * What the run's result says about the session. A run that exited 0 and named no session
   * cannot be shown to be the same session, so it is lost too; one that failed without naming a
   * session is a failed run, and says nothing here.
   */
  result(exitCode: number): HarnessExecutionResult['sessionLost'] {
    if (!this.expected) return undefined;
    if (this.answeredByAnother) return { expected: this.expected, reported: this.reported! };
    if (this.reported === undefined && exitCode === 0) {
      return { expected: this.expected, reported: null };
    }
    return undefined;
  }

  private get answeredByAnother(): boolean {
    return this.reported !== undefined && this.reported !== this.expected;
  }

  private stop(): void {
    if (!this.process) return;
    if (this.process.cancel) {
      void this.process.cancel({ signal: 'SIGTERM', gracePeriodMs: 2_000 });
    } else {
      this.process.kill('SIGTERM');
    }
  }
}
