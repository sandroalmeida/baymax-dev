// @vitest-environment happy-dom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../ui/src/App.js';

// The task viewer's iframe is irrelevant here, and happy-dom logs a stack for every blocked load.
vi.mock('../ui/src/components/TaskIframeViewer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/src/components/TaskIframeViewer.js')>()),
  TaskIframeViewer: () => null,
}));
import { RUN_POLL_INTERVAL_MS, type ServerRunStatus } from '../ui/src/serverRunState.js';

const PROJECT = { id: 'p1', name: 'Project One' };
const OTHER = { id: 'p2', name: 'Project Two' };
const itemsFor = (ids: string[], status: string) =>
  ids.map((id, index) => ({
    queueId: `q-${id}`,
    id,
    title: `Task ${id}`,
    status,
    type: 'task',
    href: `${id}.html`,
    milestoneId: 'm1',
    milestoneTitle: 'M1',
    order: index,
    assignedPipeline: 'standard',
  }));
const ITEMS = ['A1', 'A2'].map((id, index) => ({
  queueId: `q${index}`,
  id,
  title: `Task ${id}`,
  status: 'Open',
  type: 'task',
  href: `${id}.html`,
  milestoneId: 'm1',
  milestoneTitle: 'M1',
  order: index,
  assignedPipeline: 'standard',
}));

const idle: ServerRunStatus = {
  runId: null,
  state: 'idle',
  projectId: null,
  taskId: null,
  phase: null,
  completedTasks: 0,
  message: null,
  skippedTaskIds: [],
  haltReason: null,
};

interface Server {
  run: ServerRunStatus;
  rowStatus?: string;
  failSnapshot?: boolean;
  halt: Record<string, unknown> | null;
  start: { status: number; body: unknown };
  calls: string[];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A fake daemon: every response is read from `server` at request time. */
function installServer(server: Server) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    server.calls.push(`${method} ${url}`);
    if (url === '/api/runs') {
      if (server.failSnapshot) return json({ error: { message: 'daemon unavailable' } }, 503);
      return json({
        data: server.run.projectId ? [{ run: server.run, halt: server.halt }] : [],
      });
    }
    if (url.endsWith('/activate') && method === 'POST') return json({ data: {} });
    // One run, held by the project `server.run` names; another project has none.
    const runRoute = /^\/api\/projects\/([^/]+)\/run(?:\/(halt|start|resolve))?$/.exec(url);
    if (runRoute) {
      const [, project, action] = runRoute;
      if (action === 'start' && method === 'POST')
        return json(server.start.body, server.start.status);
      if (server.run.projectId !== project)
        return json({ error: { message: 'no run' } }, method === 'GET' ? 404 : 409);
      if (!action) return json({ data: server.run });
      if (action === 'halt')
        return json({ data: { isHalted: Boolean(server.halt), currentHalt: server.halt } });
      if (action === 'resolve' && method === 'POST') {
        server.halt = null;
        server.run = { ...server.run, state: 'running', haltReason: null };
        return json({ data: { message: 'resumed', run: server.run } });
      }
    }
    if (url.startsWith('/api/queue?projectId=p2'))
      return json({ data: { items: itemsFor(['B1'], 'Open') } });
    if (url.startsWith('/api/queue?'))
      return json({
        data: { items: server.rowStatus ? itemsFor(['A1', 'A2'], server.rowStatus) : ITEMS },
      });
    if (url === '/api/pipelines') return json({ data: [{ id: 'standard', name: 'Standard' }] });
    if (url.startsWith('/api/projects/')) return json({ data: { catalog: { milestones: [] } } });
    return json({ error: { message: `unexpected ${method} ${url}` } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const activePhase = () =>
  document.querySelector('[aria-current="step"]')?.getAttribute('data-testid') ?? null;

const renderApp = (tab: 'cockpit' | 'queue' = 'cockpit') =>
  render(<App initialProject={PROJECT.id} projects={[PROJECT, OTHER]} initialTab={tab} />);

const poll = async (times = 1) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(RUN_POLL_INTERVAL_MS * times + 50);
  });
};

describe('cockpit driven by server run state (#M6.3·1)', () => {
  let server: Server;

  beforeEach(() => {
    // Installed before mounting, so the cockpit's own refresh interval runs on these timers.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server = {
      run: { ...idle },
      halt: null,
      start: { status: 202, body: { data: {} } },
      calls: [],
    };
    installServer(server);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('moves the phase only when a server refresh reports a new one', async () => {
    server.run = { ...idle, state: 'running', projectId: 'p1', taskId: 'A1', phase: 'implement' };
    renderApp();
    await waitFor(() => expect(activePhase()).toBe('stage-step-implement'));

    // Well past the old 1.5 s simulation tick and several polls: nothing moves on its own.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_POLL_INTERVAL_MS * 3);
    });
    expect(activePhase()).toBe('stage-step-implement');

    server.run = { ...server.run, phase: 'review' };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_POLL_INTERVAL_MS + 50);
    });
    await waitFor(() => expect(activePhase()).toBe('stage-step-review'));
  });

  it('restores the active task and phase from the server on load', async () => {
    server.run = { ...idle, state: 'running', projectId: 'p1', taskId: 'A2', phase: 'review' };
    renderApp();
    await waitFor(() => expect(screen.getByTestId('cockpit-task-id').textContent).toContain('A2'));
    expect(activePhase()).toBe('stage-step-review');
    expect(screen.getByTestId('cockpit-status-running')).toBeTruthy();
  });

  it('opens the halt modal from a halted server run on load', async () => {
    server.run = {
      ...idle,
      state: 'halted',
      projectId: 'p1',
      taskId: 'A1',
      phase: 'implement',
      haltReason: 'HARNESS_EXECUTION_FAILED',
    };
    server.halt = {
      taskId: 'A1',
      reason: 'HARNESS_EXECUTION_FAILED',
      message: 'Harness exited with code 1',
      timestamp: '2026-09-28T10:00:00.000Z',
    };
    renderApp();
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-message').textContent).toBe(
        'Harness exited with code 1',
      ),
    );
    expect(screen.getByTestId('halt-modal-reason-meta').textContent).toContain(
      'HARNESS_EXECUTION_FAILED',
    );
    await waitFor(() =>
      expect(screen.getByTestId('halt-modal-dialog').hasAttribute('open')).toBe(true),
    );
  });

  it('after a retry, the cockpit follows the server instead of advancing on its own', async () => {
    server.run = {
      ...idle,
      state: 'halted',
      projectId: 'p1',
      taskId: 'A1',
      phase: 'implement',
      haltReason: 'HARNESS_EXECUTION_FAILED',
    };
    server.halt = {
      taskId: 'A1',
      reason: 'HARNESS_EXECUTION_FAILED',
      message: 'Harness exited with code 1',
      timestamp: '2026-09-28T10:00:00.000Z',
    };
    renderApp();
    await waitFor(() => expect(screen.getByTestId('halt-resolve-retry-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('halt-resolve-retry-btn'));
    await waitFor(() => expect(server.calls).toContain('POST /api/projects/p1/run/resolve'));
    await waitFor(() => expect(screen.getByTestId('cockpit-status-running')).toBeTruthy());
    expect(activePhase()).toBe('stage-step-implement');
    expect(screen.getByTestId('cockpit-task-id').textContent).toContain('A1');
  });

  it('ignores a run that belongs to another project', async () => {
    server.run = { ...idle, state: 'running', projectId: 'other', taskId: 'A1', phase: 'review' };
    renderApp('queue');
    await waitFor(() => expect(server.calls).toContain('GET /api/runs'));
    await waitFor(() => expect(screen.getByTestId('queue-status-badge').textContent).toBe('Idle'));
  });

  it('start asks the daemon and a refused start never shows a run', async () => {
    server.start = {
      status: 409,
      body: {
        error: { message: 'Queue preflight failed: Git working tree has uncommitted changes' },
      },
    };
    renderApp('queue');
    await waitFor(() => expect(screen.getAllByText('Task A1').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId('queue-start-btn'));
    await waitFor(() => expect(server.calls).toContain('POST /api/projects/p1/run/start'));
    await waitFor(() =>
      expect(screen.getByText(/Queue preflight failed: Git working tree/)).toBeTruthy(),
    );
    expect(screen.getByTestId('queue-status-badge').textContent).toBe('Idle');
  });

  it('shows a started run only once the server reports it, and never QA before completion', async () => {
    renderApp('queue');
    await waitFor(() => expect(screen.getAllByText('Task A1').length).toBeGreaterThan(0));
    server.run = { ...idle, state: 'running', projectId: 'p1', taskId: 'A1', phase: 'refine' };
    fireEvent.click(screen.getByTestId('queue-start-btn'));
    await waitFor(() => expect(server.calls).toContain('POST /api/projects/p1/run/start'));
    await waitFor(() =>
      expect(screen.getByTestId('queue-status-badge').textContent).toContain('Running'),
    );
    const startIndex = server.calls.indexOf('POST /api/projects/p1/run/start');
    expect(server.calls.slice(startIndex + 1)).toContain('GET /api/runs');

    server.run = {
      ...server.run,
      state: 'completed',
      taskId: null,
      phase: null,
      completedTasks: 2,
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_POLL_INTERVAL_MS + 50);
    });
    await waitFor(() =>
      expect(screen.getByTestId('queue-status-badge').textContent).toBe('Completed'),
    );
  });

  it('a new run shows no leftover QA from the completed run before it', async () => {
    server.run = { ...idle, runId: 'r1', state: 'completed', projectId: 'p1', completedTasks: 2 };
    renderApp();
    await waitFor(() => expect(server.calls).toContain('GET /api/runs'));
    // A completed run names no task, so the header is on standby rather than showing QA.
    await waitFor(() => expect(screen.getByTestId('cockpit-header-standby')).toBeTruthy());

    // What start() reports until its first dispatch: running, no task, no phase.
    server.run = { ...idle, runId: 'r2', state: 'running', projectId: 'p1' };
    fireEvent.click(screen.getByTestId('nav-tab-queue'));
    await waitFor(() => expect(screen.getAllByText('Task A1').length).toBeGreaterThan(0));
    // After a completed run the control reads Restart; it asks the daemon all the same.
    fireEvent.click(screen.getByTestId('queue-restart-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('queue-status-badge').textContent).toContain('Running'),
    );
    fireEvent.click(screen.getByTestId('nav-tab-cockpit'));
    // Standby until the server names a task: no guessed first row, and no QA step.
    await waitFor(() => expect(screen.getByTestId('cockpit-header-standby')).toBeTruthy());
    expect(activePhase()).not.toBe('stage-step-qa');

    server.run = { ...server.run, taskId: 'A2', phase: 'refine' };
    await poll();
    await waitFor(() => expect(screen.getByTestId('cockpit-task-id').textContent).toContain('A2'));
    expect(activePhase()).toBe('stage-step-refine');
  });

  it('switching to a project with no run shows no leftover QA', async () => {
    server.run = { ...idle, runId: 'r1', state: 'completed', projectId: 'p1', completedTasks: 2 };
    renderApp();
    await waitFor(() => expect(server.calls).toContain('GET /api/runs'));
    await waitFor(() => expect(screen.getByTestId('cockpit-header-standby')).toBeTruthy());
    fireEvent.change(screen.getByTestId('project-selector'), { target: { value: 'p2' } });
    await waitFor(() => expect(server.calls).toContain('GET /api/queue?projectId=p2'));
    await waitFor(() => expect(screen.getByTestId('cockpit-task-id').textContent).toContain('B1'));
    // p2 has no run: its first task shows nothing checked off and no QA.
    expect(activePhase()).not.toBe('stage-step-qa');
    expect(screen.queryByText('Approved (QA)')).toBeNull();
  });

  it('shows a failed refresh in the cockpit and clears it once the daemon answers', async () => {
    server.run = { ...idle, state: 'running', projectId: 'p1', taskId: 'A1', phase: 'implement' };
    renderApp();
    await waitFor(() => expect(activePhase()).toBe('stage-step-implement'));
    server.failSnapshot = true;
    await poll();
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-run-state-error').textContent).toContain(
        'daemon unavailable',
      ),
    );
    server.failSnapshot = false;
    await poll();
    await waitFor(() => expect(screen.queryByTestId('cockpit-run-state-error')).toBeNull());
  });

  it('reloads the queue rows when the server run completes', async () => {
    server.run = {
      ...idle,
      runId: 'r1',
      state: 'running',
      projectId: 'p1',
      taskId: 'A2',
      phase: 'finalize',
    };
    renderApp('queue');
    await waitFor(() => expect(screen.getByTestId('queue-row-A1').textContent).toContain('Open'));
    server.rowStatus = 'Done';
    server.run = {
      ...server.run,
      state: 'completed',
      taskId: null,
      phase: null,
      completedTasks: 2,
    };
    await poll();
    await waitFor(() => expect(screen.getByTestId('queue-row-A1').textContent).toContain('Done'));
    expect(screen.getByTestId('queue-row-A2').textContent).toContain('Done');
  });

  it('does not show completion while the server run is still going', async () => {
    server.run = { ...idle, state: 'running', projectId: 'p1', taskId: 'A2', phase: 'finalize' };
    renderApp();
    // Finalize runs on a report the review already moved to QA, so the QA step is the active one.
    await waitFor(() => expect(activePhase()).toBe('stage-step-qa'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUN_POLL_INTERVAL_MS * 4);
    });
    expect(screen.queryByTestId('cockpit-status-completed')).toBeNull();
    expect(screen.getByTestId('cockpit-status-running')).toBeTruthy();
  });
});
