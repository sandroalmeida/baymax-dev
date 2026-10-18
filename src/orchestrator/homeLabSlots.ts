/** Thrown to a phase whose wait for a slot was cancelled by an abort or a daemon stop. */
export class SlotWaitCancelledError extends Error {
  constructor(key: string) {
    super(`The wait for a slot on home-lab server "${key}" was cancelled`);
    this.name = 'SlotWaitCancelledError';
  }
}

interface Waiter {
  limit: number;
  /** Hands the waiter a slot already counted as in use, so no one else can take it meanwhile. */
  grant: (release: () => void) => void;
}

/**
 * The phases each home-lab server runs at once, shared by every run of the daemon. A phase that
 * finds no free slot waits behind the phases that asked before it, first come first served.
 */
export class HomeLabSlots {
  private readonly inUse = new Map<string, number>();
  private readonly waiting = new Map<string, Waiter[]>();

  /** Phases holding a slot of this server now. */
  busy(key: string): number {
    return this.inUse.get(key) ?? 0;
  }

  /**
   * Resolves, once a slot of `key` is free, to the function that gives it back. `onWait` is called
   * when the phase has to wait. A cancelled `signal` ends the wait with `SlotWaitCancelledError`.
   */
  async acquire(
    key: string,
    limit: number,
    options: { signal?: AbortSignal; onWait?: (busy: number, limit: number) => void } = {},
  ): Promise<() => void> {
    const { signal, onWait } = options;
    if (signal?.aborted) throw new SlotWaitCancelledError(key);
    const queue = this.waiting.get(key) ?? [];
    if (queue.length === 0 && this.busy(key) < limit) return this.take(key);
    onWait?.(this.busy(key), limit);
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        limit,
        grant: (release) => {
          signal?.removeEventListener('abort', cancel);
          resolve(release);
        },
      };
      const cancel = () => {
        const current = this.waiting.get(key) ?? [];
        const index = current.indexOf(waiter);
        if (index >= 0) current.splice(index, 1);
        if (current.length === 0) this.waiting.delete(key);
        reject(new SlotWaitCancelledError(key));
        // The phase behind this one may fit now.
        this.wake(key);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      queue.push(waiter);
      this.waiting.set(key, queue);
    });
  }

  private take(key: string): () => void {
    this.inUse.set(key, this.busy(key) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.busy(key) - 1;
      if (left > 0) this.inUse.set(key, left);
      else this.inUse.delete(key);
      this.wake(key);
    };
  }

  /** Grants the waiters of `key` slots, in order, while one is free for the first of them. */
  private wake(key: string): void {
    const queue = this.waiting.get(key);
    while (queue && queue.length > 0 && this.busy(key) < queue[0]!.limit) {
      const first = queue.shift()!;
      first.grant(this.take(key));
    }
    if (queue?.length === 0) this.waiting.delete(key);
  }
}
