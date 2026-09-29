import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { App, type AppProps } from '../../ui/src/App.js';
import type { ServerRunStatus } from '../../ui/src/serverRunState.js';

/** Queue items as `GET /api/queue` returns them. */
export function stagedItems(count: number, status = 'Ready') {
  return Array.from({ length: count }, (_, index) => ({
    queueId: `q${index + 1}`,
    id: `M4.2·${index + 1}`,
    title: `Staged Task ${index + 1}`,
    status,
    type: 'feature',
    href: `m4/feature-task-${index + 1}.html`,
    milestoneId: 'm4.2',
    milestoneTitle: 'M4.2',
    order: index + 1,
    assignedPipeline: 'standard',
  }));
}

export const IDLE_RUN: ServerRunStatus = {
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

export interface FakeDaemon {
  projects: Array<{ id: string; name: string; path: string; isActive: boolean }>;
  activeProjectId: string | null;
  items: ReturnType<typeof stagedItems>;
  run: ServerRunStatus;
  halt: Record<string, unknown> | null;
  pipelines: Array<Record<string, unknown>>;
  catalog: { milestones: unknown[] };
  harnesses: unknown[];
  homelab: unknown[];
  /** Every request fails as if the daemon were down. */
  down: boolean;
  /** Requests whose URL starts with a held prefix wait until `release(prefix)`. */
  hold(prefix: string): void;
  release(prefix: string): void;
  calls: string[];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Stubs `fetch` with a daemon whose answers are read from the returned state at request time. */
export function installFakeDaemon(overrides: Partial<FakeDaemon> = {}): FakeDaemon {
  const held = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const daemon: FakeDaemon = {
    projects: [{ id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true }],
    activeProjectId: 'p1',
    items: [],
    run: { ...IDLE_RUN },
    halt: null,
    pipelines: [
      {
        id: 'standard',
        name: 'Standard Drain',
        isDefault: true,
        refine: { harness: 'claude', model: 'opus' },
        implement: { harness: 'codex', model: 'gpt' },
        review: { harness: 'codex', model: 'gpt', effort: 'max' },
        rework: { harness: 'claude', model: 'opus' },
      },
    ],
    catalog: { milestones: [] },
    harnesses: [],
    homelab: [],
    down: false,
    hold(prefix) {
      let resolve = () => {};
      const promise = new Promise<void>((done) => (resolve = done));
      held.set(prefix, { promise, resolve });
    },
    release(prefix) {
      held.get(prefix)?.resolve();
      held.delete(prefix);
    },
    calls: [],
    ...overrides,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      daemon.calls.push(`${method} ${url}`);
      for (const [prefix, gate] of held) if (url.startsWith(prefix)) await gate.promise;
      if (daemon.down) throw new TypeError('Failed to fetch');
      if (url === '/api/projects' && method === 'GET')
        return json({
          data: { projects: daemon.projects, activeProjectId: daemon.activeProjectId },
        });
      if (/^\/api\/projects\/[^/]+\/catalogs$/.test(url))
        return json({ data: { catalog: daemon.catalog } });
      if (url.startsWith('/api/queue?')) return json({ data: { items: daemon.items } });
      if (url === '/api/pipelines') return json({ data: daemon.pipelines });
      if (url === '/api/queue/execution') return json({ data: daemon.run });
      if (url === '/api/queue/halt-status')
        return json({ data: { isHalted: Boolean(daemon.halt), currentHalt: daemon.halt } });
      if (url === '/api/harnesses') return json(daemon.harnesses);
      if (url === '/api/homelab/health') return json({ servers: daemon.homelab });
      if (/^\/api\/queue\/[^/]+\/pipeline$/.test(url) && method === 'PUT')
        return json({ data: { items: daemon.items } });
      return json({ error: { message: `unexpected ${method} ${url}` } }, 404);
    }),
  );
  return daemon;
}

/** Renders the App against the fake daemon and waits until its projects and queue have loaded. */
export async function renderLiveApp(daemon: FakeDaemon, props: AppProps = {}) {
  const view = render(<App {...props} />);
  await waitFor(() => {
    if (!daemon.calls.includes('GET /api/queue/execution')) throw new Error('not hydrated');
    if (daemon.activeProjectId && !daemon.calls.some((call) => call.startsWith('GET /api/queue?')))
      throw new Error('queue not loaded');
  });
  return view;
}

export function resetFakeDaemon() {
  cleanup();
  vi.unstubAllGlobals();
}
