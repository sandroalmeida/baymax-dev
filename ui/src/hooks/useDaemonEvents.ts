import { useState, useEffect, useRef, useCallback } from 'react';
import type {
  TerminalFrame,
  TerminalStageCompletePayload,
  TerminalErrorPayload,
} from '../types/websocket.js';
import {
  useTerminalSocket,
  UseTerminalSocketResult,
  TerminalSocketManager,
} from './useTerminalSocket.js';

export interface ChunkItem {
  type: 'stdout' | 'stderr';
  chunk: string;
  processId?: string;
  timestamp: string;
}

export interface UseDaemonEventsOptions {
  socket?: UseTerminalSocketResult;
  manager?: TerminalSocketManager;
  processId?: string;
  taskId?: string;
  onStdout?: (chunk: string, processId?: string) => void;
  onStderr?: (chunk: string, processId?: string) => void;
  onStageComplete?: (payload: TerminalStageCompletePayload, processId?: string) => void;
  onError?: (payload: TerminalErrorPayload, processId?: string) => void;
  onHeartbeat?: (timestamp: number) => void;
  onFrame?: (frame: TerminalFrame) => void;
}

export interface UseDaemonEventsResult {
  stdoutChunks: string[];
  stderrChunks: string[];
  allChunks: ChunkItem[];
  isComplete: boolean;
  exitCode: number | null;
  error: TerminalErrorPayload | null;
  lastHeartbeat: number | null;
  clearChunks: () => void;
  eventManager: DaemonEventManager;
}

export class DaemonEventManager {
  public manager: TerminalSocketManager;
  public filterProcessId?: string;
  public filterTaskId?: string;

  private stdoutChunks: string[] = [];
  private stderrChunks: string[] = [];
  private allChunks: ChunkItem[] = [];
  private isComplete = false;
  private exitCode: number | null = null;
  private error: TerminalErrorPayload | null = null;
  private lastHeartbeat: number | null = null;

  private onStdout?: (chunk: string, processId?: string) => void;
  private onStderr?: (chunk: string, processId?: string) => void;
  private onStageComplete?: (payload: TerminalStageCompletePayload, processId?: string) => void;
  private onError?: (payload: TerminalErrorPayload, processId?: string) => void;
  private onHeartbeat?: (timestamp: number) => void;
  private onFrame?: (frame: TerminalFrame) => void;

  private listeners = new Set<() => void>();
  private unsubFrame?: () => void;

  constructor(options: UseDaemonEventsOptions = {}) {
    this.manager = options.manager || options.socket?.manager || new TerminalSocketManager();
    this.filterProcessId = options.processId;
    this.filterTaskId = options.taskId;
    this.onStdout = options.onStdout;
    this.onStderr = options.onStderr;
    this.onStageComplete = options.onStageComplete;
    this.onError = options.onError;
    this.onHeartbeat = options.onHeartbeat;
    this.onFrame = options.onFrame;

    this.attach();
  }

  /** Subscribes to the socket's frames; a no-op while subscribed, so a StrictMode re-run can call it. */
  attach(): void {
    if (this.unsubFrame) return;
    this.unsubFrame = this.manager.onFrame((frame) => this.handleFrame(frame));
  }

  getStdoutChunks(): string[] {
    return [...this.stdoutChunks];
  }

  getStderrChunks(): string[] {
    return [...this.stderrChunks];
  }

  getAllChunks(): ChunkItem[] {
    return [...this.allChunks];
  }

  getIsComplete(): boolean {
    return this.isComplete;
  }

  getExitCode(): number | null {
    return this.exitCode;
  }

  getError(): TerminalErrorPayload | null {
    return this.error;
  }

  getLastHeartbeat(): number | null {
    return this.lastHeartbeat;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  handleFrame(frame: TerminalFrame): void {
    if (this.filterProcessId && frame.processId && frame.processId !== this.filterProcessId) {
      return;
    }
    if (this.filterTaskId && frame.taskId && frame.taskId !== this.filterTaskId) {
      return;
    }

    this.onFrame?.(frame);

    if (frame.type === 'task:stdout') {
      const chunk = frame.chunk || (frame.data as { chunk?: string })?.chunk || '';
      this.stdoutChunks.push(chunk);
      this.allChunks.push({
        type: 'stdout',
        chunk,
        processId: frame.processId,
        timestamp: frame.timestamp,
      });
      this.onStdout?.(chunk, frame.processId);
      this.notify();
    } else if (frame.type === 'task:stderr') {
      const chunk = frame.chunk || (frame.data as { chunk?: string })?.chunk || '';
      this.stderrChunks.push(chunk);
      this.allChunks.push({
        type: 'stderr',
        chunk,
        processId: frame.processId,
        timestamp: frame.timestamp,
      });
      this.onStderr?.(chunk, frame.processId);
      this.notify();
    } else if (frame.type === 'task:stage_complete') {
      const payload = (frame.data || {}) as TerminalStageCompletePayload;
      this.isComplete = true;
      this.exitCode = payload.exitCode ?? null;
      this.onStageComplete?.(payload, frame.processId);
      this.notify();
    } else if (frame.type === 'task:error') {
      const payload = (frame.data || {
        message: frame.chunk || 'Unknown error',
      }) as TerminalErrorPayload;
      this.error = payload;
      this.onError?.(payload, frame.processId);
      this.notify();
    } else if (
      frame.type === 'heartbeat' ||
      frame.type === 'pong' ||
      frame.type === 'daemon:heartbeat'
    ) {
      const now = Date.now();
      this.lastHeartbeat = now;
      this.onHeartbeat?.(now);
      this.notify();
    }
  }

  clearChunks(): void {
    this.stdoutChunks = [];
    this.stderrChunks = [];
    this.allChunks = [];
    this.isComplete = false;
    this.exitCode = null;
    this.error = null;
    this.notify();
  }

  dispose(): void {
    if (this.unsubFrame) {
      this.unsubFrame();
      this.unsubFrame = undefined;
    }
    this.listeners.clear();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export function useDaemonEvents(options: UseDaemonEventsOptions = {}): UseDaemonEventsResult {
  const socket = useTerminalSocket({
    autoConnect: !options.socket && !options.manager,
  });

  const eventManagerRef = useRef<DaemonEventManager | null>(null);
  if (!eventManagerRef.current) {
    eventManagerRef.current = new DaemonEventManager({
      ...options,
      manager: options.manager || options.socket?.manager || socket.manager,
    });
  }
  const eventManager = eventManagerRef.current;

  const [stdoutChunks, setStdoutChunks] = useState<string[]>(eventManager.getStdoutChunks());
  const [stderrChunks, setStderrChunks] = useState<string[]>(eventManager.getStderrChunks());
  const [allChunks, setAllChunks] = useState<ChunkItem[]>(eventManager.getAllChunks());
  const [isComplete, setIsComplete] = useState<boolean>(eventManager.getIsComplete());
  const [exitCode, setExitCode] = useState<number | null>(eventManager.getExitCode());
  const [error, setError] = useState<TerminalErrorPayload | null>(eventManager.getError());
  const [lastHeartbeat, setLastHeartbeat] = useState<number | null>(
    eventManager.getLastHeartbeat(),
  );

  useEffect(() => {
    // Re-attach on every run: StrictMode disposes after the first run, then runs the effect again.
    eventManager.attach();
    const unsub = eventManager.onChange(() => {
      setStdoutChunks(eventManager.getStdoutChunks());
      setStderrChunks(eventManager.getStderrChunks());
      setAllChunks(eventManager.getAllChunks());
      setIsComplete(eventManager.getIsComplete());
      setExitCode(eventManager.getExitCode());
      setError(eventManager.getError());
      setLastHeartbeat(eventManager.getLastHeartbeat());
    });

    return () => {
      unsub();
      eventManager.dispose();
    };
  }, [eventManager]);

  const clearChunks = useCallback(() => {
    eventManager.clearChunks();
  }, [eventManager]);

  return {
    stdoutChunks,
    stderrChunks,
    allChunks,
    isComplete,
    exitCode,
    error,
    lastHeartbeat,
    clearChunks,
    eventManager,
  };
}

export default useDaemonEvents;
