import { useState, useEffect, useRef, useCallback } from 'react';
import type {
  WebSocketConnectionStatus,
  TerminalFrame,
  TerminalClientMessage,
} from '../types/websocket.js';

export interface UseTerminalSocketOptions {
  url?: string;
  autoConnect?: boolean;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  backoffMultiplier?: number;
  maxReconnectAttempts?: number;
  jitter?: boolean;
  jitterRatio?: number;
  WebSocketClass?: typeof WebSocket;
  onOpen?: (event: Event) => void;
  onClose?: (event: CloseEvent) => void;
  onError?: (event: Event) => void;
  onMessage?: (frame: TerminalFrame) => void;
}

export interface UseTerminalSocketResult {
  status: WebSocketConnectionStatus;
  latestFrame: TerminalFrame | null;
  frames: TerminalFrame[];
  reconnectAttempts: number;
  sendMessage: (message: TerminalClientMessage | Record<string, unknown>) => boolean;
  sendInput: (chunk: string, processId?: string) => boolean;
  subscribe: (filter: { processId?: string; taskId?: string }) => boolean;
  unsubscribe: () => boolean;
  connect: () => void;
  disconnect: () => void;
  clearFrames: () => void;
  manager: TerminalSocketManager;
}

export function getDefaultWsUrl(): string {
  if (typeof window !== 'undefined' && window.location) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws/terminal`;
  }
  return 'ws://localhost:4000/ws/terminal';
}

export class TerminalSocketManager {
  public url: string;
  public initialBackoffMs: number;
  public maxBackoffMs: number;
  public backoffMultiplier: number;
  public maxReconnectAttempts: number;
  public jitter: boolean;
  public jitterRatio: number;
  public WebSocketClass?: typeof WebSocket;

  private socket: WebSocket | null = null;
  private status: WebSocketConnectionStatus = 'disconnected';
  private latestFrame: TerminalFrame | null = null;
  private frames: TerminalFrame[] = [];
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isDisposed = false;
  private manualDisconnect = false;

  private statusListeners = new Set<
    (status: WebSocketConnectionStatus, attempts: number) => void
  >();
  private frameListeners = new Set<(frame: TerminalFrame) => void>();
  private openListeners = new Set<(event: Event) => void>();
  private closeListeners = new Set<(event: CloseEvent) => void>();
  private errorListeners = new Set<(event: Event) => void>();

  constructor(options: UseTerminalSocketOptions = {}) {
    this.url = options.url || getDefaultWsUrl();
    this.initialBackoffMs = options.initialBackoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 5000;
    this.backoffMultiplier = options.backoffMultiplier ?? 1.5;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 10;
    this.jitter = options.jitter ?? true;
    this.jitterRatio = options.jitterRatio ?? 0.2;
    this.WebSocketClass =
      options.WebSocketClass || (typeof WebSocket !== 'undefined' ? WebSocket : undefined);

    if (options.onOpen) this.openListeners.add(options.onOpen);
    if (options.onClose) this.closeListeners.add(options.onClose);
    if (options.onError) this.errorListeners.add(options.onError);
    if (options.onMessage) this.frameListeners.add(options.onMessage);
  }

  getStatus(): WebSocketConnectionStatus {
    return this.status;
  }

  getLatestFrame(): TerminalFrame | null {
    return this.latestFrame;
  }

  getFrames(): TerminalFrame[] {
    return [...this.frames];
  }

  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  getSocket(): WebSocket | null {
    return this.socket;
  }

  calculateBackoff(attempt: number, withJitter = this.jitter): number {
    const raw = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs * Math.pow(this.backoffMultiplier, attempt),
    );
    if (!withJitter || this.jitterRatio <= 0) {
      return raw;
    }
    const min = Math.max(0, Math.round(raw * (1 - this.jitterRatio)));
    const max = Math.min(this.maxBackoffMs, Math.round(raw * (1 + this.jitterRatio)));
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  onStatusChange(
    listener: (status: WebSocketConnectionStatus, attempts: number) => void,
  ): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onFrame(listener: (frame: TerminalFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  connect(): void {
    if (this.isDisposed) return;
    this.clearReconnectTimer();
    this.manualDisconnect = false;

    if (!this.WebSocketClass) {
      this.updateStatus('error');
      return;
    }

    if (this.socket) {
      try {
        this.socket.close(1000, 'Reconnecting');
      } catch {
        // Ignore
      }
      this.socket = null;
    }

    this.updateStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

    try {
      const ws = new this.WebSocketClass(this.url);
      this.socket = ws;

      ws.onopen = (event: Event) => {
        if (this.isDisposed) return;
        this.reconnectAttempts = 0;
        this.updateStatus('connected');
        for (const l of this.openListeners) l(event);
      };

      ws.onmessage = (event: MessageEvent) => {
        if (this.isDisposed) return;
        try {
          const raw = typeof event.data === 'string' ? event.data : String(event.data);
          const frame = JSON.parse(raw) as TerminalFrame;
          this.latestFrame = frame;
          this.frames.push(frame);
          for (const l of this.frameListeners) l(frame);
        } catch {
          // Ignore malformed frames
        }
      };

      ws.onerror = (event: Event) => {
        if (this.isDisposed) return;
        this.updateStatus('error');
        for (const l of this.errorListeners) l(event);
      };

      ws.onclose = (event: CloseEvent) => {
        if (this.isDisposed) return;
        this.socket = null;
        for (const l of this.closeListeners) l(event);

        if (this.manualDisconnect || event.code === 1000) {
          this.updateStatus('disconnected');
          return;
        }

        if (this.reconnectAttempts < this.maxReconnectAttempts) {
          const delay = this.calculateBackoff(this.reconnectAttempts);
          this.reconnectAttempts += 1;
          this.updateStatus('reconnecting');

          this.clearReconnectTimer();
          this.reconnectTimer = setTimeout(() => {
            if (!this.isDisposed && !this.manualDisconnect) {
              this.connect();
            }
          }, delay);
        } else {
          this.updateStatus('disconnected');
        }
      };
    } catch {
      this.updateStatus('error');
    }
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;

    if (this.socket) {
      try {
        this.socket.close(1000, 'Client disconnected');
      } catch {
        // Ignore
      }
      this.socket = null;
    }

    this.updateStatus('disconnected');
  }

  dispose(): void {
    this.isDisposed = true;
    this.clearReconnectTimer();
    this.statusListeners.clear();
    this.frameListeners.clear();
    this.openListeners.clear();
    this.closeListeners.clear();
    this.errorListeners.clear();

    if (this.socket) {
      try {
        this.socket.close(1000, 'Disposed');
      } catch {
        // Ignore
      }
      this.socket = null;
    }
    this.status = 'disconnected';
  }

  sendMessage(message: TerminalClientMessage | Record<string, unknown>): boolean {
    if (!this.socket || this.socket.readyState !== 1 /* WebSocket.OPEN */) {
      return false;
    }
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  sendInput(chunk: string, processId?: string): boolean {
    return this.sendMessage({
      type: 'terminal:input',
      processId,
      chunk,
      data: { chunk },
    });
  }

  subscribe(filter: { processId?: string; taskId?: string }): boolean {
    return this.sendMessage({
      action: 'subscribe',
      processId: filter.processId,
      taskId: filter.taskId,
    });
  }

  unsubscribe(): boolean {
    return this.sendMessage({
      action: 'unsubscribe',
    });
  }

  clearFrames(): void {
    this.frames = [];
    this.latestFrame = null;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private updateStatus(newStatus: WebSocketConnectionStatus): void {
    this.status = newStatus;
    for (const listener of this.statusListeners) {
      listener(newStatus, this.reconnectAttempts);
    }
  }
}

export function useTerminalSocket(options: UseTerminalSocketOptions = {}): UseTerminalSocketResult {
  const managerRef = useRef<TerminalSocketManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = new TerminalSocketManager(options);
  }
  const manager = managerRef.current;

  const [status, setStatus] = useState<WebSocketConnectionStatus>(manager.getStatus());
  const [latestFrame, setLatestFrame] = useState<TerminalFrame | null>(manager.getLatestFrame());
  const [frames, setFrames] = useState<TerminalFrame[]>(manager.getFrames());
  const [reconnectAttempts, setReconnectAttempts] = useState<number>(
    manager.getReconnectAttempts(),
  );

  useEffect(() => {
    const unsubStatus = manager.onStatusChange((newStatus, attempts) => {
      setStatus(newStatus);
      setReconnectAttempts(attempts);
    });

    const unsubFrame = manager.onFrame((frame) => {
      setLatestFrame(frame);
      setFrames(manager.getFrames());
    });

    if (options.autoConnect !== false) {
      manager.connect();
    }

    return () => {
      unsubStatus();
      unsubFrame();
      manager.dispose();
    };
  }, [manager, options.autoConnect]);

  const sendMessage = useCallback(
    (msg: TerminalClientMessage | Record<string, unknown>) => manager.sendMessage(msg),
    [manager],
  );
  const sendInput = useCallback(
    (chunk: string, processId?: string) => manager.sendInput(chunk, processId),
    [manager],
  );
  const subscribe = useCallback(
    (filter: { processId?: string; taskId?: string }) => manager.subscribe(filter),
    [manager],
  );
  const unsubscribe = useCallback(() => manager.unsubscribe(), [manager]);
  const connect = useCallback(() => manager.connect(), [manager]);
  const disconnect = useCallback(() => manager.disconnect(), [manager]);
  const clearFrames = useCallback(() => {
    manager.clearFrames();
    setFrames([]);
    setLatestFrame(null);
  }, [manager]);

  return {
    status,
    latestFrame,
    frames,
    reconnectAttempts,
    sendMessage,
    sendInput,
    subscribe,
    unsubscribe,
    connect,
    disconnect,
    clearFrames,
    manager,
  };
}

export default useTerminalSocket;
