import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createProcessSupervisor,
  ProcessSupervisor,
  SUPERVISOR_SUBSYSTEM,
  type HarnessAdapter,
} from '../src/supervisor/index.js';

describe('ProcessSupervisor Lifecycle & Execution', () => {
  let supervisor: ProcessSupervisor;

  beforeEach(() => {
    supervisor = new ProcessSupervisor({ autoCleanupOnExit: false });
  });

  afterEach(() => {
    supervisor.destroy();
  });

  it('exposes subsystem constant and factory function', () => {
    expect(SUPERVISOR_SUBSYSTEM).toBe('supervisor');
    const sup = createProcessSupervisor({ workingDirectory: '/tmp' });
    expect(sup.options.workingDirectory).toBe('/tmp');
    expect(sup.getAdapter('claude')).toBeUndefined();
    sup.destroy();
  });

  it('spawns a command, captures stdout in real-time, and returns execution result', async () => {
    const stdoutChunks: string[] = [];
    const exitEvents: Array<{ code: number | null; signal: string | null }> = [];

    supervisor.on('stdout', (chunk) => {
      stdoutChunks.push(chunk);
    });

    supervisor.on('exit', (code, signal) => {
      exitEvents.push({ code, signal });
    });

    const result = await supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'console.log("hello from supervisor")'],
    });

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout.trim()).toBe('hello from supervisor');
    expect(result.stderr).toBe('');
    expect(result.timedOut).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    expect(stdoutChunks.join('').trim()).toBe('hello from supervisor');
    expect(exitEvents.length).toBe(1);
    expect(exitEvents[0].code).toBe(0);
  });

  it('captures stderr in real-time and in execution result', async () => {
    const stderrChunks: string[] = [];

    supervisor.on('stderr', (chunk) => {
      stderrChunks.push(chunk);
    });

    const result = await supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'console.error("warning from stderr")'],
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr.trim()).toBe('warning from stderr');
    expect(stderrChunks.join('').trim()).toBe('warning from stderr');
  });

  it('resolves non-zero exit codes cleanly without unhandled rejection', async () => {
    const result = await supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'process.exit(42)'],
    });

    expect(result.exitCode).toBe(42);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
  });

  it('pipes stdin into child process', async () => {
    const result = await supervisor.spawnProcess({
      command: process.execPath,
      args: [
        '-e',
        'process.stdin.setEncoding("utf8"); process.stdin.on("data", d => process.stdout.write("echo:" + d));',
      ],
      stdin: 'ping message\n',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('echo:ping message');
  });

  it('enforces execution timeout and terminates timed-out process', async () => {
    let timeoutFired = false;
    supervisor.on('timeout', () => {
      timeoutFired = true;
    });

    const result = await supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 150,
    });

    expect(timeoutFired).toBe(true);
    expect(result.timedOut).toBe(true);
  });

  it('tracks active processes in registry and allows individual and batch killing', async () => {
    let spawnedId: string | null = null;
    supervisor.on('spawn', (info) => {
      spawnedId = info.id;
    });

    const promise = supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    });

    // Wait brief tick for process to spawn
    await new Promise((r) => setTimeout(r, 50));

    expect(spawnedId).not.toBeNull();
    const active = supervisor.getActiveProcesses();
    expect(active.length).toBe(1);
    expect(active[0].id).toBe(spawnedId);

    const found = supervisor.getActiveProcess(spawnedId!);
    expect(found?.id).toBe(spawnedId);

    // Kill process
    const killed = supervisor.killProcess(spawnedId!, 'SIGTERM');
    expect(killed).toBe(true);

    const result = await promise;
    expect(result.signal).toMatch(/SIGTERM|SIGKILL/);
    expect(supervisor.getActiveProcesses().length).toBe(0);
  });

  it('allows signal escalation and multiple signals to active process', async () => {
    let spawnedId: string | null = null;
    supervisor.on('spawn', (info) => {
      spawnedId = info.id;
    });

    // The child says when its SIGTERM handler is installed: a signal sent before that would end
    // the process by its default action, and the SIGKILL below would find nothing to kill.
    let output = '';
    const handlerReady = new Promise<void>((resolve) => {
      const onStdout = (chunk: string) => {
        output += chunk;
        if (output.includes('sigterm-handler-ready')) {
          supervisor.off('stdout', onStdout);
          resolve();
        }
      };
      supervisor.on('stdout', onStdout);
    });

    const promise = supervisor.spawnProcess({
      command: process.execPath,
      args: [
        '-e',
        'process.on("SIGTERM", () => {}); console.log("sigterm-handler-ready"); setInterval(() => {}, 1000)',
      ],
    });

    await handlerReady;
    expect(spawnedId).not.toBeNull();

    // Send SIGTERM (ignored by child)
    const sigtermSent = supervisor.killProcess(spawnedId!, 'SIGTERM');
    expect(sigtermSent).toBe(true);

    // Escalate to SIGKILL (must not be blocked by child.killed)
    const sigkillSent = supervisor.killProcess(spawnedId!, 'SIGKILL');
    expect(sigkillSent).toBe(true);

    const result = await promise;
    expect(result.signal).toBe('SIGKILL');
    expect(supervisor.getActiveProcesses().length).toBe(0);
  }, 15_000);

  it('manages harness adapter registration and retrieval', () => {
    const dummyAdapter: HarnessAdapter = {
      kind: 'claude',
      name: 'Claude Code Adapter',
      async execute(prompt: string, _cwd: string) {
        return {
          exitCode: 0,
          stdout: `Response to: ${prompt}`,
          stderr: '',
          durationMs: 10,
        };
      },
    };

    expect(supervisor.getAdapter('claude')).toBeUndefined();
    supervisor.registerAdapter(dummyAdapter);
    expect(supervisor.getAdapter('claude')).toBe(dummyAdapter);
  });

  it('handles non-existent binary cleanly without throwing uncaught exception', async () => {
    const result = await supervisor.spawnProcess({
      command: 'non_existent_binary_xyz_123',
      args: ['--help'],
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('non_existent_binary_xyz_123');
  });
});
