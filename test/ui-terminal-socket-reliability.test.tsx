// @vitest-environment happy-dom
import React, { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundFrames } from '../ui/src/App.js';
import { TerminalConsole } from '../ui/src/components/TerminalConsole.js';
import { useDaemonEvents } from '../ui/src/hooks/useDaemonEvents.js';
import {
  MAX_TERMINAL_FRAMES,
  TerminalSocketManager,
  useTerminalSocket,
} from '../ui/src/hooks/useTerminalSocket.js';
import {
  FakeWebSocket,
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

vi.mock('../ui/src/components/TaskIframeViewer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/src/components/TaskIframeViewer.js')>()),
  TaskIframeViewer: () => null,
}));

const WS = FakeWebSocket as unknown as typeof WebSocket;
const newManager = (extra: Record<string, unknown> = {}) =>
  new TerminalSocketManager({ WebSocketClass: WS, jitter: false, initialBackoffMs: 10, ...extra });

afterEach(() => {
  resetFakeDaemon();
  FakeWebSocket.instances = [];
  vi.useRealTimers();
});

describe('terminal socket manager reliability (#M6.3·3)', () => {
  it('connects under React StrictMode', () => {
    let status = '';
    function Probe() {
      status = useTerminalSocket({ WebSocketClass: WS }).status;
      return null;
    }
    render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
    const live = FakeWebSocket.latest()!;
    expect(live.readyState).toBe(0);
    act(() => live.open());
    expect(status).toBe('connected');
  });

  it('useDaemonEvents receives frames under React StrictMode', () => {
    const manager = newManager();
    let chunks: string[] = [];
    function Probe() {
      chunks = useDaemonEvents({ manager }).stdoutChunks;
      return null;
    }
    render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
    manager.connect();
    const socket = FakeWebSocket.latest()!;
    act(() => socket.open());
    act(() => socket.push({ type: 'task:stdout', timestamp: '', chunk: 'hello' }));
    expect(chunks).toEqual(['hello']);
    manager.dispose();
  });

  it('ignores the late close of a replaced socket', () => {
    const manager = newManager();
    manager.connect();
    const first = FakeWebSocket.latest()!;
    const firstClose = first.onclose!;
    manager.connect();
    const second = FakeWebSocket.latest()!;
    second.open();
    // The replaced socket reports its close only now, after the new one is live.
    firstClose({ code: 1006, reason: '', wasClean: false } as CloseEvent);
    expect(manager.getStatus()).toBe('connected');
    expect(manager.getSocket()).toBe(second as unknown as WebSocket);
    manager.dispose();
  });

  it('keeps at most the frame cap', () => {
    const manager = newManager();
    manager.connect();
    const socket = FakeWebSocket.latest()!;
    socket.open();
    for (let i = 0; i < MAX_TERMINAL_FRAMES + 50; i++) {
      socket.push({ type: 'task:stdout', timestamp: '', chunk: `line ${i}` });
    }
    const frames = manager.getFrames();
    expect(frames).toHaveLength(MAX_TERMINAL_FRAMES);
    expect(frames[frames.length - 1].chunk).toBe(`line ${MAX_TERMINAL_FRAMES + 49}`);
    manager.dispose();
  });

  it('subscribes again after a reconnect', async () => {
    vi.useFakeTimers();
    const manager = newManager();
    manager.connect();
    FakeWebSocket.latest()!.open();
    manager.subscribe({ taskId: 'A1' });
    FakeWebSocket.latest()!.drop();
    await vi.advanceTimersByTimeAsync(50);
    const reconnected = FakeWebSocket.latest()!;
    expect(FakeWebSocket.instances).toHaveLength(2);
    reconnected.open();
    expect(reconnected.sent.map((raw) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({ action: 'subscribe', taskId: 'A1' }),
    );
    manager.dispose();
  });

  it('leaves a live socket alone on a network or visibility change', () => {
    const manager = newManager();
    manager.connect();
    FakeWebSocket.latest()!.open();
    const before = FakeWebSocket.instances.length;
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(FakeWebSocket.instances).toHaveLength(before);
    expect(manager.getStatus()).toBe('connected');
    manager.dispose();
  });

  it('reconnects on a network or visibility change after giving up', async () => {
    vi.useFakeTimers();
    const manager = newManager({ maxReconnectAttempts: 1 });
    manager.connect();
    FakeWebSocket.latest()!.drop();
    await vi.advanceTimersByTimeAsync(50);
    FakeWebSocket.latest()!.drop();
    expect(manager.getStatus()).toBe('disconnected');
    const before = FakeWebSocket.instances.length;

    window.dispatchEvent(new Event('online'));
    expect(FakeWebSocket.instances.length).toBe(before + 1);
    FakeWebSocket.latest()!.drop();
    await vi.advanceTimersByTimeAsync(50);
    FakeWebSocket.latest()!.drop();

    document.dispatchEvent(new Event('visibilitychange'));
    expect(FakeWebSocket.instances.length).toBe(before + 3);
    manager.dispose();
  });
});

describe('cockpit terminal and controls against the daemon (#M6.3·3)', () => {
  const running = {
    ...IDLE_RUN,
    state: 'running' as const,
    projectId: 'p1',
    taskId: 'M4.2·1',
    phase: 'implement',
  };

  it('shows the active task output and ignores other tasks', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(2), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-task-id').textContent).toContain('M4.2·1'),
    );
    const socket = FakeWebSocket.latest()!;
    act(() => socket.open());
    act(() => {
      socket.push({
        type: 'task:stdout',
        projectId: 'p1',
        taskId: 'M4.2·1',
        timestamp: '',
        chunk: 'compiling A\r\n',
      });
      socket.push({
        type: 'task:stderr',
        projectId: 'p1',
        taskId: 'M4.2·1',
        timestamp: '',
        chunk: 'warning A\r\n',
      });
      socket.push({
        type: 'task:stdout',
        projectId: 'p1',
        taskId: 'M4.2·2',
        timestamp: '',
        chunk: 'other task\r\n',
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId('terminal-console').textContent).toContain('compiling A'),
    );
    expect(screen.getByTestId('terminal-console').textContent).toContain('warning A');
    expect(screen.getByTestId('terminal-console').textContent).not.toContain('other task');
    // No server-side task filter, so the next task's frames are never hidden (see below).
    expect(socket.sent.map((raw) => JSON.parse(raw))).not.toContainEqual(
      expect.objectContaining({ action: 'subscribe', taskId: 'M4.2·1' }),
    );
  });

  it("shows only the selected project's output when two projects run tasks with the same ID (M10.3·7)", async () => {
    const daemon = installFakeDaemon({
      projects: [
        { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true },
        { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: false },
      ],
      activeProjectId: 'p1',
      items: stagedItems(2),
      run: { ...running, runId: 'run-p1' },
      otherRuns: [
        {
          run: { ...running, projectId: 'p2', runId: 'run-p2', taskId: 'M4.2·1' },
          halt: null,
        },
      ],
    });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-task-id').textContent).toContain('M4.2·1'),
    );
    const socket = FakeWebSocket.latest()!;
    act(() => socket.open());
    act(() => {
      for (const [projectId, runId, text] of [
        ['p1', 'run-p1', 'output of p1'],
        ['p2', 'run-p2', 'output of p2'],
        ['p1', 'an-earlier-run', 'output of an earlier p1 run'],
      ]) {
        socket.push({
          type: 'task:stdout',
          projectId,
          runId,
          taskId: 'M4.2·1',
          timestamp: '',
          chunk: `${text}\r\n`,
        });
      }
      // Output outside any run names no project, and is not this cockpit's either.
      socket.push({
        type: 'task:stdout',
        taskId: 'M4.2·1',
        timestamp: '',
        chunk: 'no project\r\n',
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId('terminal-console').textContent).toContain('output of p1'),
    );
    const shown = screen.getByTestId('terminal-console').textContent;
    expect(shown).not.toContain('output of p2');
    expect(shown).not.toContain('earlier p1 run');
    expect(shown).not.toContain('no project');
  });

  it('follows the run to the next task as soon as its stage starts, with its first output', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(2), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-task-id').textContent).toContain('M4.2·1'),
    );
    const socket = FakeWebSocket.latest()!;
    act(() => socket.open());
    daemon.run = { ...running, taskId: 'M4.2·2', phase: 'refine' };
    act(() => socket.push({ type: 'task:stage_start', taskId: 'M4.2·2', timestamp: '' }));
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-task-id').textContent).toContain('M4.2·2'),
    );
    act(() =>
      socket.push({
        type: 'task:stdout',
        projectId: 'p1',
        taskId: 'M4.2·2',
        timestamp: '',
        chunk: 'first B line\r\n',
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('terminal-console').textContent).toContain('first B line'),
    );
  });

  it('keeps showing new output once the terminal window is full', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-task-id').textContent).toContain('M4.2·1'),
    );
    const socket = FakeWebSocket.latest()!;
    act(() => socket.open());
    act(() => {
      for (let i = 0; i < MAX_TERMINAL_FRAMES + 5; i++) {
        socket.push({
          type: 'task:stdout',
          projectId: 'p1',
          taskId: 'M4.2·1',
          timestamp: '',
          chunk: `line-${i}\r\n`,
        });
      }
    });
    act(() =>
      socket.push({
        type: 'task:stdout',
        projectId: 'p1',
        taskId: 'M4.2·1',
        timestamp: '',
        chunk: 'final-line\r\n',
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('terminal-console').textContent).toContain('final-line'),
    );
    expect(screen.getByTestId('terminal-console').textContent).not.toContain('line-0\r\n');
  });

  it('the terminal status follows the socket, not the run', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('cockpit-task-id')).toBeTruthy());
    const socket = FakeWebSocket.latest()!;
    act(() => socket.open());
    await waitFor(() => expect(screen.getByTestId('terminal-status-connected')).toBeTruthy());
    act(() => socket.drop());
    // The run is still running, but the stream is down.
    await waitFor(() => expect(screen.queryByTestId('terminal-status-connected')).toBeNull());
  });

  it('a refused control refreshes the stale cockpit', async () => {
    const daemon = installFakeDaemon({
      items: stagedItems(1),
      run: { ...running, state: 'paused' },
    });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-resume-btn')).toBeTruthy());
    // Resumed and finished elsewhere: this cockpit still shows Paused.
    daemon.run = {
      ...IDLE_RUN,
      runId: 'r',
      state: 'completed',
      projectId: 'p1',
      completedTasks: 1,
    };
    fireEvent.click(screen.getByTestId('emergency-resume-btn'));
    await waitFor(() => expect(screen.queryByTestId('emergency-resume-btn')).toBeNull());
    expect(screen.queryByTestId('emergency-pill-paused')).toBeNull();
  });

  it('bounds the App terminal window and the console history separately', () => {
    const frames = Array.from({ length: MAX_TERMINAL_FRAMES + 25 }, (_, i) => ({
      type: 'stdout',
      chunk: `f${i}`,
      timestamp: '',
    }));
    const bounded = boundFrames(frames);
    expect(bounded).toHaveLength(MAX_TERMINAL_FRAMES);
    expect(bounded[0].chunk).toBe('f25');

    // The console receives a full window, then more frames across separate updates.
    let copied = '';
    const window1 = frames.slice(0, MAX_TERMINAL_FRAMES);
    const view = render(<TerminalConsole frames={window1} onCopy={(text) => (copied = text)} />);
    const window2 = frames.slice(25);
    view.rerender(<TerminalConsole frames={window2} onCopy={(text) => (copied = text)} />);
    fireEvent.click(screen.getByTestId('terminal-copy-btn'));
    expect(copied.startsWith('f25')).toBe(true);
    expect(copied.endsWith(`f${MAX_TERMINAL_FRAMES + 24}`)).toBe(true);
  });

  it('refreshes the run when the socket reconnects', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(2), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    act(() => FakeWebSocket.latest()!.open());
    const before = daemon.calls.filter((call) => call === 'GET /api/runs').length;
    daemon.run = { ...running, taskId: 'M4.2·2', phase: 'review' };
    act(() => FakeWebSocket.latest()!.drop());
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1), {
      timeout: 3000,
    });
    act(() => FakeWebSocket.latest()!.open());
    await waitFor(() =>
      expect(daemon.calls.filter((call) => call === 'GET /api/runs').length).toBeGreaterThan(
        before,
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-task-id').textContent).toContain('M4.2·2'),
    );
  });

  it('pause and resume go to the daemon and show only its confirmed state', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-pause-btn')).toBeTruthy());

    fireEvent.click(screen.getByTestId('emergency-pause-btn'));
    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p1/run/pause'));
    await waitFor(() => expect(screen.getByTestId('emergency-pill-paused')).toBeTruthy());

    fireEvent.click(screen.getByTestId('emergency-resume-btn'));
    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p1/run/resume'));
    await waitFor(() => expect(screen.getByTestId('emergency-pill-running')).toBeTruthy());
  });

  it('the Queue tab pause and resume also go to the daemon', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'queue' });
    await waitFor(() => expect(screen.getByTestId('queue-pause-btn')).toBeTruthy());
    daemon.hold('/api/projects/p1/run/pause');
    fireEvent.click(screen.getByTestId('queue-pause-btn'));
    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p1/run/pause'));
    // Not paused until the daemon answers.
    expect(screen.getByTestId('queue-status-badge').textContent).toContain('Running');
    daemon.release('/api/projects/p1/run/pause');
    await waitFor(() =>
      expect(screen.getByTestId('queue-status-badge').textContent).toBe('Paused'),
    );
    fireEvent.click(screen.getByTestId('queue-resume-btn'));
    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p1/run/resume'));
    await waitFor(() =>
      expect(screen.getByTestId('queue-status-badge').textContent).toContain('Running'),
    );
  });

  it('a refused pause raises no pause toast', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-pause-btn')).toBeTruthy());
    daemon.run = { ...running, state: 'halted' };
    fireEvent.click(screen.getByTestId('emergency-pause-btn'));
    await waitFor(() => expect(screen.getByTestId('cockpit-run-state-error')).toBeTruthy());
    expect(screen.queryByText('Pause Requested')).toBeNull();
    expect(screen.queryByText('Execution Paused')).toBeNull();
  });

  it('a refused resume raises no success toast', async () => {
    const daemon = installFakeDaemon({
      items: stagedItems(1),
      run: { ...running, state: 'paused' },
    });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-resume-btn')).toBeTruthy());
    daemon.run = { ...running, state: 'halted' };
    fireEvent.click(screen.getByTestId('emergency-resume-btn'));
    await waitFor(() => expect(screen.getByTestId('cockpit-run-state-error')).toBeTruthy());
    expect(screen.queryByText('Execution Resumed')).toBeNull();
  });

  it('a failed Emergency Halt raises no halt toast', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-halt-btn')).toBeTruthy());
    daemon.down = true;
    fireEvent.click(screen.getByTestId('emergency-halt-btn'));
    const confirm = screen.queryByTestId('emergency-halt-confirm-btn');
    if (confirm) fireEvent.click(confirm);
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-run-state-error').textContent).toContain(
        'Resolve request failed',
      ),
    );
    // The halt dialog's own title reads the same, so look for the toast itself.
    expect(screen.queryByTestId('emergency-toast-danger')).toBeNull();
  });

  it('an accepted pause raises a request toast', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-pause-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('emergency-pause-btn'));
    await waitFor(() => expect(screen.getByText('Pause Requested')).toBeTruthy());
  });

  it('Reset Queue over a daemon halt reopens the resolution instead of faking idle', async () => {
    const daemon = installFakeDaemon({
      items: stagedItems(1),
      run: { ...running, state: 'halted' },
      halt: {
        taskId: 'M4.2·1',
        reason: 'HARNESS_EXECUTION_FAILED',
        message: 'boom',
        timestamp: 't1',
      },
    });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    // The halt at load opens the dialog; dismiss it so only Reset Queue can reopen it.
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(true),
    );
    fireEvent.click(screen.getByTestId('halt-modal-close-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(false),
    );
    fireEvent.click(screen.getByTestId('nav-tab-queue'));
    await waitFor(() => expect(screen.getByTestId('queue-reset-halt-btn')).toBeTruthy());
    const before = daemon.calls.filter((call) => call === 'GET /api/runs').length;
    fireEvent.click(screen.getByTestId('queue-reset-halt-btn'));
    await waitFor(() => expect(screen.getByTestId('view-cockpit')).toBeTruthy());
    await waitFor(() =>
      expect(daemon.calls.filter((call) => call === 'GET /api/runs').length).toBeGreaterThan(
        before,
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(true),
    );
    expect(screen.getByTestId('emergency-controls-halted')).toBeTruthy();
    expect(screen.queryByTestId('emergency-pill-idle')).toBeNull();
  });

  it('a refused pause changes nothing and shows why', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-pause-btn')).toBeTruthy());
    daemon.run = { ...running, state: 'halted' };
    fireEvent.click(screen.getByTestId('emergency-pause-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-run-state-error').textContent).toContain(
        'No running queue run to pause',
      ),
    );
    expect(screen.queryByTestId('emergency-pill-paused')).toBeNull();
  });

  it('Emergency Halt aborts the daemon run and fabricates no halt', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1), run: running });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() => expect(screen.getByTestId('emergency-halt-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('emergency-halt-btn'));
    const confirm = screen.queryByTestId('emergency-halt-confirm-btn');
    if (confirm) fireEvent.click(confirm);
    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p1/run/resolve'));
    await waitFor(() => expect(screen.getByTestId('emergency-pill-idle')).toBeTruthy());
    expect(screen.queryByText('REWORK_LIMIT_EXCEEDED')).toBeNull();
    expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(false);
  });

  it('Reset after a daemon halt reopens the resolution instead of faking idle', async () => {
    const daemon = installFakeDaemon({
      items: stagedItems(1),
      run: { ...running, state: 'halted' },
      halt: {
        taskId: 'M4.2·1',
        reason: 'HARNESS_EXECUTION_FAILED',
        message: 'boom',
        timestamp: 't1',
      },
    });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(true),
    );
    fireEvent.click(screen.getByTestId('halt-modal-close-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(false),
    );

    fireEvent.click(screen.getByTestId('emergency-reset-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(true),
    );
    expect(screen.getByTestId('emergency-controls-halted')).toBeTruthy();
  });
});
