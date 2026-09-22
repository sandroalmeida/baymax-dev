import { execFileSync, type ChildProcess } from 'node:child_process';
import type { CancellationOptions, CancellationResult } from './types.js';

/**
 * Check if a process is alive and receiving signals.
 */
export function isProcessAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Fallback PID discovery using `ps -A -o pid=,ppid=` when `pgrep` is unavailable.
 */
function getDescendantsViaPs(pid: number): number[] {
  try {
    const output = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });

    const parentToChildren = new Map<number, number[]>();
    const lines = output.trim().split('\n');
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2) {
        const cPid = parseInt(parts[0], 10);
        const pPid = parseInt(parts[1], 10);
        if (!isNaN(cPid) && !isNaN(pPid)) {
          const list = parentToChildren.get(pPid) ?? [];
          list.push(cPid);
          parentToChildren.set(pPid, list);
        }
      }
    }

    const descendants: number[] = [];
    const queue: number[] = [pid];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const children = parentToChildren.get(cur) ?? [];
      for (const child of children) {
        if (!descendants.includes(child)) {
          descendants.push(child);
          queue.push(child);
        }
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

/**
 * Recursively find all child and descendant process IDs of the specified PID.
 */
export function getDescendantPids(pid: number): number[] {
  if (!pid || pid <= 0) return [];
  const descendants: number[] = [];
  const queue: number[] = [pid];
  let pgrepMissing = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    try {
      const output = execFileSync('pgrep', ['-P', String(current)], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const lines = output.trim().split(/\s+/);
      for (const line of lines) {
        const childPid = parseInt(line, 10);
        if (!isNaN(childPid) && childPid > 0 && !descendants.includes(childPid)) {
          descendants.push(childPid);
          queue.push(childPid);
        }
      }
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') {
        pgrepMissing = true;
        break;
      }
      // pgrep exits with non-zero exit code if no matching children are found
    }
  }

  if (pgrepMissing) {
    return getDescendantsViaPs(pid);
  }

  return descendants;
}

/**
 * Prune a process and its child descendants by signaling the process group and
 * individual descendant PIDs (including known/pre-captured descendants even if parent died).
 */
export function killProcessTree(
  pid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  knownDescendants?: number[],
): boolean {
  if (!pid || pid <= 0) {
    return false;
  }

  const discovered = getDescendantPids(pid);
  const allDescendants = Array.from(new Set([...(knownDescendants ?? []), ...discovered]));

  let anySignaled = false;

  if (process.platform !== 'win32' && isProcessAlive(pid)) {
    try {
      process.kill(-pid, signal);
      anySignaled = true;
    } catch {
      // Process might not be the group leader
    }
  }

  for (let i = allDescendants.length - 1; i >= 0; i--) {
    const dPid = allDescendants[i];
    if (isProcessAlive(dPid)) {
      try {
        process.kill(dPid, signal);
        anySignaled = true;
      } catch {
        // Process may already have terminated
      }
    }
  }

  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, signal);
      anySignaled = true;
    } catch {
      // Ignore ESRCH
    }
  }

  return anySignaled;
}

/**
 * Two-phase process cancellation mechanism:
 * 1. Captures process hierarchy and sends initial graceful signal (default: SIGINT) to tree.
 * 2. Waits for all processes in the tree (parent + descendants) to terminate up to gracePeriodMs.
 * 3. If any process in the tree remains alive, escalates to escalationSignal (default: SIGKILL).
 */
export async function cancelProcess(
  target: ChildProcess | number,
  options?: CancellationOptions,
): Promise<CancellationResult> {
  const pid = typeof target === 'number' ? target : target.pid;
  const gracePeriodMs = options?.gracePeriodMs ?? 5000;
  const signal = options?.signal ?? 'SIGINT';
  const escalationSignal = options?.escalationSignal ?? 'SIGKILL';
  const shouldKillTree = options?.killProcessTree ?? true;

  const startTime = Date.now();

  if (!pid || !isProcessAlive(pid)) {
    return {
      pid,
      success: true,
      signalUsed: signal,
      escalated: false,
      durationMs: Date.now() - startTime,
    };
  }

  // Pre-capture all known descendants before signaling
  const trackedPids = new Set<number>();
  trackedPids.add(pid);
  if (shouldKillTree) {
    for (const d of getDescendantPids(pid)) {
      trackedPids.add(d);
    }
  }

  // Phase 1: Initial graceful signal
  if (shouldKillTree) {
    killProcessTree(pid, signal, Array.from(trackedPids));
  } else {
    try {
      process.kill(pid, signal);
    } catch {
      // Ignore
    }
  }

  const pollIntervalMs = 25;
  let remainingMs = gracePeriodMs;
  let exitedGracefully = false;

  const getAliveTrackedPids = (): number[] => {
    // Check tracked PIDs and discover any new children spawned by surviving processes
    if (shouldKillTree) {
      for (const curPid of Array.from(trackedPids)) {
        if (isProcessAlive(curPid)) {
          for (const newChild of getDescendantPids(curPid)) {
            trackedPids.add(newChild);
          }
        }
      }
    }

    const alive: number[] = [];
    for (const curPid of trackedPids) {
      if (isProcessAlive(curPid)) {
        alive.push(curPid);
      }
    }
    return alive;
  };

  while (remainingMs > 0) {
    const alive = getAliveTrackedPids();
    if (alive.length === 0) {
      exitedGracefully = true;
      break;
    }
    const sleepMs = Math.min(pollIntervalMs, remainingMs);
    await new Promise((r) => setTimeout(r, sleepMs));
    remainingMs -= sleepMs;
  }

  if (exitedGracefully || getAliveTrackedPids().length === 0) {
    return {
      pid,
      success: true,
      signalUsed: signal,
      escalated: false,
      durationMs: Date.now() - startTime,
    };
  }

  // Phase 2: Escalate to fallback signal for all surviving processes
  const survivingPids = getAliveTrackedPids();
  if (shouldKillTree) {
    killProcessTree(pid, escalationSignal, survivingPids);
  } else {
    try {
      process.kill(pid, escalationSignal);
    } catch {
      // Ignore
    }
  }

  let killWaitRemaining = 1000;
  while (killWaitRemaining > 0) {
    if (getAliveTrackedPids().length === 0) {
      break;
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    killWaitRemaining -= pollIntervalMs;
  }

  const remainingAlive = getAliveTrackedPids();
  const allDead = remainingAlive.length === 0;

  return {
    pid,
    success: allDead,
    signalUsed: escalationSignal,
    escalated: true,
    durationMs: Date.now() - startTime,
  };
}
