import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  TerminalSocketManager,
  useTerminalSocket,
  getDefaultWsUrl,
} from '../ui/src/hooks/useTerminalSocket.js';
import { DaemonEventManager, useDaemonEvents } from '../ui/src/hooks/useDaemonEvents.js';
import type { TerminalFrame } from '../ui/src/types/websocket.js';

// CloseEvent is a Node global only from Node 23; build the close event the manager reads without it.
function closeEvent(code: number, reason: string): CloseEvent {
  return Object.assign(new Event('close'), { code, reason, wasClean: code === 1000 }) as CloseEvent;
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];

  public url: string;
  public readyState: number = 0; // 0 = CONNECTING, 1 = OPEN, 2 = CLOSING, 3 = CLOSED
  public sentMessages: string[] = [];
  public onopen: ((event: Event) => void) | null = null;
  public onclose: ((event: CloseEvent) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;
  public onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.(new Event('open'));
  }

  simulateMessage(data: unknown): void {
    const raw = typeof data === 'string' ? data : JSON.stringify(data);
    this.onmessage?.(new MessageEvent('message', { data: raw }));
  }

  simulateError(): void {
    this.onerror?.(new Event('error'));
  }

  simulateClose(code = 1000, reason = 'Normal Closure'): void {
    this.readyState = 3; // CLOSED
    this.onclose?.(closeEvent(code, reason));
  }

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(code = 1000, reason = 'Normal Closure'): void {
    this.readyState = 3;
    this.onclose?.(closeEvent(code, reason));
  }
}

describe('WebSocket Client Hooks & Terminal Socket Manager (M4.1·3)', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('getDefaultWsUrl Helper', () => {
    it('returns default localhost url when window is undefined', () => {
      const url = getDefaultWsUrl();
      expect(url).toBe('ws://localhost:4000/ws/terminal');
    });
  });

  describe('TerminalSocketManager Lifecycle & Backoff', () => {
    it('initializes in disconnected state and calculates exponential backoff correctly', () => {
      const manager = new TerminalSocketManager({
        url: 'ws://127.0.0.1:4000/ws/terminal',
        initialBackoffMs: 500,
        maxBackoffMs: 5000,
        backoffMultiplier: 2,
        jitter: false,
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      expect(manager.getStatus()).toBe('disconnected');
      expect(manager.getReconnectAttempts()).toBe(0);

      // Verify backoff calculations
      expect(manager.calculateBackoff(0)).toBe(500);
      expect(manager.calculateBackoff(1)).toBe(1000);
      expect(manager.calculateBackoff(2)).toBe(2000);
      expect(manager.calculateBackoff(3)).toBe(4000);
      expect(manager.calculateBackoff(4)).toBe(5000); // capped at maxBackoffMs

      manager.dispose();
    });

    it('applies randomized jitter to backoff calculation when jitter is enabled', () => {
      const manager = new TerminalSocketManager({
        initialBackoffMs: 1000,
        maxBackoffMs: 10000,
        backoffMultiplier: 2,
        jitter: true,
        jitterRatio: 0.25,
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      // At attempt 0, base is 1000. Jitter ±25% means [750, 1250]
      const samples = Array.from({ length: 25 }, () => manager.calculateBackoff(0));
      for (const val of samples) {
        expect(val).toBeGreaterThanOrEqual(750);
        expect(val).toBeLessThanOrEqual(1250);
      }
      // Ensure variance across samples
      const unique = new Set(samples);
      expect(unique.size).toBeGreaterThan(1);

      manager.dispose();
    });

    it('connects to target URL and transitions to connected when socket opens', () => {
      const onOpen = vi.fn();
      const statusListener = vi.fn();

      const manager = new TerminalSocketManager({
        url: 'ws://127.0.0.1:4000/ws/terminal',
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
        onOpen,
      });

      manager.onStatusChange(statusListener);
      manager.connect();

      expect(manager.getStatus()).toBe('connecting');
      expect(MockWebSocket.instances.length).toBe(1);
      const ws = MockWebSocket.instances[0];
      expect(ws.url).toBe('ws://127.0.0.1:4000/ws/terminal');

      // Simulate connection open
      ws.simulateOpen();

      expect(manager.getStatus()).toBe('connected');
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(statusListener).toHaveBeenCalledWith('connected', 0);

      manager.dispose();
    });

    it('receives frames and buffers them accurately', () => {
      const onMessage = vi.fn();
      const frameListener = vi.fn();

      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
        onMessage,
      });

      manager.onFrame(frameListener);
      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      const testFrame: TerminalFrame = {
        type: 'task:stdout',
        timestamp: new Date().toISOString(),
        processId: 'proc-1',
        chunk: 'Building UI package...\n',
      };

      ws.simulateMessage(testFrame);

      expect(manager.getLatestFrame()).toEqual(testFrame);
      expect(manager.getFrames()).toEqual([testFrame]);
      expect(onMessage).toHaveBeenCalledWith(testFrame);
      expect(frameListener).toHaveBeenCalledWith(testFrame);

      manager.clearFrames();
      expect(manager.getFrames()).toEqual([]);
      expect(manager.getLatestFrame()).toBeNull();

      manager.dispose();
    });

    it('transmits client messages and subscription requests over active socket', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      // Disconnected: sending returns false
      expect(manager.sendMessage({ action: 'ping' })).toBe(false);

      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      // Connected: sending succeeds
      const sentPing = manager.sendMessage({ action: 'ping' });
      expect(sentPing).toBe(true);
      expect(ws.sentMessages[0]).toBe(JSON.stringify({ action: 'ping' }));

      // sendInput
      manager.sendInput('npm test\n', 'proc-99');
      expect(ws.sentMessages[1]).toBe(
        JSON.stringify({
          type: 'terminal:input',
          processId: 'proc-99',
          chunk: 'npm test\n',
          data: { chunk: 'npm test\n' },
        }),
      );

      // subscribe
      manager.subscribe({ processId: 'proc-99', taskId: 'M4.1·3' });
      expect(ws.sentMessages[2]).toBe(
        JSON.stringify({
          action: 'subscribe',
          processId: 'proc-99',
          taskId: 'M4.1·3',
        }),
      );

      // unsubscribe
      manager.unsubscribe();
      expect(ws.sentMessages[3]).toBe(JSON.stringify({ action: 'unsubscribe' }));

      manager.dispose();
    });

    it('executes exponential backoff and reconnects automatically upon abnormal disconnect', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
        initialBackoffMs: 200,
        backoffMultiplier: 2,
        jitter: false,
        maxReconnectAttempts: 3,
      });

      manager.connect();
      const ws1 = MockWebSocket.instances[0];
      ws1.simulateOpen();
      expect(manager.getStatus()).toBe('connected');

      // Simulate abnormal disconnect (code 1006 = abnormal)
      ws1.simulateClose(1006, 'Connection Lost');

      expect(manager.getStatus()).toBe('reconnecting');
      expect(manager.getReconnectAttempts()).toBe(1);

      // Advance timers by backoff delay (200ms)
      vi.advanceTimersByTime(200);

      // Second connection attempt
      expect(MockWebSocket.instances.length).toBe(2);
      const ws2 = MockWebSocket.instances[1];

      // Second failure
      ws2.simulateClose(1006, 'Still Down');
      expect(manager.getReconnectAttempts()).toBe(2);

      // Advance by second backoff delay (400ms)
      vi.advanceTimersByTime(400);
      expect(MockWebSocket.instances.length).toBe(3);
      const ws3 = MockWebSocket.instances[2];

      // Successful reconnection resets attempts
      ws3.simulateOpen();
      expect(manager.getStatus()).toBe('connected');
      expect(manager.getReconnectAttempts()).toBe(0);

      manager.dispose();
    });

    it('stops reconnecting when maxReconnectAttempts limit is reached', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
        initialBackoffMs: 100,
        backoffMultiplier: 2,
        jitter: false,
        maxReconnectAttempts: 2,
      });

      manager.connect();
      MockWebSocket.instances[0].simulateClose(1006); // attempt 1 scheduled

      vi.advanceTimersByTime(100);
      expect(MockWebSocket.instances.length).toBe(2);
      MockWebSocket.instances[1].simulateClose(1006); // attempt 2 scheduled

      vi.advanceTimersByTime(200);
      expect(MockWebSocket.instances.length).toBe(3);
      MockWebSocket.instances[2].simulateClose(1006); // attempt limit reached

      expect(manager.getStatus()).toBe('disconnected');

      manager.dispose();
    });

    it('clean disconnect closes socket with code 1000 and does not reconnect', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      manager.disconnect();
      expect(manager.getStatus()).toBe('disconnected');
      expect(ws.readyState).toBe(3); // CLOSED

      // Fast forward time to verify no reconnect happens
      vi.advanceTimersByTime(10000);
      expect(MockWebSocket.instances.length).toBe(1);

      manager.dispose();
    });

    it('disposal cleanly cleans up all timers, listeners, and active sockets', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      manager.dispose();
      expect(manager.getStatus()).toBe('disconnected');
      expect(manager.getSocket()).toBeNull();

      // Connecting after disposal is a no-op
      manager.connect();
      expect(MockWebSocket.instances.length).toBe(1);
    });
  });

  describe('DaemonEventManager Telemetry Stream Subscription', () => {
    it('dispatches incoming stdout, stderr, and stage complete frames', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      const onStdout = vi.fn();
      const onStderr = vi.fn();
      const onStageComplete = vi.fn();
      const onError = vi.fn();

      const events = new DaemonEventManager({
        manager,
        onStdout,
        onStderr,
        onStageComplete,
        onError,
      });

      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      // Simulate stdout
      ws.simulateMessage({
        type: 'task:stdout',
        timestamp: '2026-09-23T14:40:00Z',
        processId: 'p1',
        chunk: 'stdout chunk 1\n',
      });

      // Simulate stderr
      ws.simulateMessage({
        type: 'task:stderr',
        timestamp: '2026-09-23T14:40:01Z',
        processId: 'p1',
        chunk: 'warning: deprecation\n',
      });

      // Simulate stage complete
      ws.simulateMessage({
        type: 'task:stage_complete',
        timestamp: '2026-09-23T14:40:02Z',
        processId: 'p1',
        data: { exitCode: 0, signal: null, durationMs: 1250 },
      });

      expect(onStdout).toHaveBeenCalledWith('stdout chunk 1\n', 'p1');
      expect(onStderr).toHaveBeenCalledWith('warning: deprecation\n', 'p1');
      expect(onStageComplete).toHaveBeenCalledWith(
        { exitCode: 0, signal: null, durationMs: 1250 },
        'p1',
      );

      expect(events.getStdoutChunks()).toEqual(['stdout chunk 1\n']);
      expect(events.getStderrChunks()).toEqual(['warning: deprecation\n']);
      expect(events.getIsComplete()).toBe(true);
      expect(events.getExitCode()).toBe(0);

      events.clearChunks();
      expect(events.getStdoutChunks()).toEqual([]);
      expect(events.getStderrChunks()).toEqual([]);
      expect(events.getIsComplete()).toBe(false);

      events.dispose();
      manager.dispose();
    });

    it('filters frames by processId when filter is specified', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      const onStdout = vi.fn();

      const events = new DaemonEventManager({
        manager,
        processId: 'target-proc',
        onStdout,
      });

      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      // Message for other process
      ws.simulateMessage({
        type: 'task:stdout',
        processId: 'other-proc',
        chunk: 'other stdout\n',
      });

      // Message for target process
      ws.simulateMessage({
        type: 'task:stdout',
        processId: 'target-proc',
        chunk: 'target stdout\n',
      });

      expect(onStdout).toHaveBeenCalledTimes(1);
      expect(onStdout).toHaveBeenCalledWith('target stdout\n', 'target-proc');
      expect(events.getStdoutChunks()).toEqual(['target stdout\n']);

      events.dispose();
      manager.dispose();
    });

    it('handles task:error frames properly', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      const onError = vi.fn();

      const events = new DaemonEventManager({
        manager,
        onError,
      });

      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      ws.simulateMessage({
        type: 'task:error',
        processId: 'p1',
        data: { message: 'Command failed with ENOENT', code: 'ENOENT' },
      });

      expect(onError).toHaveBeenCalledWith(
        { message: 'Command failed with ENOENT', code: 'ENOENT' },
        'p1',
      );
      expect(events.getError()).toEqual({ message: 'Command failed with ENOENT', code: 'ENOENT' });

      events.dispose();
      manager.dispose();
    });

    it('updates lastHeartbeat and triggers onHeartbeat callback on heartbeat and pong frames', () => {
      const manager = new TerminalSocketManager({
        WebSocketClass: MockWebSocket as unknown as typeof WebSocket,
      });

      const onHeartbeat = vi.fn();
      const events = new DaemonEventManager({
        manager,
        onHeartbeat,
      });

      expect(events.getLastHeartbeat()).toBeNull();

      manager.connect();
      const ws = MockWebSocket.instances[0];
      ws.simulateOpen();

      const before = Date.now();
      ws.simulateMessage({
        type: 'heartbeat',
        timestamp: new Date().toISOString(),
      });

      expect(events.getLastHeartbeat()).toBeGreaterThanOrEqual(before);
      expect(onHeartbeat).toHaveBeenCalledTimes(1);
      expect(onHeartbeat).toHaveBeenCalledWith(events.getLastHeartbeat());

      // Also accepts 'pong' frames
      ws.simulateMessage({
        type: 'pong',
        timestamp: new Date().toISOString(),
      });

      expect(onHeartbeat).toHaveBeenCalledTimes(2);

      events.dispose();
      manager.dispose();
    });
  });

  describe('React Hook Component Integration', () => {
    it('renders component using useTerminalSocket and useDaemonEvents seamlessly', () => {
      function MockTerminalView() {
        const socket = useTerminalSocket({ autoConnect: false });
        const events = useDaemonEvents({ socket });
        return React.createElement(
          'div',
          { 'data-testid': 'terminal-view', 'data-status': socket.status },
          React.createElement('span', null, `Chunks: ${events.stdoutChunks.length}`),
        );
      }

      const html = renderToString(React.createElement(MockTerminalView));
      expect(html).toContain('data-testid="terminal-view"');
      expect(html).toContain('data-status="disconnected"');
      expect(html).toContain('Chunks: 0');
    });
  });
});
