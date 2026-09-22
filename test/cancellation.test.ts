import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cancelProcess,
  getDescendantPids,
  isProcessAlive,
  killProcessTree,
  ProcessSupervisor,
} from '../src/supervisor/index.js';

describe('Process cancellation and termination handler', () => {
  let tmpDir: string;
  let supervisor: ProcessSupervisor;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-cancel-test-'));
    supervisor = new ProcessSupervisor({ workingDirectory: tmpDir });
  });

  afterEach(() => {
    supervisor.destroy();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe('isProcessAlive', () => {
    it('returns true for current process', () => {
      expect(isProcessAlive(process.pid)).toBe(true);
    });

    it('returns false for invalid or 0 PID', () => {
      expect(isProcessAlive(0)).toBe(false);
      expect(isProcessAlive(-1)).toBe(false);
      expect(isProcessAlive(NaN)).toBe(false);
    });

    it('returns false for non-existent PID', () => {
      // 9999999 is typically unused
      expect(isProcessAlive(9999999)).toBe(false);
    });
  });

  describe('getDescendantPids & killProcessTree', () => {
    it('returns empty array for invalid PID', () => {
      expect(getDescendantPids(0)).toEqual([]);
      expect(getDescendantPids(-10)).toEqual([]);
    });

    it('returns false when killing non-existent PID', () => {
      expect(killProcessTree(9999999)).toBe(false);
      expect(killProcessTree(0)).toBe(false);
    });

    it('discovers descendant processes and terminates tree', async () => {
      // Script that spawns a child process and keeps running
      const childScript = path.join(tmpDir, 'child.js');
      fs.writeFileSync(
        childScript,
        `
        const { spawn } = require('child_process');
        const grandchild = spawn(process.execPath, ['-e', 'console.log("GC_READY"); setInterval(() => {}, 1000);'], { stdio: ['ignore', 'pipe', 'ignore'] });
        grandchild.stdout.once('data', () => {
          console.log('READY');
        });
        grandchild.unref();
        setInterval(() => {}, 1000);
      `,
      );

      const parent = spawn(process.execPath, [childScript], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      await new Promise<void>((resolve) => {
        parent.stdout?.once('data', () => resolve());
      });

      const parentPid = parent.pid!;
      expect(isProcessAlive(parentPid)).toBe(true);

      const descendants = getDescendantPids(parentPid);
      expect(descendants.length).toBeGreaterThanOrEqual(1);
      const grandchildPid = descendants[0];
      expect(isProcessAlive(grandchildPid)).toBe(true);

      // Kill the tree
      const killed = killProcessTree(parentPid, 'SIGKILL');
      expect(killed).toBe(true);

      // Wait for processes to die
      await new Promise((r) => setTimeout(r, 100));

      expect(isProcessAlive(parentPid)).toBe(false);
      expect(isProcessAlive(grandchildPid)).toBe(false);
    });
  });

  describe('cancelProcess', () => {
    it('returns clean success for non-existent or already terminated PID', async () => {
      const res = await cancelProcess(9999999);
      expect(res.success).toBe(true);
      expect(res.signalUsed).toBe('SIGINT');
      expect(res.escalated).toBe(false);
    });

    it('gracefully terminates responsive process via SIGINT without escalation', async () => {
      // A process that exits when receiving SIGINT
      const responsiveScript = path.join(tmpDir, 'responsive.js');
      fs.writeFileSync(
        responsiveScript,
        `
        process.on('SIGINT', () => {
          process.exit(0);
        });
        console.log('READY');
        setInterval(() => {}, 1000);
      `,
      );

      const child = spawn(process.execPath, [responsiveScript], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      await new Promise<void>((resolve) => {
        child.stdout?.once('data', () => resolve());
      });

      const pid = child.pid!;
      expect(isProcessAlive(pid)).toBe(true);

      const res = await cancelProcess(child, {
        gracePeriodMs: 500,
        signal: 'SIGINT',
        escalationSignal: 'SIGKILL',
      });

      expect(res.success).toBe(true);
      expect(res.signalUsed).toBe('SIGINT');
      expect(res.escalated).toBe(false);
      expect(isProcessAlive(pid)).toBe(false);
    });

    it('escalates to SIGKILL when process traps and ignores SIGINT', async () => {
      // A process that explicitly ignores SIGINT
      const hungScript = path.join(tmpDir, 'hung.js');
      fs.writeFileSync(
        hungScript,
        `
        process.on('SIGINT', () => {
          // Ignore SIGINT intentionally
        });
        console.log('READY');
        setInterval(() => {}, 1000);
      `,
      );

      const child = spawn(process.execPath, [hungScript], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      await new Promise<void>((resolve) => {
        child.stdout?.once('data', () => resolve());
      });

      const pid = child.pid!;
      expect(isProcessAlive(pid)).toBe(true);

      const startTime = Date.now();
      const res = await cancelProcess(child, {
        gracePeriodMs: 150,
        signal: 'SIGINT',
        escalationSignal: 'SIGKILL',
      });
      const duration = Date.now() - startTime;

      expect(res.success).toBe(true);
      expect(res.signalUsed).toBe('SIGKILL');
      expect(res.escalated).toBe(true);
      expect(duration).toBeGreaterThanOrEqual(140);
      expect(isProcessAlive(pid)).toBe(false);
    });

    it('escalates and prunes hung child process when parent exits on SIGINT but child hangs', async () => {
      // Parent catches SIGINT and exits 0; Child worker ignores SIGINT and hangs
      const treeScript = path.join(tmpDir, 'tree-partial-hung.js');
      fs.writeFileSync(
        treeScript,
        `
        const { spawn } = require('child_process');
        const child = spawn(process.execPath, [
          '-e',
          'process.on("SIGINT", () => {}); console.log("CHILD_READY"); setInterval(() => {}, 1000);'
        ], { stdio: ['ignore', 'pipe', 'ignore'] });

        child.stdout.once('data', () => {
          console.log('PARENT_READY');
        });

        process.on('SIGINT', () => {
          // Parent exits immediately upon SIGINT
          process.exit(0);
        });

        child.unref();
        setInterval(() => {}, 1000);
      `,
      );

      const parent = spawn(process.execPath, [treeScript], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      await new Promise<void>((resolve) => {
        parent.stdout?.once('data', () => resolve());
      });

      const parentPid = parent.pid!;
      expect(isProcessAlive(parentPid)).toBe(true);

      const descendants = getDescendantPids(parentPid);
      expect(descendants.length).toBeGreaterThanOrEqual(1);
      const childPid = descendants[0];
      expect(isProcessAlive(childPid)).toBe(true);

      const startTime = Date.now();
      const res = await cancelProcess(parent, {
        gracePeriodMs: 150,
        signal: 'SIGINT',
        escalationSignal: 'SIGKILL',
      });
      const duration = Date.now() - startTime;

      expect(res.success).toBe(true);
      expect(res.signalUsed).toBe('SIGKILL');
      expect(res.escalated).toBe(true);
      expect(duration).toBeGreaterThanOrEqual(140);
      expect(isProcessAlive(parentPid)).toBe(false);
      expect(isProcessAlive(childPid)).toBe(false);
    });

    it('cancels process using numeric PID target', async () => {
      const script = path.join(tmpDir, 'num-pid.js');
      fs.writeFileSync(script, 'setInterval(() => {}, 1000);');

      const child = spawn(process.execPath, [script], { stdio: 'ignore' });
      const pid = child.pid!;

      const res = await cancelProcess(pid, { gracePeriodMs: 100 });
      expect(res.success).toBe(true);
      expect(isProcessAlive(pid)).toBe(false);
    });
  });

  describe('ProcessSupervisor integration', () => {
    it('cancels an active process via supervisor.cancelProcess', async () => {
      const script = path.join(tmpDir, 'supervised.js');
      fs.writeFileSync(script, 'setInterval(() => {}, 1000);');

      const spawnPromise = supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
      });

      // Wait for process to spawn
      await new Promise((r) => setTimeout(r, 50));
      const active = supervisor.getActiveProcesses();
      expect(active.length).toBe(1);
      const activeProc = active[0];

      const cancelRes = await supervisor.cancelProcess(activeProc.id, {
        gracePeriodMs: 150,
      });

      expect(cancelRes.success).toBe(true);
      expect(cancelRes.processId).toBe(activeProc.id);

      const execResult = await spawnPromise;
      expect(execResult.signal).toBeTruthy();
      expect(supervisor.getActiveProcesses().length).toBe(0);
    });

    it('cancels an active process using ActiveProcess.cancel method', async () => {
      const script = path.join(tmpDir, 'supervised-method.js');
      fs.writeFileSync(script, 'setInterval(() => {}, 1000);');

      const spawnPromise = supervisor.spawnProcess({
        command: process.execPath,
        args: [script],
      });

      await new Promise((r) => setTimeout(r, 50));
      const active = supervisor.getActiveProcesses()[0];
      expect(active.cancel).toBeDefined();

      const cancelRes = await active.cancel!({ gracePeriodMs: 150 });
      expect(cancelRes.success).toBe(true);
      expect(cancelRes.processId).toBe(active.id);

      await spawnPromise;
      expect(supervisor.getActiveProcesses().length).toBe(0);
    });

    it('returns failure when canceling unknown process ID', async () => {
      const res = await supervisor.cancelProcess('unknown-id');
      expect(res.success).toBe(false);
      expect(res.processId).toBe('unknown-id');
    });

    it('cancels all active processes via supervisor.cancelAll', async () => {
      const script1 = path.join(tmpDir, 'all-1.js');
      const script2 = path.join(tmpDir, 'all-2.js');
      fs.writeFileSync(script1, 'setInterval(() => {}, 1000);');
      fs.writeFileSync(script2, 'setInterval(() => {}, 1000);');

      const p1 = supervisor.spawnProcess({ command: process.execPath, args: [script1] });
      const p2 = supervisor.spawnProcess({ command: process.execPath, args: [script2] });

      await new Promise((r) => setTimeout(r, 50));
      expect(supervisor.getActiveProcesses().length).toBe(2);

      const results = await supervisor.cancelAll({ gracePeriodMs: 150 });
      expect(results.size).toBe(2);
      for (const res of results.values()) {
        expect(res.success).toBe(true);
      }

      await Promise.all([p1, p2]);
      expect(supervisor.getActiveProcesses().length).toBe(0);
    });
  });
});
