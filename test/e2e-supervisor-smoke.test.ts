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
  type TerminalFrame,
  type TerminalStageCompletePayload,
} from '../src/server/index.js';
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  OpenCodeAdapter,
  ProcessSupervisor,
  type ProcessExecutionResult,
} from '../src/supervisor/index.js';

class SmokeWsClient {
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

  collectFramesUntilExit(
    processId: string,
    timeoutMs = 4000,
  ): Promise<{
    stdoutFrames: TerminalFrame[];
    stderrFrames: TerminalFrame[];
    exitFrame: TerminalFrame<TerminalStageCompletePayload>;
  }> {
    return new Promise((resolve, reject) => {
      const stdoutFrames: TerminalFrame[] = [];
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
          if (f.type === 'task:stdout') stdoutFrames.unshift(f);
          else if (f.type === 'task:stderr') stderrFrames.unshift(f);
          else if (f.type === 'task:stage_complete') {
            clearTimeout(timer);
            const exitFrame = f as TerminalFrame<TerminalStageCompletePayload>;
            this.messageQueue.splice(i, 1);
            resolve({ stdoutFrames, stderrFrames, exitFrame });
            return;
          }
        }
      }

      const listener = (frame: TerminalFrame) => {
        if (frame.processId === processId) {
          if (frame.type === 'task:stdout') {
            stdoutFrames.push(frame);
          } else if (frame.type === 'task:stderr') {
            stderrFrames.push(frame);
          } else if (frame.type === 'task:stage_complete') {
            clearTimeout(timer);
            const i = this.listeners.indexOf(listener);
            if (i !== -1) this.listeners.splice(i, 1);
            resolve({
              stdoutFrames,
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

describe('Automated E2E Supervisor Smoke Test (M1.4·1)', () => {
  let db: DatabaseManager;
  let supervisor: ProcessSupervisor;
  let daemon: DaemonServerInstance;
  let httpBaseUrl: string;
  let wsBaseUrl: string;
  let tempDir: string;
  const openClients: SmokeWsClient[] = [];

  const connectWs = (path = '/ws/terminal'): Promise<SmokeWsClient> => {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}${path}`);
      const client = new SmokeWsClient(ws);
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
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-smoke-'));

    db = createDatabaseManager({ dbPath: ':memory:' });
    supervisor = new ProcessSupervisor({ autoCleanupOnExit: false });

    // Register all harness adapters onto supervisor
    const claudeAdapter = new ClaudeCodeAdapter({ connectionRegistry: null, supervisor });
    const codexAdapter = new CodexAdapter({ supervisor });
    const openCodeAdapter = new OpenCodeAdapter({ supervisor });

    supervisor.registerAdapter(claudeAdapter);
    supervisor.registerAdapter(codexAdapter);
    supervisor.registerAdapter(openCodeAdapter);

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

  it('boots headless daemon, verifies attached supervisor, adapters, and health status', async () => {
    expect(daemon.isRunning).toBe(true);
    expect(daemon.config.port).toBeGreaterThan(0);

    // Verify adapters registered on supervisor
    expect(supervisor.getAdapter('claude')).toBeInstanceOf(ClaudeCodeAdapter);
    expect(supervisor.getAdapter('codex')).toBeInstanceOf(CodexAdapter);
    expect(supervisor.getAdapter('opencode')).toBeInstanceOf(OpenCodeAdapter);

    // Verify HTTP Health check
    const healthRes = await fetch(`${httpBaseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health.status).toBe('ok');
    expect(health.dbStatus).toBe('connected');
  });

  it('executes end-to-end command, streaming stdout/stderr chunks and stage completion over WebSocket', async () => {
    const startTime = performance.now();

    // 1. Connect WebSocket client
    const client = await connectWs('/ws/terminal');
    const connectedFrame = await client.waitForFrame((f) => f.type === 'terminal:connected');
    expect(connectedFrame.type).toBe('terminal:connected');
    expect(connectedFrame.data).toHaveProperty('clientId');

    // 2. Multi-chunk Node script simulating sequential output
    const testScript = [
      'process.stdout.write("STAGE:INIT [OK]\\n");',
      'setTimeout(() => process.stdout.write("STAGE:PROCESS chunk 1/2\\n"), 50);',
      'setTimeout(() => process.stderr.write("WARN:minor non-fatal notice\\n"), 100);',
      'setTimeout(() => process.stdout.write("STAGE:PROCESS chunk 2/2\\n"), 150);',
      'setTimeout(() => { process.stdout.write("STAGE:DONE success\\n"); process.exit(0); }, 200);',
    ].join(' ');

    let capturedProcessId = '';
    supervisor.once('spawn', (proc) => {
      capturedProcessId = proc.id;
    });

    const executionPromise: Promise<ProcessExecutionResult> = supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', testScript],
      cwd: tempDir,
    });

    // Wait until process spawns
    while (!capturedProcessId) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // 3. Collect WebSocket frames emitted for this process
    const collected = await client.collectFramesUntilExit(capturedProcessId);
    const execResult = await executionPromise;

    // 4. Verify process exit code and output
    expect(execResult.exitCode).toBe(0);
    expect(execResult.timedOut).toBe(false);
    expect(execResult.stdout).toContain('STAGE:INIT [OK]');
    expect(execResult.stdout).toContain('STAGE:PROCESS chunk 1/2');
    expect(execResult.stdout).toContain('STAGE:PROCESS chunk 2/2');
    expect(execResult.stdout).toContain('STAGE:DONE success');
    expect(execResult.stderr).toContain('WARN:minor non-fatal notice');

    // 5. Verify WebSocket frames match child process output exactly
    const combinedStdout = collected.stdoutFrames.map((f) => f.chunk ?? '').join('');
    const combinedStderr = collected.stderrFrames.map((f) => f.chunk ?? '').join('');

    expect(combinedStdout).toBe(execResult.stdout);
    expect(combinedStderr).toBe(execResult.stderr);

    // 6. Verify stage complete frame
    expect(collected.exitFrame.type).toBe('task:stage_complete');
    expect(collected.exitFrame.processId).toBe(capturedProcessId);
    expect(collected.exitFrame.data?.exitCode).toBe(0);
    expect(collected.exitFrame.data?.signal).toBeNull();
    expect(collected.exitFrame.data?.durationMs).toBeGreaterThanOrEqual(150);

    const elapsedMs = performance.now() - startTime;
    expect(elapsedMs).toBeLessThan(5000);
  });

  it('runs harness adapter through supervisor and streams events end-to-end to WebSocket', async () => {
    const startTime = performance.now();

    // 1. Create a mock CLI binary that simulates an AI harness
    const mockCliPath = path.join(tempDir, 'mock-harness-cli.js');
    const mockCliContent = `#!/usr/bin/env node
const prompt = process.argv.slice(2).join(' ');
process.stdout.write("[harness] Starting task with prompt: " + prompt + "\\n");
process.stderr.write("[harness] Diagnostic log line\\n");
process.stdout.write("[harness] Applying synthetic refactor...\\n");
process.stdout.write("[harness] Complete!\\n");
process.exit(0);
`;
    await fs.writeFile(mockCliPath, mockCliContent, { mode: 0o755 });

    // 2. Connect WebSocket client
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');

    // 3. Configure adapter using the mock CLI and shared supervisor
    const adapter = new ClaudeCodeAdapter({
      connectionRegistry: null,
      supervisor,
      binaryPath: mockCliPath,
    });

    let spawnedPid = '';
    supervisor.once('spawn', (p) => {
      spawnedPid = p.id;
    });

    // 4. Execute prompt through adapter
    const adapterExecPromise = adapter.execute('refactor-database-schema', tempDir);

    while (!spawnedPid) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const collected = await client.collectFramesUntilExit(spawnedPid);
    const adapterResult = await adapterExecPromise;

    // 5. Verify execution result
    expect(adapterResult.exitCode).toBe(0);
    expect(adapterResult.stdout).toContain('[harness] Starting task with prompt:');
    expect(adapterResult.stdout).toContain('refactor-database-schema');
    expect(adapterResult.stdout).toContain('[harness] Complete!');
    expect(adapterResult.stderr).toContain('[harness] Diagnostic log line');

    // 6. Verify streamed frames over WebSocket
    const streamedStdout = collected.stdoutFrames.map((f) => f.chunk ?? '').join('');
    const streamedStderr = collected.stderrFrames.map((f) => f.chunk ?? '').join('');
    expect(streamedStdout).toBe(adapterResult.stdout);
    expect(streamedStderr).toBe(adapterResult.stderr);
    expect(collected.exitFrame.data?.exitCode).toBe(0);

    const elapsedMs = performance.now() - startTime;
    expect(elapsedMs).toBeLessThan(5000);
  });

  it('isolates process output when client filters by processId', async () => {
    const clientFiltered = await connectWs('/ws/terminal');
    const clientAll = await connectWs('/ws/terminal');

    await clientFiltered.waitForFrame((f) => f.type === 'terminal:connected');
    await clientAll.waitForFrame((f) => f.type === 'terminal:connected');

    // Spawn Process A and Process B
    let pidA = '';
    let pidB = '';

    supervisor.once('spawn', (p) => {
      pidA = p.id;
      supervisor.once('spawn', (p2) => {
        pidB = p2.id;
      });
    });

    const execAPromise = supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("PROCESS_A_CHUNK\\n"); process.exit(0);'],
      cwd: tempDir,
    });

    while (!pidA) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Subscribe clientFiltered strictly to pidA
    clientFiltered.send({ action: 'subscribe', processId: pidA });
    await clientFiltered.waitForFrame((f) => f.type === 'terminal:subscribed');

    const execBPromise = supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("PROCESS_B_CHUNK\\n"); process.exit(0);'],
      cwd: tempDir,
    });

    while (!pidB) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const [resA, resB] = await Promise.all([execAPromise, execBPromise]);
    expect(resA.exitCode).toBe(0);
    expect(resB.exitCode).toBe(0);

    // Wait a brief moment for all frames to be processed
    await new Promise((resolve) => setTimeout(resolve, 100));

    // clientFiltered must ONLY have frames from pidA (and no pidB frames)
    const filteredStdoutA = clientFiltered.messageQueue.filter(
      (f) => f.type === 'task:stdout' && f.processId === pidA,
    );
    const filteredStdoutB = clientFiltered.messageQueue.filter(
      (f) => f.type === 'task:stdout' && f.processId === pidB,
    );

    expect(filteredStdoutA.length).toBeGreaterThanOrEqual(1);
    expect(filteredStdoutB.length).toBe(0);

    // clientAll receives frames from both
    const allStdoutA = clientAll.messageQueue.filter(
      (f) => f.type === 'task:stdout' && f.processId === pidA,
    );
    const allStdoutB = clientAll.messageQueue.filter(
      (f) => f.type === 'task:stdout' && f.processId === pidB,
    );

    expect(allStdoutA.length).toBeGreaterThanOrEqual(1);
    expect(allStdoutB.length).toBeGreaterThanOrEqual(1);
  });
});
