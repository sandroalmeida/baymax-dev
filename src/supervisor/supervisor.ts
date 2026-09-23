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

export class ProcessSupervisor extends EventEmitter {
  readonly options: SupervisorOptions;
  private activeProcesses = new Map<
    string,
    { child: ChildProcess; info: ActiveProcess; forceKillTimer?: NodeJS.Timeout }
  >();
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

  getActiveProcess(id: string): ActiveProcess | undefined {
    return this.activeProcesses.get(id)?.info;
  }

  killProcess(id: string, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    const entry = this.activeProcesses.get(id);
    if (!entry || !entry.child.pid) {
      return false;
    }
    return entry.child.kill(signal);
  }

  killAll(signal: NodeJS.Signals = 'SIGTERM'): void {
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

    const res = await cancelProcess(entry.child, options);
    res.processId = id;
    return res;
  }

  async cancelAll(options?: CancellationOptions): Promise<Map<string, CancellationResult>> {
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

      let child: ChildProcess;
      try {
        child = spawn(options.command, args, {
          cwd,
          env: options.env ? { ...process.env, ...options.env } : process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: options.detached,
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
          if (!child.pid) return false;
          return child.kill(sig);
        },
        cancel: (opts) => this.cancelProcess(processId, opts),
      };

      const entry = {
        child,
        info: activeInfo,
        forceKillTimer: undefined as NodeJS.Timeout | undefined,
      };
      this.activeProcesses.set(processId, entry);
      this.emit('spawn', activeInfo);

      if (options.stdin && child.stdin) {
        child.stdin.write(options.stdin);
        child.stdin.end();
      }

      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          this.emit('timeout', processId);
          child.kill('SIGTERM');

          forceKillTimer = setTimeout(() => {
            if (!hasClosed) {
              child.kill('SIGKILL');
            }
          }, 500);
          entry.forceKillTimer = forceKillTimer;
        }, timeoutMs);
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        const str = chunk.toString();
        stdoutBuffer += str;
        this.emit('stdout', str, processId);
        this.emit(`stdout:${processId}`, str);
        options.onStdout?.(str);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const str = chunk.toString();
        stderrBuffer += str;
        this.emit('stderr', str, processId);
        this.emit(`stderr:${processId}`, str);
        options.onStderr?.(str);
      });

      child.on('error', (err: Error) => {
        const errorText = err.message;
        if (!stderrBuffer.includes(errorText)) {
          stderrBuffer += (stderrBuffer ? '\n' : '') + errorText;
        }
        this.emit('stderr', errorText, processId);
        this.emit(`stderr:${processId}`, errorText);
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
