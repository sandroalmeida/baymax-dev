import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import { buildApp } from '../src/server/app.js';
import type { TerminalFrame } from '../src/server/types.js';
import { TerminalMultiplexer } from '../src/server/ws/terminal.js';
import { ProcessSupervisor } from '../src/supervisor/supervisor.js';

class TestWsClient {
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
        // Ignore invalid JSON
      }
    });
  }

  send(msg: unknown): void {
    this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  waitForFrame<T = unknown>(
    predicate: (frame: TerminalFrame<T>) => boolean,
    timeoutMs = 3000,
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

describe('WebSocket Terminal Multiplexer (M1.3·4)', () => {
  let db: DatabaseManager;
  let supervisor: ProcessSupervisor;
  let app: ReturnType<typeof buildApp>;
  let wsUrl: string;
  const openClients: TestWsClient[] = [];

  const connectWs = (path = '/ws/terminal'): Promise<TestWsClient> => {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}${path}`);
      const client = new TestWsClient(ws);
      openClients.push(client);

      const timer = setTimeout(() => {
        reject(new Error(`WebSocket connection timeout to ${path}`));
      }, 3000);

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
    db.initialize();
    supervisor = new ProcessSupervisor({ autoCleanupOnExit: false });

    app = buildApp({
      db,
      supervisor,
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    wsUrl = `ws://127.0.0.1:${address.port}`;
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
    await app.close();
    db.close();
  });

  it('accepts WebSocket connections on /ws/terminal and /api/ws/terminal', async () => {
    const c1 = await connectWs('/ws/terminal');
    expect(c1.ws.readyState).toBe(WebSocket.OPEN);

    const c2 = await connectWs('/api/ws/terminal');
    expect(c2.ws.readyState).toBe(WebSocket.OPEN);

    // Initial greeting frame received
    const frame1 = await c1.waitForFrame((f) => f.type === 'terminal:connected');
    expect(frame1.type).toBe('terminal:connected');
    expect(frame1.data).toBeDefined();

    const frame2 = await c2.waitForFrame((f) => f.type === 'terminal:connected');
    expect(frame2.type).toBe('terminal:connected');
    expect(frame2.data).toBeDefined();
  });

  it('broadcasts supervisor stdout and stderr chunks as JSON frames to all connected clients', async () => {
    const c1 = await connectWs('/ws/terminal');
    const c2 = await connectWs('/ws/terminal');

    // Wait for greetings
    await c1.waitForFrame((f) => f.type === 'terminal:connected');
    await c2.waitForFrame((f) => f.type === 'terminal:connected');

    const p1StdoutPromise = c1.waitForFrame((f) => f.type === 'task:stdout');
    const p2StdoutPromise = c2.waitForFrame((f) => f.type === 'task:stdout');

    // Spawn a quick process via supervisor that prints stdout and stderr
    const executionPromise = supervisor.spawnProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("hello-stdout"); process.stderr.write("hello-stderr");'],
    });

    const [frame1, frame2] = await Promise.all([p1StdoutPromise, p2StdoutPromise]);
    expect(frame1.chunk).toContain('hello-stdout');
    expect(frame2.chunk).toContain('hello-stdout');

    // Check stderr frames
    const frameErr1 = await c1.waitForFrame((f) => f.type === 'task:stderr');
    expect(frameErr1.chunk).toContain('hello-stderr');

    // Wait for execution completion
    const res = await executionPromise;
    expect(res.exitCode).toBe(0);

    // Check stage complete frame
    const completeFrame = await c1.waitForFrame((f) => f.type === 'task:stage_complete');
    expect(completeFrame.type).toBe('task:stage_complete');
  });

  it('supports client filtering by processId and unsubscribe', async () => {
    const cFiltered = await connectWs('/ws/terminal');
    const cGlobal = await connectWs('/ws/terminal');

    await cFiltered.waitForFrame((f) => f.type === 'terminal:connected');
    await cGlobal.waitForFrame((f) => f.type === 'terminal:connected');

    // Subscribe cFiltered to target-process-123
    cFiltered.send({ action: 'subscribe', processId: 'target-process-123' });
    const subAck = await cFiltered.waitForFrame((f) => f.type === 'terminal:subscribed');
    expect(subAck.processId).toBe('target-process-123');

    // Simulate supervisor emitting stdout for target-process-123 and another-process-456
    supervisor.emit('stdout', 'matching output', 'target-process-123');
    supervisor.emit('stdout', 'unrelated output', 'another-process-456');

    // cFiltered should only receive matching output
    const filteredFrame = await cFiltered.waitForFrame((f) => f.type === 'task:stdout');
    expect(filteredFrame.chunk).toBe('matching output');
    expect(filteredFrame.processId).toBe('target-process-123');

    // cGlobal receives both
    const globalFrame1 = await cGlobal.waitForFrame(
      (f) => f.type === 'task:stdout' && f.processId === 'target-process-123',
    );
    expect(globalFrame1.chunk).toBe('matching output');

    const globalFrame2 = await cGlobal.waitForFrame(
      (f) => f.type === 'task:stdout' && f.processId === 'another-process-456',
    );
    expect(globalFrame2.chunk).toBe('unrelated output');

    // Unsubscribe cFiltered
    cFiltered.send({ action: 'unsubscribe' });
    await cFiltered.waitForFrame((f) => f.type === 'terminal:unsubscribed');

    // Now emit from another-process-456 again, cFiltered should receive it
    supervisor.emit('stdout', 'now global output', 'another-process-456');
    const nowReceived = await cFiltered.waitForFrame(
      (f) => f.type === 'task:stdout' && f.chunk === 'now global output',
    );
    expect(nowReceived.chunk).toBe('now global output');
  });

  it('responds to ping with pong', async () => {
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');

    client.send({ action: 'ping' });
    const pong = await client.waitForFrame((f) => f.type === 'pong');
    expect(pong.type).toBe('pong');
    expect(pong.timestamp).toBeDefined();
  });

  it('safely handles client disconnects without interrupting running child processes or supervisor', async () => {
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');

    const multiplexer = app.multiplexer;
    expect(multiplexer).toBeDefined();
    expect(multiplexer?.getClientCount()).toBe(1);

    // Launch a child process that sleeps slightly and writes output
    const runPromise = supervisor.spawnProcess({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("chunk-before-disconnect\\n"); setTimeout(() => { process.stdout.write("chunk-after-disconnect\\n"); process.exit(0); }, 250);',
      ],
    });

    // Wait for first chunk
    const firstChunk = await client.waitForFrame((f) => f.type === 'task:stdout');
    expect(firstChunk.chunk).toContain('chunk-before-disconnect');

    // Abruptly terminate client socket connection
    client.ws.terminate();

    // Wait slightly for socket close cleanup
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(multiplexer?.getClientCount()).toBe(0);

    // The child process in the supervisor continues and exits successfully
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('chunk-before-disconnect');
    expect(result.stdout).toContain('chunk-after-disconnect');
  });

  it('supports standalone TerminalMultiplexer creation and attach/detach', () => {
    const standaloneMux = new TerminalMultiplexer();
    expect(standaloneMux.hasSupervisor()).toBe(false);
    expect(standaloneMux.getClientCount()).toBe(0);

    standaloneMux.attachSupervisor(supervisor);
    expect(standaloneMux.hasSupervisor()).toBe(true);

    standaloneMux.detachSupervisor();
    expect(standaloneMux.hasSupervisor()).toBe(false);

    standaloneMux.dispose();
  });

  it('safely handles non-JSON messages from client without crashing or terminating', async () => {
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');

    // Send malformed non-JSON data
    client.ws.send('INVALID_NOT_JSON');

    // Send a valid ping after the bad message to prove connection is still alive
    client.send({ action: 'ping' });
    const pong = await client.waitForFrame((f) => f.type === 'pong');
    expect(pong.type).toBe('pong');
  });

  it('supports client filtering by taskId', async () => {
    const cTask = await connectWs('/ws/terminal');
    await cTask.waitForFrame((f) => f.type === 'terminal:connected');

    // Subscribe to specific taskId
    cTask.send({ action: 'subscribe', taskId: 'task-abc-123' });
    const ack = await cTask.waitForFrame((f) => f.type === 'terminal:subscribed');
    expect(ack.taskId).toBe('task-abc-123');

    const multiplexer = app.multiplexer;
    expect(multiplexer).toBeDefined();

    // Broadcast matching taskId frame
    multiplexer?.broadcast({
      type: 'task:stdout',
      timestamp: new Date().toISOString(),
      taskId: 'task-abc-123',
      chunk: 'for-task-abc',
    });

    const received = await cTask.waitForFrame((f) => f.taskId === 'task-abc-123');
    expect(received.chunk).toBe('for-task-abc');

    // Broadcast non-matching taskId frame
    multiplexer?.broadcast({
      type: 'task:stdout',
      timestamp: new Date().toISOString(),
      taskId: 'other-task-456',
      chunk: 'for-other-task',
    });

    // Send ping to ensure non-matching frame was skipped
    cTask.send({ action: 'ping' });
    const pong = await cTask.waitForFrame((f) => f.type === 'pong');
    expect(pong.type).toBe('pong');
  });

  it("keeps one project's (or one run's) frames when two projects share a task ID (M10.3·7)", async () => {
    const client = await connectWs('/ws/terminal');
    await client.waitForFrame((f) => f.type === 'terminal:connected');
    const multiplexer = app.multiplexer!;
    const send = (projectId: string, runId: string, chunk: string) =>
      multiplexer.broadcast({
        type: 'task:stdout',
        timestamp: new Date().toISOString(),
        taskId: 'M1.0·1',
        projectId,
        runId,
        chunk,
      });
    /** True when a frame with this chunk arrives within a short wait. */
    const arrives = (chunk: string) =>
      client
        .waitForFrame((f) => f.chunk === chunk, 200)
        .then(
          () => true,
          () => false,
        );

    client.send({ action: 'subscribe', taskId: 'M1.0·1', projectId: 'p1' });
    const ack = await client.waitForFrame((f) => f.type === 'terminal:subscribed');
    expect(ack).toMatchObject({ taskId: 'M1.0·1', projectId: 'p1' });
    send('p2', 'run-p2', 'from-p2');
    send('p1', 'run-p1', 'from-p1');
    expect(await arrives('from-p1')).toBe(true);
    expect(await arrives('from-p2')).toBe(false);

    // A run filter keeps one run of that project.
    client.send({ action: 'subscribe', projectId: 'p1', runId: 'run-p1' });
    expect(await client.waitForFrame((f) => f.type === 'terminal:subscribed')).toMatchObject({
      projectId: 'p1',
      runId: 'run-p1',
    });
    send('p1', 'run-old', 'from-old-run');
    send('p1', 'run-p1', 'from-this-run');
    expect(await arrives('from-this-run')).toBe(true);
    expect(await arrives('from-old-run')).toBe(false);

    // Unsubscribe clears both.
    client.send({ action: 'unsubscribe' });
    await client.waitForFrame((f) => f.type === 'terminal:unsubscribed');
    send('p2', 'run-p2', 'p2-again');
    expect(await arrives('p2-again')).toBe(true);
  });

  it('handles broadcast when no clients are connected', () => {
    const multiplexer = app.multiplexer;
    expect(multiplexer).toBeDefined();
    const sent = multiplexer?.broadcast({
      type: 'task:stdout',
      timestamp: new Date().toISOString(),
      chunk: 'nobody listening',
    });
    expect(sent).toBe(0);
  });

  describe('heartbeat (#M6.3·3)', () => {
    class HeartbeatSocket {
      readyState = 1;
      pings = 0;
      terminated = false;
      private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      on(event: string, handler: (...args: unknown[]) => void) {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
        return this;
      }
      emit(event: string) {
        for (const handler of this.handlers.get(event) ?? []) handler();
      }
      ping() {
        this.pings += 1;
      }
      terminate() {
        this.terminated = true;
        this.readyState = 3;
      }
      send() {}
      close() {}
    }

    it('keeps clients that answer pings and drops one that stops answering', () => {
      const multiplexer = new TerminalMultiplexer();
      const alive = new HeartbeatSocket();
      const dead = new HeartbeatSocket();
      multiplexer.handleConnection(alive as unknown as WebSocket as never);
      multiplexer.handleConnection(dead as unknown as WebSocket as never);
      expect(multiplexer.getClientCount()).toBe(2);

      multiplexer.checkHeartbeats();
      expect(alive.pings).toBe(1);
      expect(dead.pings).toBe(1);
      alive.emit('pong');

      multiplexer.checkHeartbeats();
      expect(alive.terminated).toBe(false);
      expect(alive.pings).toBe(2);
      expect(dead.terminated).toBe(true);
      expect(multiplexer.getClientCount()).toBe(1);
      multiplexer.dispose();
    });

    it('the daemon starts the heartbeat when the terminal route registers', async () => {
      const multiplexer = new TerminalMultiplexer();
      const startHeartbeat = vi.spyOn(multiplexer, 'startHeartbeat');
      const heartbeatApp = buildApp({ multiplexer, logger: false });
      await heartbeatApp.ready();
      try {
        expect(startHeartbeat).toHaveBeenCalledTimes(1);
      } finally {
        await heartbeatApp.close();
      }
    });

    it('runs the heartbeat on a timer and stops it on dispose', () => {
      vi.useFakeTimers();
      try {
        const multiplexer = new TerminalMultiplexer();
        const socket = new HeartbeatSocket();
        multiplexer.handleConnection(socket as unknown as WebSocket as never);
        multiplexer.startHeartbeat(1_000);
        vi.advanceTimersByTime(1_000);
        expect(socket.pings).toBe(1);
        vi.advanceTimersByTime(1_000);
        expect(socket.terminated).toBe(true);
        multiplexer.dispose();
        const after = new HeartbeatSocket();
        multiplexer.handleConnection(after as unknown as WebSocket as never);
        vi.advanceTimersByTime(5_000);
        expect(after.pings).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
