import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import {
  createDaemonServer,
  type DaemonServerInstance,
  type HealthResponse,
  type StandardErrorPayload,
  type TerminalFrame,
} from '../src/server/index.js';
import type { HarnessProbeResult } from '../src/supervisor/types.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';

class IntegrationWsClient {
  readonly ws: WebSocket;
  private messageQueue: TerminalFrame[] = [];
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
}

describe('HTTP & WebSocket Gateway Integration Tests (M1.3·5)', () => {
  let db: DatabaseManager;
  let supervisor: ProcessSupervisor;
  let daemon: DaemonServerInstance;
  let httpBaseUrl: string;
  let wsBaseUrl: string;
  const openClients: IntegrationWsClient[] = [];

  const connectWs = (path = '/ws/terminal'): Promise<IntegrationWsClient> => {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}${path}`);
      const client = new IntegrationWsClient(ws);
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
  });

  it('boots daemon via createDaemonServer and serves GET /api/health and GET /api/harnesses', async () => {
    expect(daemon.isRunning).toBe(true);
    expect(daemon.config.port).toBeGreaterThan(0);

    // 1. GET /api/health
    const healthRes = await fetch(`${httpBaseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthData = (await healthRes.json()) as HealthResponse;
    expect(healthData.status).toBe('ok');
    expect(healthData.version).toBe('0.1.0');
    expect(healthData.dbStatus).toBe('connected');
    expect(typeof healthData.uptimeSeconds).toBe('number');
    expect(healthData.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(healthData.timestamp).toBeDefined();

    // 2. GET /api/harnesses
    const harnessesRes = await fetch(`${httpBaseUrl}/api/harnesses`);
    expect(harnessesRes.status).toBe(200);
    const harnessesData = (await harnessesRes.json()) as HarnessProbeResult[];
    expect(Array.isArray(harnessesData)).toBe(true);
    expect(harnessesData).toHaveLength(4);
    const kinds = harnessesData.map((h) => h.kind).sort();
    expect(kinds).toEqual(['agy', 'claude', 'codex', 'opencode']);
  });

  it('validates standard JSON error envelopes on undefined routes and localhost CORS headers', async () => {
    // 1. Undefined route returns 404 with structured error envelope
    const notFoundRes = await fetch(`${httpBaseUrl}/api/route-that-does-not-exist`);
    expect(notFoundRes.status).toBe(404);
    const notFoundData = (await notFoundRes.json()) as StandardErrorPayload;
    expect(notFoundData.error).toEqual({
      code: 'NOT_FOUND',
      message: 'Route GET /api/route-that-does-not-exist not found',
      statusCode: 404,
    });

    // 2. CORS headers on GET from the daemon's own origin
    const corsRes = await fetch(`${httpBaseUrl}/api/health`, {
      headers: {
        origin: httpBaseUrl,
      },
    });
    expect(corsRes.status).toBe(200);
    expect(corsRes.headers.get('access-control-allow-origin')).toBe(httpBaseUrl);
    expect(corsRes.headers.get('access-control-allow-credentials')).toBe('true');

    // 3. Preflight OPTIONS request
    const preflightRes = await fetch(`${httpBaseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: {
        origin: httpBaseUrl,
        'access-control-request-method': 'GET',
      },
    });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-origin')).toBe(httpBaseUrl);
    expect(preflightRes.headers.get('access-control-allow-methods')).toContain('GET');
  });

  it('rejects terminal WebSocket upgrades from foreign origins or non-loopback hosts', async () => {
    const attempt = (options: WebSocket.ClientOptions) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws/terminal`, options);
        ws.on('unexpected-response', (_request, response) => {
          resolve(response.statusCode ?? 0);
          ws.terminate();
        });
        ws.on('open', () => {
          ws.close();
          reject(new Error('upgrade unexpectedly accepted'));
        });
        ws.on('error', () => undefined);
      });

    expect(await attempt({ origin: 'http://evil.example' })).toBe(403);
    expect(await attempt({ origin: 'http://localhost:5173' })).toBe(403);
    expect(await attempt({ headers: { host: 'attacker.example' } })).toBe(403);

    const trusted = new WebSocket(`${wsBaseUrl}/ws/terminal`, { origin: httpBaseUrl });
    await new Promise<void>((resolve, reject) => {
      trusted.on('open', () => resolve());
      trusted.on('error', reject);
    });
    trusted.close();
  });

  it('connects to /ws/terminal and receives streaming subprocess stdout/stderr chunks', async () => {
    const client = await connectWs('/ws/terminal');
    expect(client.ws.readyState).toBe(WebSocket.OPEN);

    // Initial greeting
    const welcome = await client.waitForFrame((f) => f.type === 'terminal:connected');
    expect(welcome.type).toBe('terminal:connected');
    expect(welcome.data).toBeDefined();

    // Prepare frame promises before spawn
    const stdoutPromise = client.waitForFrame((f) => f.type === 'task:stdout');
    const stderrPromise = client.waitForFrame((f) => f.type === 'task:stderr');
    const exitPromise = client.waitForFrame((f) => f.type === 'task:stage_complete');

    // Spawn process that emits stdout and stderr
    const execPromise = supervisor.spawnProcess({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("streamed-stdout-chunk\\n"); process.stderr.write("streamed-stderr-chunk\\n");',
      ],
    });

    const [stdoutFrame, stderrFrame, exitFrame, execResult] = await Promise.all([
      stdoutPromise,
      stderrPromise,
      exitPromise,
      execPromise,
    ]);

    expect(execResult.exitCode).toBe(0);
    expect(stdoutFrame.chunk).toContain('streamed-stdout-chunk');
    expect(stderrFrame.chunk).toContain('streamed-stderr-chunk');
    expect(exitFrame.type).toBe('task:stage_complete');
  });

  it('handles concurrent HTTP requests while active WebSocket streaming is in-flight', async () => {
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');

    // Spawn a streaming process emitting multiple chunks over ~300ms
    const execPromise = supervisor.spawnProcess({
      command: process.execPath,
      args: [
        '-e',
        'let count = 0; const t = setInterval(() => { process.stdout.write("tick-" + count + "\\n"); count++; if (count === 4) { clearInterval(t); process.exit(0); } }, 75);',
      ],
    });

    // Concurrently fire 10 HTTP requests (mix of health and harnesses)
    const httpRequests = Array.from({ length: 10 }).map(async (_, idx) => {
      const url = idx % 2 === 0 ? `${httpBaseUrl}/api/health` : `${httpBaseUrl}/api/harnesses`;
      const res = await fetch(url);
      expect(res.status).toBe(200);
      return res.json();
    });

    // Wait for all HTTP requests to finish
    const httpResults = await Promise.all(httpRequests);
    expect(httpResults).toHaveLength(10);

    // Wait for process completion
    const execResult = await execPromise;
    expect(execResult.exitCode).toBe(0);
    expect(execResult.stdout).toContain('tick-0');
    expect(execResult.stdout).toContain('tick-3');

    // Verify WebSocket client captured the final stage complete
    const completeFrame = await client.waitForFrame((f) => f.type === 'task:stage_complete');
    expect(completeFrame.type).toBe('task:stage_complete');
  });

  it('cleanly terminates connections and closes SQLite database on daemon stop()', async () => {
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');

    let socketClosed = false;
    client.ws.on('close', () => {
      socketClosed = true;
    });

    const rawDb = db.getDatabase();
    expect(rawDb.open).toBe(true);

    // Stop daemon
    await daemon.stop();
    expect(daemon.isRunning).toBe(false);

    // Allow event loop to process close event
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(socketClosed).toBe(true);

    // Database connection must be closed
    expect(rawDb.open).toBe(false);
    expect(db.isInitialized).toBe(false);
    expect(() => rawDb.prepare('SELECT 1')).toThrow();

    // Idempotent stop
    await expect(daemon.stop()).resolves.toBeUndefined();
  });
});
