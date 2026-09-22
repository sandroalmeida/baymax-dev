import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isProcessAlive,
  ProcessSupervisor,
  type ProcessExecutionResult,
} from '../src/supervisor/index.js';

describe('Process Lifecycle Traps & Stream Interleaving', () => {
  let tmpDir: string;
  let supervisor: ProcessSupervisor;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-traps-test-'));
    supervisor = new ProcessSupervisor({
      workingDirectory: tmpDir,
      autoCleanupOnExit: false,
    });
  });

  afterEach(() => {
    supervisor.destroy();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  function createExecutableScript(filename: string, code: string): string {
    const scriptPath = path.join(tmpDir, filename);
    const content = `#!/usr/bin/env node\n${code}`;
    fs.writeFileSync(scriptPath, content, { mode: 0o755 });
    return scriptPath;
  }

  describe('Stdout and Stderr Chunk Streaming & Interleaving', () => {
    it('aggregates multi-chunk interleaved stdout and stderr streams in real-time', async () => {
      const script = createExecutableScript(
        'streamer.js',
        `
        process.stdout.write('chunk-1\\n');
        setTimeout(() => {
          process.stderr.write('err-chunk-1\\n');
          setTimeout(() => {
            process.stdout.write('chunk-2\\n');
            setTimeout(() => {
              process.stderr.write('err-chunk-2\\n');
              process.exit(0);
            }, 30);
          }, 30);
        }, 30);
      `,
      );

      const stdoutEvents: string[] = [];
      const stderrEvents: string[] = [];
      const callbackStdout: string[] = [];
      const callbackStderr: string[] = [];

      supervisor.on('stdout', (chunk) => stdoutEvents.push(chunk));
      supervisor.on('stderr', (chunk) => stderrEvents.push(chunk));

      const result = await supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
        onStdout: (c) => callbackStdout.push(c),
        onStderr: (c) => callbackStderr.push(c),
      });

      expect(result.exitCode).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.stdout).toContain('chunk-1\n');
      expect(result.stdout).toContain('chunk-2\n');
      expect(result.stderr).toContain('err-chunk-1\n');
      expect(result.stderr).toContain('err-chunk-2\n');

      expect(stdoutEvents.join('')).toBe(result.stdout);
      expect(stderrEvents.join('')).toBe(result.stderr);
      expect(callbackStdout.join('')).toBe(result.stdout);
      expect(callbackStderr.join('')).toBe(result.stderr);
    });

    it('emits targeted process-specific events for multiplexed streams', async () => {
      const script = createExecutableScript(
        'targeted.js',
        `
        process.stdout.write('targeted-out');
        process.stderr.write('targeted-err');
        process.exit(0);
      `,
      );

      let targetStdout = '';
      let targetStderr = '';
      let targetExitCode: number | null = null;

      supervisor.once('spawn', (active) => {
        supervisor.on(`stdout:${active.id}`, (chunk) => {
          targetStdout += chunk;
        });
        supervisor.on(`stderr:${active.id}`, (chunk) => {
          targetStderr += chunk;
        });
        supervisor.on(`exit:${active.id}`, (code) => {
          targetExitCode = code;
        });
      });

      const result = await supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
      });

      expect(result.exitCode).toBe(0);
      expect(targetStdout).toBe('targeted-out');
      expect(targetStderr).toBe('targeted-err');
      expect(targetExitCode).toBe(0);
    });
  });

  describe('Non-Zero Exit Code Traps', () => {
    const exitCodes = [1, 42, 127, 255];

    for (const code of exitCodes) {
      it(`captures exit code ${code} without uncaught exception`, async () => {
        const script = createExecutableScript(
          `exit-${code}.js`,
          `
          process.stderr.write('error message for exit code ${code}\\n');
          process.exit(${code});
        `,
        );

        const result: ProcessExecutionResult = await supervisor.spawnProcess({
          command: process.execPath,
          args: [script],
        });

        expect(result.exitCode).toBe(code);
        expect(result.signal).toBeNull();
        expect(result.timedOut).toBe(false);
        expect(result.stderr).toContain(`error message for exit code ${code}`);
      });
    }
  });

  describe('Execution Timeout Traps', () => {
    it('fires timeout event, kills unresponsive process, and sets timedOut flag', async () => {
      const script = createExecutableScript(
        'slow-process.js',
        `
        setInterval(() => {
          process.stdout.write('heartbeat\\n');
        }, 500);
      `,
      );

      let timedOutId: string | null = null;
      supervisor.once('timeout', (id) => {
        timedOutId = id;
      });

      const startTime = Date.now();
      const result = await supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
        timeoutMs: 150,
      });
      const duration = Date.now() - startTime;

      expect(timedOutId).not.toBeNull();
      expect(result.timedOut).toBe(true);
      expect(result.signal).toMatch(/SIGTERM|SIGKILL/);
      expect(duration).toBeGreaterThanOrEqual(140);
      expect(supervisor.getActiveProcesses().length).toBe(0);
    });
  });

  describe('Signal Trapping & Escalation', () => {
    it('handles process that traps and catches SIGTERM gracefully', async () => {
      const cleanupFile = path.join(tmpDir, 'cleanup.txt');
      const script = createExecutableScript(
        'graceful-term.js',
        `
        const fs = require('fs');
        process.on('SIGTERM', () => {
          fs.writeFileSync(${JSON.stringify(cleanupFile)}, 'graceful-term-done');
          process.exit(0);
        });
        console.log('READY');
        setInterval(() => {}, 1000);
      `,
      );

      let spawnedId: string | null = null;
      supervisor.once('spawn', (info) => {
        spawnedId = info.id;
      });

      const spawnPromise = supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
      });

      // Wait for process to output READY
      await new Promise<void>((resolve) => {
        const handler = (chunk: string) => {
          if (chunk.includes('READY')) {
            supervisor.off('stdout', handler);
            resolve();
          }
        };
        supervisor.on('stdout', handler);
      });

      expect(spawnedId).not.toBeNull();
      supervisor.killProcess(spawnedId!, 'SIGTERM');

      const result = await spawnPromise;
      expect(result.exitCode).toBe(0);
      expect(fs.existsSync(cleanupFile)).toBe(true);
      expect(fs.readFileSync(cleanupFile, 'utf8')).toBe('graceful-term-done');
    });

    it('escalates to SIGKILL when process traps and ignores SIGINT during cancellation', async () => {
      const script = createExecutableScript(
        'hung-sigint.js',
        `
        process.on('SIGINT', () => {
          // Trap and ignore
        });
        console.log('READY');
        setInterval(() => {}, 1000);
      `,
      );

      let activeId: string | null = null;
      supervisor.once('spawn', (info) => {
        activeId = info.id;
      });

      const spawnPromise = supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
      });

      await new Promise<void>((resolve) => {
        const handler = (chunk: string) => {
          if (chunk.includes('READY')) {
            supervisor.off('stdout', handler);
            resolve();
          }
        };
        supervisor.on('stdout', handler);
      });

      expect(activeId).not.toBeNull();
      const activeProc = supervisor.getActiveProcess(activeId!);
      const childPid = activeProc?.pid;

      const cancelRes = await supervisor.cancelProcess(activeId!, {
        gracePeriodMs: 150,
        signal: 'SIGINT',
        escalationSignal: 'SIGKILL',
      });

      expect(cancelRes.success).toBe(true);
      expect(cancelRes.escalated).toBe(true);
      expect(cancelRes.signalUsed).toBe('SIGKILL');

      const result = await spawnPromise;
      expect(result.signal).toBe('SIGKILL');
      expect(supervisor.getActiveProcesses().length).toBe(0);
      if (childPid) {
        expect(isProcessAlive(childPid)).toBe(false);
      }
    });
  });

  describe('Lifecycle Event Sequencing', () => {
    it('fires lifecycle events in strict chronological order with expected payloads', async () => {
      const script = createExecutableScript(
        'lifecycle-order.js',
        `
        process.stdout.write('out-1\\n');
        process.stderr.write('err-1\\n');
        process.stdout.write('out-2\\n');
        process.exit(0);
      `,
      );

      const events: Array<{ type: string; payload?: unknown }> = [];

      supervisor.on('spawn', (info) => {
        events.push({ type: 'spawn', payload: info.command });
      });
      supervisor.on('stdout', (chunk) => {
        events.push({ type: 'stdout', payload: chunk });
      });
      supervisor.on('stderr', (chunk) => {
        events.push({ type: 'stderr', payload: chunk });
      });
      supervisor.on('exit', (code, signal) => {
        events.push({ type: 'exit', payload: { code, signal } });
      });

      const result = await supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
      });

      expect(result.exitCode).toBe(0);

      // Verify sequence of event types
      const eventTypes = events.map((e) => e.type);
      expect(eventTypes[0]).toBe('spawn');
      expect(eventTypes[eventTypes.length - 1]).toBe('exit');
      expect(eventTypes).toContain('stdout');
      expect(eventTypes).toContain('stderr');

      // Verify exit event payload
      const exitEvent = events.find((e) => e.type === 'exit');
      expect(exitEvent?.payload).toEqual({ code: 0, signal: null });
    });
  });
});
