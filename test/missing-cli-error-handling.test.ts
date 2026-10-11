import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import {
  createDaemonServer,
  type DaemonServerInstance,
  type HealthResponse,
  type TerminalErrorPayload,
  type TerminalFrame,
  type TerminalStageCompletePayload,
} from '../src/server/index.js';
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  OpenCodeAdapter,
  ProcessSupervisor,
} from '../src/supervisor/index.js';

class MissingCliWsClient {
  readonly ws: WebSocket;
  readonly messageQueue: TerminalFrame[] = [];
  private listeners: Array<(frame: TerminalFrame) => void> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      try {
        const frame = JSON.parse(data.toString()) as TerminalFrame;
        this.messageQueue.push(frame);
        for (const listener of [...this.listeners]) {
          listener(frame);
        }
      } catch {
        // Ignore non-JSON
      }
    });
  }

  send(msg: unknown): void {
    this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  waitForFrame<T = unknown>(
    predicate: (frame: TerminalFrame<T>) => boolean,
    timeoutMs = 4000,
  ): Promise<TerminalFrame<T>> {
    const idx = this.messageQueue.findIndex((f) => predicate(f as TerminalFrame<T>));
    if (idx !== -1) {
      const [found] = this.messageQueue.splice(idx, 1);
      return Promise.resolve(found as TerminalFrame<T>);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.listeners.indexOf(listener);
        if (i !== -1) this.listeners.splice(i, 1);
        reject(new Error(`Timed out waiting for frame after ${timeoutMs}ms`));
      }, timeoutMs);

      const listener = (frame: TerminalFrame) => {
        if (predicate(frame as TerminalFrame<T>)) {
          clearTimeout(timer);
          const i = this.listeners.indexOf(listener);
          if (i !== -1) this.listeners.splice(i, 1);
          const qIdx = this.messageQueue.indexOf(frame);
          if (qIdx !== -1) this.messageQueue.splice(qIdx, 1);
          resolve(frame as TerminalFrame<T>);
        }
      };

      this.listeners.push(listener);
    });
  }

  collectFramesForProcess(
    processId: string,
    timeoutMs = 4000,
  ): Promise<{
    errorFrames: TerminalFrame<TerminalErrorPayload>[];
    stderrFrames: TerminalFrame[];
    exitFrame: TerminalFrame<TerminalStageCompletePayload>;
  }> {
    return new Promise((resolve, reject) => {
      const errorFrames: TerminalFrame<TerminalErrorPayload>[] = [];
      const stderrFrames: TerminalFrame[] = [];

      const timer = setTimeout(() => {
        const i = this.listeners.indexOf(listener);
        if (i !== -1) this.listeners.splice(i, 1);
        reject(new Error(`Timed out waiting for process ${processId} exit after ${timeoutMs}ms`));
      }, timeoutMs);

      // Check existing queue
      for (let i = this.messageQueue.length - 1; i >= 0; i--) {
        const f = this.messageQueue[i];
        if (f.processId === processId) {
          if (f.type === 'task:error')
            errorFrames.unshift(f as TerminalFrame<TerminalErrorPayload>);
          else if (f.type === 'task:stderr') stderrFrames.unshift(f);
          else if (f.type === 'task:stage_complete') {
            clearTimeout(timer);
            const exitFrame = f as TerminalFrame<TerminalStageCompletePayload>;
            this.messageQueue.splice(i, 1);
            resolve({ errorFrames, stderrFrames, exitFrame });
            return;
          }
        }
      }

      const listener = (frame: TerminalFrame) => {
        if (frame.processId === processId) {
          if (frame.type === 'task:error') {
            errorFrames.push(frame as TerminalFrame<TerminalErrorPayload>);
          } else if (frame.type === 'task:stderr') {
            stderrFrames.push(frame);
          } else if (frame.type === 'task:stage_complete') {
            clearTimeout(timer);
            const i = this.listeners.indexOf(listener);
            if (i !== -1) this.listeners.splice(i, 1);
            resolve({
              errorFrames,
              stderrFrames,
              exitFrame: frame as TerminalFrame<TerminalStageCompletePayload>,
            });
          }
        }
      };

      this.listeners.push(listener);
    });
  }
}

describe('Missing CLI Binary Error Handling Tests (M1.4·2)', () => {
  let db: DatabaseManager;
  let supervisor: ProcessSupervisor;
  let daemon: DaemonServerInstance;
  let httpBaseUrl: string;
  let wsBaseUrl: string;
  let tempDir: string;
  const openClients: MissingCliWsClient[] = [];

  const connectWs = (path = '/ws/terminal'): Promise<MissingCliWsClient> => {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}${path}`);
      const client = new MissingCliWsClient(ws);
      openClients.push(client);

      const timer = setTimeout(() => {
        reject(new Error(`WebSocket connection timeout to ${path}`));
      }, 4000);

      ws.on('open', () => {
        clearTimeout(timer);
        resolve(client);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-missing-cli-'));

    db = createDatabaseManager({ dbPath: ':memory:' });
    supervisor = new ProcessSupervisor({ autoCleanupOnExit: false });

    daemon = createDaemonServer({
      port: 0,
      host: '127.0.0.1',
      db,
      supervisor,
    });

    await daemon.start();
    const port = daemon.config.port;
    httpBaseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    for (const client of openClients) {
      if (
        client.ws.readyState === WebSocket.OPEN ||
        client.ws.readyState === WebSocket.CONNECTING
      ) {
        client.ws.terminate();
      }
    }
    openClients.length = 0;

    supervisor.dispose();
    if (daemon.isRunning) {
      await daemon.stop();
    }

    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  it('supervisor.spawnProcess returns explicit ENOENT error and immediately purges process state', async () => {
    const missingCommand = '__baymax_non_existent_binary_xyz_12345__';

    let stderrEmitted = '';
    let errorEventReceived: Error | null = null;
    let exitEventCode: number | null = null;

    supervisor.on('stderr', (chunk) => {
      stderrEmitted += chunk;
    });
    supervisor.on('error', (err) => {
      errorEventReceived = err;
    });
    supervisor.on('exit', (code) => {
      exitEventCode = code;
    });

    let onStderrCallbackCalled = false;
    let onStderrText = '';

    const result = await supervisor.spawnProcess({
      command: missingCommand,
      args: ['--help'],
      cwd: tempDir,
      onStderr: (chunk) => {
        onStderrCallbackCalled = true;
        onStderrText += chunk;
      },
    });

    // 1. Assert result outcome
    expect(result.exitCode).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('ENOENT');
    expect(result.timedOut).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    // 2. Assert callback and events
    expect(onStderrCallbackCalled).toBe(true);
    expect(onStderrText).toContain('ENOENT');
    expect(stderrEmitted).toContain('ENOENT');
    expect(errorEventReceived).toBeInstanceOf(Error);
    expect((errorEventReceived as unknown as { code: string }).code).toBe('ENOENT');
    expect(exitEventCode).toBe(1);

    // 3. Assert active process registry is completely pristine
    expect(supervisor.getActiveProcesses()).toHaveLength(0);
  });

  it('all harness adapters handle missing binaries deterministically with non-zero exit codes', async () => {
    const bogusBinary = path.join(tempDir, 'missing-adapter-cli');

    // 1. ClaudeCodeAdapter
    const claudeAdapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      supervisor,
      binaryPath: bogusBinary,
    });
    const claudeResult = await claudeAdapter.execute('test prompt', tempDir);
    expect(claudeResult.exitCode).toBe(1);
    expect(claudeResult.stderr).toContain('ENOENT');
    expect(supervisor.getActiveProcesses()).toHaveLength(0);

    // 2. CodexAdapter
    const codexAdapter = new CodexAdapter({
      supervisor,
      binaryPath: bogusBinary,
    });
    const codexResult = await codexAdapter.execute('test prompt', tempDir);
    expect(codexResult.exitCode).toBe(1);
    expect(codexResult.stderr).toContain('ENOENT');
    expect(supervisor.getActiveProcesses()).toHaveLength(0);

    // 3. OpenCodeAdapter
    const openCodeAdapter = new OpenCodeAdapter({
      supervisor,
      binaryPath: bogusBinary,
    });
    const openCodeResult = await openCodeAdapter.execute('test prompt', tempDir);
    expect(openCodeResult.exitCode).toBe(1);
    expect(openCodeResult.stderr).toContain('ENOENT');
    expect(supervisor.getActiveProcesses()).toHaveLength(0);
  });

  it('streams structured task:error and task:stage_complete frames over WebSocket and daemon stays healthy', async () => {
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');

    let processId = '';
    supervisor.once('spawn', (p) => {
      processId = p.id;
    });

    const spawnPromise = supervisor.spawnProcess({
      command: '__uninstalled_binary_for_ws_test__',
      cwd: tempDir,
    });

    while (!processId) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const collected = await client.collectFramesForProcess(processId);
    const result = await spawnPromise;

    expect(result.exitCode).toBe(1);

    // 1. Structured error frame
    expect(collected.errorFrames.length).toBeGreaterThanOrEqual(1);
    const errFrame = collected.errorFrames[0];
    expect(errFrame.type).toBe('task:error');
    expect(errFrame.processId).toBe(processId);
    expect(errFrame.data?.code).toBe('ENOENT');
    expect(errFrame.data?.message).toContain('ENOENT');

    // 2. Stderr frame
    expect(collected.stderrFrames.length).toBeGreaterThanOrEqual(1);
    expect(collected.stderrFrames[0].type).toBe('task:stderr');
    expect(collected.stderrFrames[0].chunk).toContain('ENOENT');

    // 3. Stage complete frame
    expect(collected.exitFrame.type).toBe('task:stage_complete');
    expect(collected.exitFrame.data?.exitCode).toBe(1);

    // 4. Daemon remains healthy and responsive
    const healthRes = await fetch(`${httpBaseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health.status).toBe('ok');
    expect(health.dbStatus).toBe('connected');
    expect(daemon.isRunning).toBe(true);
  });

  it('handles multiple concurrent missing binary spawns without crashing or leaking state', async () => {
    const concurrency = 6;
    const promises = Array.from({ length: concurrency }).map((_, idx) =>
      supervisor.spawnProcess({
        command: `__concurrent_missing_binary_${idx}__`,
        cwd: tempDir,
      }),
    );

    const results = await Promise.all(promises);

    expect(results).toHaveLength(concurrency);
    for (const r of results) {
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('ENOENT');
      expect(r.timedOut).toBe(false);
    }

    // Registry must be clean
    expect(supervisor.getActiveProcesses()).toHaveLength(0);

    // Health check passes cleanly
    const healthRes = await fetch(`${httpBaseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
  });
});
