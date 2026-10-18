import crypto from 'node:crypto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import type { ProcessSupervisor } from '../../supervisor/index.js';
import type { ActiveProcess } from '../../supervisor/types.js';
import type {
  TerminalClientMessage,
  TerminalErrorPayload,
  TerminalFrame,
  TerminalStageCompletePayload,
  TerminalStderrPayload,
  TerminalStdoutPayload,
} from '../types.js';

export interface TerminalClient {
  id: string;
  socket: WebSocket;
  filterProcessId?: string;
  filterTaskId?: string;
  /** Two projects can hold the same task ID: these keep one project's (or one run's) frames. */
  filterProjectId?: string;
  filterRunId?: string;
  connectedAt: number;
  /** Cleared on each heartbeat ping and set again by the client's pong. */
  isAlive: boolean;
}

/** How often the server pings clients; a client that missed the previous ping is dropped. */
export const TERMINAL_HEARTBEAT_MS = 30_000;

export class TerminalMultiplexer {
  private clients = new Map<string, TerminalClient>();
  private supervisor?: ProcessSupervisor;
  private cleanupSupervisorListeners?: () => void;
  private heartbeatTimer?: NodeJS.Timeout;

  constructor(supervisor?: ProcessSupervisor) {
    if (supervisor) {
      this.attachSupervisor(supervisor);
    }
  }

  hasSupervisor(): boolean {
    return !!this.supervisor;
  }

  attachSupervisor(supervisor: ProcessSupervisor): void {
    if (this.supervisor === supervisor) {
      return;
    }
    if (this.cleanupSupervisorListeners) {
      this.cleanupSupervisorListeners();
      this.cleanupSupervisorListeners = undefined;
    }

    this.supervisor = supervisor;

    const onStdout = (chunk: string, processId: string) => {
      this.broadcast<TerminalStdoutPayload>({
        type: 'task:stdout',
        timestamp: new Date().toISOString(),
        processId,
        chunk,
        data: { chunk },
      });
    };

    const onStderr = (chunk: string, processId: string) => {
      this.broadcast<TerminalStderrPayload>({
        type: 'task:stderr',
        timestamp: new Date().toISOString(),
        processId,
        chunk,
        data: { chunk },
      });
    };

    const onExit = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      processId: string,
      durationMs?: number,
    ) => {
      this.broadcast<TerminalStageCompletePayload>({
        type: 'task:stage_complete',
        timestamp: new Date().toISOString(),
        processId,
        data: {
          exitCode,
          signal,
          durationMs: durationMs ?? 0,
        },
      });
    };

    const onError = (err: Error, processId: string) => {
      this.broadcast<TerminalErrorPayload>({
        type: 'task:error',
        timestamp: new Date().toISOString(),
        processId,
        chunk: err.message,
        data: {
          message: err.message,
          code: (err as NodeJS.ErrnoException).code ?? 'SPAWN_ERROR',
        },
      });
    };

    supervisor.on('stdout', onStdout);
    supervisor.on('stderr', onStderr);
    supervisor.on('exit', onExit);
    supervisor.on('error', onError);

    this.cleanupSupervisorListeners = () => {
      supervisor.off('stdout', onStdout);
      supervisor.off('stderr', onStderr);
      supervisor.off('exit', onExit);
      supervisor.off('error', onError);
    };
  }

  detachSupervisor(): void {
    if (this.cleanupSupervisorListeners) {
      this.cleanupSupervisorListeners();
      this.cleanupSupervisorListeners = undefined;
    }
    this.supervisor = undefined;
  }

  handleConnection(socket: WebSocket, _request?: FastifyRequest): TerminalClient {
    const id = crypto.randomUUID();
    const client: TerminalClient = {
      id,
      socket,
      connectedAt: Date.now(),
      isAlive: true,
    };
    socket.on('pong', () => {
      client.isAlive = true;
    });

    this.clients.set(id, client);

    // Initial greeting / status frame
    const activeProcesses =
      this.supervisor?.getActiveProcesses().map((p: ActiveProcess) => ({
        id: p.id,
        pid: p.pid,
        command: p.command,
        args: p.args,
        startedAt: p.startedAt,
      })) ?? [];

    this.sendToClient(client, {
      type: 'terminal:connected',
      timestamp: new Date().toISOString(),
      data: {
        clientId: id,
        activeProcesses,
      },
    });

    // Handle incoming client subscription / control frames
    socket.on('message', (raw: RawData) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf-8');
        const msg = JSON.parse(text) as TerminalClientMessage;
        const action = msg.action || msg.type;

        if (action === 'subscribe') {
          client.filterProcessId = msg.processId;
          client.filterTaskId = msg.taskId;
          client.filterProjectId = msg.projectId;
          client.filterRunId = msg.runId;
          this.sendToClient(client, {
            type: 'terminal:subscribed',
            timestamp: new Date().toISOString(),
            processId: client.filterProcessId,
            taskId: client.filterTaskId,
            projectId: client.filterProjectId,
            runId: client.filterRunId,
            data: {
              filterProcessId: client.filterProcessId,
              filterTaskId: client.filterTaskId,
              filterProjectId: client.filterProjectId,
              filterRunId: client.filterRunId,
            },
          });
        } else if (action === 'unsubscribe') {
          client.filterProcessId = undefined;
          client.filterTaskId = undefined;
          client.filterProjectId = undefined;
          client.filterRunId = undefined;
          this.sendToClient(client, {
            type: 'terminal:unsubscribed',
            timestamp: new Date().toISOString(),
          });
        } else if (action === 'ping') {
          this.sendToClient(client, {
            type: 'pong',
            timestamp: new Date().toISOString(),
          });
        }
      } catch {
        // Safely ignore non-JSON or invalid incoming messages
      }
    });

    // Safe teardown on socket disconnect or drop.
    // Intentionally DOES NOT stop, signal, or interrupt child processes in the supervisor.
    const cleanup = () => {
      this.clients.delete(id);
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    return client;
  }

  sendToClient<T = unknown>(client: TerminalClient, frame: TerminalFrame<T>): boolean {
    if (client.socket.readyState !== 1 /* WebSocket.OPEN */) {
      return false;
    }
    try {
      client.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      this.clients.delete(client.id);
      return false;
    }
  }

  broadcast<T = unknown>(frame: TerminalFrame<T>): number {
    let sentCount = 0;
    for (const [id, client] of this.clients) {
      if (client.socket.readyState !== 1 /* WebSocket.OPEN */) {
        if (
          client.socket.readyState === 2 /* CLOSING */ ||
          client.socket.readyState === 3 /* CLOSED */
        ) {
          this.clients.delete(id);
        }
        continue;
      }

      // Filter by processId if client requested filtering
      if (client.filterProcessId && frame.processId && client.filterProcessId !== frame.processId) {
        continue;
      }

      // Filter by taskId if client requested filtering
      if (client.filterTaskId && frame.taskId && client.filterTaskId !== frame.taskId) {
        continue;
      }

      // And by project and run, so a shared task ID does not mix two projects' output
      if (client.filterProjectId && frame.projectId && client.filterProjectId !== frame.projectId) {
        continue;
      }
      if (client.filterRunId && frame.runId && client.filterRunId !== frame.runId) {
        continue;
      }

      try {
        client.socket.send(JSON.stringify(frame));
        sentCount++;
      } catch {
        this.clients.delete(id);
      }
    }
    return sentCount;
  }

  /**
   * Drops clients that stopped answering pings (a sleeping laptop, a vanished network). Dropping a
   * client only closes its socket; it never touches a harness process.
   */
  startHeartbeat(intervalMs = TERMINAL_HEARTBEAT_MS): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this.checkHeartbeats(), intervalMs);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  checkHeartbeats(): void {
    for (const [id, client] of this.clients) {
      if (!client.isAlive) {
        this.clients.delete(id);
        try {
          client.socket.terminate();
        } catch {
          // Already gone
        }
        continue;
      }
      client.isAlive = false;
      try {
        client.socket.ping();
      } catch {
        this.clients.delete(id);
      }
    }
  }

  getClients(): TerminalClient[] {
    return Array.from(this.clients.values());
  }

  getClientCount(): number {
    return this.clients.size;
  }

  dispose(): void {
    this.stopHeartbeat();
    this.detachSupervisor();
    for (const [, client] of this.clients) {
      try {
        if (client.socket.readyState === 1 /* OPEN */) {
          client.socket.close(1000, 'Server shutdown');
        }
      } catch {
        // Ignore close errors during disposal
      }
    }
    this.clients.clear();
  }
}

export const terminalWsRoutes: FastifyPluginAsync = async (app) => {
  const multiplexer = app.multiplexer ?? new TerminalMultiplexer(app.supervisor);
  if (app.supervisor && !multiplexer.hasSupervisor()) {
    multiplexer.attachSupervisor(app.supervisor);
  }

  multiplexer.startHeartbeat();
  app.addHook('onClose', async () => {
    multiplexer.dispose();
  });

  const wsHandler = (socket: WebSocket, request: FastifyRequest) => {
    multiplexer.handleConnection(socket, request);
  };

  app.get('/ws/terminal', { websocket: true }, wsHandler);
  app.get('/api/ws/terminal', { websocket: true }, wsHandler);
};
