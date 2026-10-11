import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { HarnessKind } from '../types/index.js';
import { cancelProcess } from './cancellation.js';
import type {
  ActiveProcess,
  CancellationOptions,
  CancellationResult,
  HarnessAdapter,
  ProcessExecutionResult,
  SupervisorOptions,
  SupervisorSpawnOptions,
} from './types.js';

/**
 * Signals the child's whole process group (it is spawned detached, so its pid is the group id),
 * falling back to the child alone when it is not a group leader or the group is gone.
 */
function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (!child.pid) return false;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      // Not a group leader (spawned with detached: false) or already exited.
    }
  }
  return child.kill(signal);
}

const TERMINATION_SIGNALS: Record<'SIGINT' | 'SIGTERM' | 'SIGHUP', number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

/**
 * Harnesses run in their own process groups, so a terminal's Ctrl-C or a service manager's
 * SIGTERM reaches only the daemon. Turning those signals into a normal exit runs the supervisors'
 * `exit` handler, which SIGKILLs every registered harness group. Installed once per process.
 */
export function exitOnTerminationSignals(target: NodeJS.Process = process): void {
  for (const [signal, code] of Object.entries(TERMINATION_SIGNALS)) {
    target.once(signal, () => target.exit(code));
  }
}

export class ProcessSupervisor extends EventEmitter {
  readonly options: SupervisorOptions;
  private activeProcesses = new Map<
    string,
    { child: ChildProcess; info: ActiveProcess; forceKillTimer?: NodeJS.Timeout; canceled: boolean }
  >();
  private cancellationRevision = 0;
  private adapters = new Map<HarnessKind, HarnessAdapter>();
  private static registeredSupervisors = new Set<ProcessSupervisor>();
  private static exitHandlerAttached = false;

  private static ensureGlobalExitHandler(): void {
    if (!ProcessSupervisor.exitHandlerAttached) {
      process.once('exit', () => {
        for (const supervisor of ProcessSupervisor.registeredSupervisors) {
          supervisor.killAll('SIGKILL');
        }
      });
      ProcessSupervisor.exitHandlerAttached = true;
    }
  }

  constructor(options?: SupervisorOptions) {
    super();
    this.options = {
      workingDirectory: options?.workingDirectory ?? process.cwd(),
      defaultTimeoutMs: options?.defaultTimeoutMs,
      autoCleanupOnExit: options?.autoCleanupOnExit ?? true,
    };

    if (this.options.autoCleanupOnExit) {
      ProcessSupervisor.registeredSupervisors.add(this);
      ProcessSupervisor.ensureGlobalExitHandler();
    }
  }

  dispose(): void {
    ProcessSupervisor.registeredSupervisors.delete(this);
    this.killAll('SIGKILL');
  }

  getAdapter(kind: HarnessKind): HarnessAdapter | undefined {
    return this.adapters.get(kind);
  }

  registerAdapter(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  getActiveProcesses(): ActiveProcess[] {
    return Array.from(this.activeProcesses.values()).map((v) => v.info);
  }

  /** Detect a batch cancellation between consecutive processes in one invocation. */
  getCancellationRevision(): number {
    return this.cancellationRevision;
  }

  getActiveProcess(id: string): ActiveProcess | undefined {
    return this.activeProcesses.get(id)?.info;
  }

  killProcess(id: string, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    const entry = this.activeProcesses.get(id);
    if (!entry || !entry.child.pid) {
      return false;
    }
    entry.canceled = true;
    return signalProcessGroup(entry.child, signal);
  }

  killAll(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.cancellationRevision++;
    for (const [id] of this.activeProcesses) {
      this.killProcess(id, signal);
    }
  }

  async cancelProcess(id: string, options?: CancellationOptions): Promise<CancellationResult> {
    const entry = this.activeProcesses.get(id);
    if (!entry || !entry.child.pid) {
      return {
        processId: id,
        pid: undefined,
        success: false,
        signalUsed: options?.signal ?? 'SIGINT',
        escalated: false,
        durationMs: 0,
      };
    }

    if (entry.forceKillTimer) {
      clearTimeout(entry.forceKillTimer);
      entry.forceKillTimer = undefined;
    }

    entry.canceled = true;

    const res = await cancelProcess(entry.child, options);
    res.processId = id;
    return res;
  }

  async cancelAll(options?: CancellationOptions): Promise<Map<string, CancellationResult>> {
    this.cancellationRevision++;
    const results = new Map<string, CancellationResult>();
    const promises: Promise<void>[] = [];

    for (const [id] of this.activeProcesses) {
      promises.push(
        this.cancelProcess(id, options).then((res) => {
          results.set(id, res);
        }),
      );
    }

    await Promise.all(promises);
    return results;
  }

  async spawnProcess(options: SupervisorSpawnOptions): Promise<ProcessExecutionResult> {
    const processId = crypto.randomUUID();
    const startTime = Date.now();
    const args = options.args ?? [];
    const cwd = options.cwd ?? this.options.workingDirectory;
    const timeoutMs = options.timeoutMs ?? this.options.defaultTimeoutMs;

    return new Promise<ProcessExecutionResult>((resolve) => {
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let timedOut = false;
      let timer: NodeJS.Timeout | null = null;
      let forceKillTimer: NodeJS.Timeout | null = null;
      let hasClosed = false;
      let stderrBytes = 0;
      let outputLimitExceeded = false;

      let child: ChildProcess;
      try {
        child = spawn(options.command, args, {
          cwd,
          env: options.env ? { ...process.env, ...options.env } : process.env,
          stdio: ['pipe', options.stdoutFileDescriptor ?? 'pipe', 'pipe'],
          // Own process group by default, so timeouts and kills reach grandchildren too.
          detached: options.detached ?? true,
        });
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        resolve({
          command: options.command,
          args,
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: errorMsg,
          durationMs: Date.now() - startTime,
          timedOut: false,
        });
        return;
      }

      const activeInfo: ActiveProcess = {
        id: processId,
        pid: child.pid,
        command: options.command,
        args,
        startedAt: startTime,
        kill: (sig = 'SIGTERM') => {
          return this.killProcess(processId, sig);
        },
        cancel: (opts) => this.cancelProcess(processId, opts),
        writeStdin: (input) =>
          child.stdin && !child.stdin.destroyed ? child.stdin.write(input) : false,
        endStdin: () => child.stdin?.end(),
      };

      const entry = {
        child,
        info: activeInfo,
        forceKillTimer: undefined as NodeJS.Timeout | undefined,
        canceled: false,
      };
      this.activeProcesses.set(processId, entry);
      child.stdin?.on('error', () => {
        /* The process close/error event owns transport failure. */
      });
      this.emit('spawn', activeInfo);
      options.onSpawn?.(activeInfo);

      // Harness CLIs read piped stdin; without input they must see end-of-file, not wait on it.
      if (options.stdin && child.stdin) {
        child.stdin.write(options.stdin);
        if (!options.stdinOpen) child.stdin.end();
      } else if (!options.stdinOpen) {
        child.stdin?.end();
      }

      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          this.emit('timeout', processId);
          signalProcessGroup(child, 'SIGTERM');

          forceKillTimer = setTimeout(() => {
            if (!hasClosed) {
              signalProcessGroup(child, 'SIGKILL');
            }
          }, 500);
          entry.forceKillTimer = forceKillTimer;
        }, timeoutMs);
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        const str = chunk.toString();
        stdoutBuffer += str;
        if (!options.quiet) {
          this.emit('stdout', str, processId);
          this.emit(`stdout:${processId}`, str);
        }
        options.onStdout?.(str);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const remaining =
          options.maxStderrBytes === undefined
            ? chunk.length
            : options.maxStderrBytes - stderrBytes;
        stderrBytes += chunk.length;
        if (options.maxStderrBytes !== undefined && stderrBytes > options.maxStderrBytes) {
          outputLimitExceeded = true;
          signalProcessGroup(child, 'SIGKILL');
        }
        const str = chunk.subarray(0, Math.max(0, remaining)).toString();
        stderrBuffer += str;
        if (!options.quiet) {
          this.emit('stderr', str, processId);
          this.emit(`stderr:${processId}`, str);
        }
        options.onStderr?.(str);
      });

      child.on('error', (err: Error) => {
        const errorText = err.message;
        if (!stderrBuffer.includes(errorText)) {
          stderrBuffer += (stderrBuffer ? '\n' : '') + errorText;
        }
        if (!options.quiet) {
          this.emit('stderr', errorText, processId);
          this.emit(`stderr:${processId}`, errorText);
        }
        options.onStderr?.(errorText);

        if (this.listenerCount('error') > 0) {
          this.emit('error', err, processId);
        }

        // When spawn fails (e.g. ENOENT), close may not fire cleanly
        if (!hasClosed) {
          hasClosed = true;
          if (timer) clearTimeout(timer);
          if (forceKillTimer) clearTimeout(forceKillTimer);
          this.activeProcesses.delete(processId);

          const durationMs = Date.now() - startTime;
          this.emit('exit', 1, null, processId, durationMs);
          this.emit(`exit:${processId}`, 1, null, durationMs);

          resolve({
            command: options.command,
            args,
            exitCode: 1,
            signal: null,
            stdout: stdoutBuffer,
            stderr: stderrBuffer,
            durationMs,
            timedOut: false,
            ...(entry.canceled ? { canceled: true } : {}),
          });
        }
      });

      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        if (hasClosed) return;
        hasClosed = true;

        if (timer) clearTimeout(timer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        this.activeProcesses.delete(processId);

        const durationMs = Date.now() - startTime;
        this.emit('exit', code, signal, processId, durationMs);
        this.emit(`exit:${processId}`, code, signal, durationMs);

        resolve({
          command: options.command,
          args,
          exitCode: code,
          signal,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
          durationMs,
          timedOut,
          ...(entry.canceled ? { canceled: true } : {}),
          ...(outputLimitExceeded ? { outputLimitExceeded: true } : {}),
        });
      });
    });
  }

  destroy(): void {
    ProcessSupervisor.registeredSupervisors.delete(this);
    this.killAll('SIGKILL');
    this.removeAllListeners();
  }
}

export function createProcessSupervisor(options: SupervisorOptions): ProcessSupervisor {
  return new ProcessSupervisor(options);
}
