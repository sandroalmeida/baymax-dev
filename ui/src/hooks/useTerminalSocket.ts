import { useState, useEffect, useRef, useCallback } from 'react';
import type {
  WebSocketConnectionStatus,
  TerminalFrame,
  TerminalClientMessage,
} from '../types/websocket.js';

/** What the daemon sends this socket: all of it, or one process, task, project or run. */
export interface TerminalSubscription {
  processId?: string;
  taskId?: string;
  /** Two projects can hold the same task ID; this keeps one project's frames. */
  projectId?: string;
  runId?: string;
}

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
  subscribe: (filter: TerminalSubscription) => boolean;
  unsubscribe: () => boolean;
  connect: () => void;
  disconnect: () => void;
  clearFrames: () => void;
  manager: TerminalSocketManager;
}

/** The most frames the manager keeps; older ones are dropped so a long run stays bounded. */
export const MAX_TERMINAL_FRAMES = 1000;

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
  /** Set by `release()`; unlike disposal, a later `connect()` clears it. */
  private released = false;
  private manualDisconnect = false;
  private subscription: TerminalSubscription | null = null;
  private detachResumeListeners: (() => void) | null = null;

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
    // A StrictMode remount reconnects a manager its first cleanup released.
    this.released = false;
    this.clearReconnectTimer();
    this.manualDisconnect = false;
    this.attachResumeListeners();

    if (!this.WebSocketClass) {
      this.updateStatus('error');
      return;
    }

    if (this.socket) {
      const previous = this.socket;
      this.socket = null;
      try {
        previous.close(1000, 'Reconnecting');
      } catch {
        // Ignore
      }
    }

    this.updateStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

    try {
      const ws = new this.WebSocketClass(this.url);
      this.socket = ws;

      // Events from a socket that has since been replaced must not touch the live connection.
      const isCurrent = () => !this.isDisposed && !this.released && this.socket === ws;

      ws.onopen = (event: Event) => {
        if (!isCurrent()) return;
        this.reconnectAttempts = 0;
        this.updateStatus('connected');
        if (this.subscription) this.sendSubscription(this.subscription);
        for (const l of this.openListeners) l(event);
      };

      ws.onmessage = (event: MessageEvent) => {
        if (!isCurrent()) return;
        try {
          const raw = typeof event.data === 'string' ? event.data : String(event.data);
          const frame = JSON.parse(raw) as TerminalFrame;
          this.latestFrame = frame;
          this.frames.push(frame);
          if (this.frames.length > MAX_TERMINAL_FRAMES) {
            this.frames.splice(0, this.frames.length - MAX_TERMINAL_FRAMES);
          }
          for (const l of this.frameListeners) l(frame);
        } catch {
          // Ignore malformed frames
        }
      };

      ws.onerror = (event: Event) => {
        if (!isCurrent()) return;
        this.updateStatus('error');
        for (const l of this.errorListeners) l(event);
      };

      ws.onclose = (event: CloseEvent) => {
        if (!isCurrent()) return;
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
            if (!this.isDisposed && !this.released && !this.manualDisconnect) {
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

  /**
   * Closes the socket and stops reconnecting, but keeps listeners, so a later `connect()` (a
   * StrictMode remount) works again. `dispose()` also drops the listeners.
   */
  release(): void {
    this.released = true;
    this.clearReconnectTimer();
    this.detachResumeListeners?.();
    this.detachResumeListeners = null;
    if (this.socket) {
      const previous = this.socket;
      this.socket = null;
      try {
        previous.close(1000, 'Released');
      } catch {
        // Ignore
      }
    }
    this.status = 'disconnected';
  }

  dispose(): void {
    this.isDisposed = true;
    this.clearReconnectTimer();
    this.detachResumeListeners?.();
    this.detachResumeListeners = null;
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

  /** Remembers the filter, so every reconnect subscribes again. */
  subscribe(filter: TerminalSubscription): boolean {
    this.subscription = { ...filter };
    return this.sendSubscription(filter);
  }

  unsubscribe(): boolean {
    this.subscription = null;
    return this.sendMessage({
      action: 'unsubscribe',
    });
  }

  private sendSubscription(filter: TerminalSubscription): boolean {
    return this.sendMessage({
      action: 'subscribe',
      processId: filter.processId,
      taskId: filter.taskId,
      projectId: filter.projectId,
      runId: filter.runId,
    });
  }

  /**
   * After the reconnect attempts run out, a network or visibility change starts over, so a
   * daemon that comes back later is reached without a page reload.
   */
  private attachResumeListeners(): void {
    if (this.detachResumeListeners || typeof window === 'undefined') return;
    const resume = () => {
      if (this.isDisposed || this.released || this.manualDisconnect) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (this.status === 'connected' || this.status === 'connecting') return;
      if (this.socket) return;
      this.reconnectAttempts = 0;
      this.connect();
    };
    window.addEventListener('online', resume);
    document?.addEventListener?.('visibilitychange', resume);
    this.detachResumeListeners = () => {
      window.removeEventListener('online', resume);
      document?.removeEventListener?.('visibilitychange', resume);
    };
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
      // Released, not disposed: StrictMode runs this cleanup and then the effect again.
      manager.release();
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
    (filter: TerminalSubscription) => manager.subscribe(filter),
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
