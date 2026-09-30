// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { App } from '../ui/src/App.js';
import { CockpitHeader } from '../ui/src/components/CockpitHeader.js';
import { HarnessRegistryView } from '../ui/src/components/HarnessRegistryView.js';
import { QueueTable } from '../ui/src/components/QueueTable.js';
import {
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

function catalogWith(status: string) {
  return {
    milestones: [
      {
        groups: [
          {
            id: 'm6.3',
            title: 'M6.3 — Live cockpit',
            tasks: [{ id: 'M6.3·9', title: 'Live task', status, type: 'task', href: 'm6/t.html' }],
          },
        ],
      },
    ],
  };
}

const SECOND_PRESET = {
  id: 'economy',
  name: 'Economy Local',
  isDefault: false,
  refine: { harness: 'opencode', model: 'gemma-4-26b' },
  implement: { harness: 'opencode', model: 'gemma-4-26b' },
  review: { harness: 'claude', model: 'opus', effort: 'max' },
  rework: { harness: 'opencode', model: 'gemma-4-26b' },
};

describe('cockpit lists come from the daemon (#M6.3·2)', () => {
  afterEach(() => resetFakeDaemon());

  it('shows the registered projects and the active project catalog', async () => {
    const daemon = installFakeDaemon({
      projects: [
        { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true },
        { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: false },
      ],
      catalog: catalogWith('Open'),
    });
    await renderLiveApp(daemon, { initialTab: 'queue' });
    await waitFor(() => expect(screen.getByTestId('project-option-p2')).toBeTruthy());
    expect(screen.getByTestId('project-option-p1').textContent).toContain('Project One');
    expect(daemon.calls).toContain('GET /api/projects/p1/catalogs');

    fireEvent.click(screen.getByTestId('empty-stage-tasks-btn'));
    await waitFor(() => expect(screen.getByTestId('drawer-task-item-M6.3·9')).toBeTruthy());
    expect(screen.getByTestId('drawer-task-item-M6.3·9').textContent).toContain('Live task');
  });

  it('shows the discovery issues the daemon reports with the catalog', async () => {
    const message = 'Duplicate ID 184 in 2 files: m3/task-184-a.html, m4/task-184-b.html';
    const daemon = installFakeDaemon({
      catalog: {
        ...catalogWith('Open'),
        warnings: [
          {
            kind: 'duplicate-id',
            id: '184',
            files: ['m3/task-184-a.html', 'm4/task-184-b.html'],
            message,
          },
        ],
      },
    });
    await renderLiveApp(daemon, { initialTab: 'queue' });
    fireEvent.click(screen.getByTestId('empty-stage-tasks-btn'));
    await waitFor(() => expect(screen.getByTestId('drawer-task-item-M6.3·9')).toBeTruthy());
    const notice = screen.getByTestId('drawer-catalog-issues');
    expect(notice.textContent).toContain('1 catalog issue');
    expect(notice.textContent).toContain(message);
  });

  it('shows the plain-string warnings of a daemon built before structured issues', async () => {
    const daemon = installFakeDaemon({
      catalog: {
        ...catalogWith('Open'),
        warnings: ['Skipped m1/task-x.html: missing ID in the report header', 42, null],
      },
    });
    await renderLiveApp(daemon, { initialTab: 'queue' });
    fireEvent.click(screen.getByTestId('empty-stage-tasks-btn'));
    await waitFor(() => expect(screen.getByTestId('drawer-task-item-M6.3·9')).toBeTruthy());
    const notice = screen.getByTestId('drawer-catalog-issues');
    expect(notice.textContent).toContain('1 catalog issue');
    expect(notice.textContent).toContain('Skipped m1/task-x.html: missing ID in the report header');
  });

  it('shows no issue notice when the daemon sends no warnings', async () => {
    const daemon = installFakeDaemon({ catalog: catalogWith('Open') });
    await renderLiveApp(daemon, { initialTab: 'queue' });
    fireEvent.click(screen.getByTestId('empty-stage-tasks-btn'));
    await waitFor(() => expect(screen.getByTestId('drawer-task-item-M6.3·9')).toBeTruthy());
    expect(screen.queryByTestId('drawer-catalog-issues')).toBeNull();
  });

  it('re-reads the catalog when the drawer reopens, so external badge edits show', async () => {
    const daemon = installFakeDaemon({ catalog: catalogWith('Open') });
    await renderLiveApp(daemon, { initialTab: 'queue' });
    fireEvent.click(screen.getByTestId('empty-stage-tasks-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('drawer-task-item-M6.3·9').textContent).toContain('Open'),
    );
    fireEvent.click(screen.getByTestId('drawer-close-btn'));

    daemon.catalog = catalogWith('Ready');
    fireEvent.click(screen.getByTestId('empty-stage-tasks-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('drawer-task-item-M6.3·9').textContent).toContain('Ready'),
    );
    expect(daemon.calls.filter((call) => call === 'GET /api/projects/p1/catalogs')).toHaveLength(3);
  });

  it('offers the saved presets per queue item and persists a change', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1) });
    daemon.pipelines.push(SECOND_PRESET);
    await renderLiveApp(daemon, { initialTab: 'queue' });
    const select = (await screen.findByTestId('pipeline-select-M4.2·1')) as HTMLSelectElement;
    await waitFor(() => expect(within(select).getByText('Economy Local')).toBeTruthy());
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      'Standard Drain',
      'Economy Local',
    ]);
    expect(select.value).toBe('standard');

    fireEvent.change(select, { target: { value: 'economy' } });
    await waitFor(() => expect(daemon.calls).toContain('PUT /api/queue/q1/pipeline'));
  });

  it('shows the new review round limit once a started task is reassigned (M7.1·3)', async () => {
    const started = stagedItems(1).map((item) => ({
      ...item,
      pipelineSnapshot: { maxReviewRounds: 3 },
    }));
    const daemon = installFakeDaemon({ items: started as ReturnType<typeof stagedItems> });
    daemon.pipelines[0] = { ...daemon.pipelines[0], maxReviewRounds: 3 };
    daemon.pipelines.push({ ...SECOND_PRESET, maxReviewRounds: 5 });
    await renderLiveApp(daemon, {
      initialTab: 'queue',
      initialReviewHistoryOpen: true,
      initialReviewHistory: {
        rounds: [],
        totalRounds: 3,
        failedRounds: 3,
        isApproved: false,
        comments: [],
        inlineComments: [],
        generalComments: [],
      },
    });
    const select = (await screen.findByTestId('pipeline-select-M4.2·1')) as HTMLSelectElement;
    await waitFor(() => expect(within(select).getByText('Economy Local')).toBeTruthy());
    expect(screen.getByTestId('metric-failed-rounds').textContent).toBe('3 / 3');

    fireEvent.change(select, { target: { value: 'economy' } });

    await waitFor(() => expect(daemon.calls).toContain('PUT /api/queue/q1/pipeline'));
    await waitFor(() =>
      expect(screen.getByTestId('metric-failed-rounds').textContent).toBe('3 / 5'),
    );
  });

  it('lists the saved presets and their stages on the Pipelines tab', async () => {
    const daemon = installFakeDaemon();
    daemon.pipelines.push(SECOND_PRESET);
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    await waitFor(() => expect(screen.getByTestId('pipeline-preset-card-economy')).toBeTruthy());
    expect(screen.getByTestId('pipeline-preset-card-standard').textContent).toContain(
      'Standard Drain',
    );
    expect(screen.getByTestId('pipeline-stage-economy-review').textContent).toBe(
      'review: claude · opus · max',
    );
    expect(screen.queryByText('Standard Autonomous Drain')).toBeNull();
  });

  it('names the running task pipeline by its saved preset', async () => {
    const daemon = installFakeDaemon({
      items: stagedItems(1),
      run: { ...IDLE_RUN, state: 'running', projectId: 'p1', taskId: 'M4.2·1', phase: 'refine' },
    });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    await waitFor(() =>
      expect(screen.getByTestId('cockpit-pipeline-badge').textContent).toContain('Standard Drain'),
    );
  });

  it('shows empty or error states, never samples, when the daemon is unreachable', async () => {
    const daemon = installFakeDaemon({ down: true });
    const view = render(<App initialTab="queue" />);
    await waitFor(() => expect(daemon.calls).toContain('GET /api/pipelines'));
    await waitFor(() => expect(screen.getByTestId('queue-empty-state')).toBeTruthy());

    fireEvent.click(screen.getByTestId('nav-tab-pipelines'));
    await waitFor(() => expect(screen.getByText(/^Pipelines:/)).toBeTruthy());
    expect(screen.queryByTestId(/^pipeline-preset-card-/)).toBeNull();

    fireEvent.click(screen.getByTestId('nav-tab-settings'));
    await waitFor(() => expect(screen.getByTestId('cli-harness-empty')).toBeTruthy());
    await waitFor(() =>
      expect(screen.getByTestId('cli-harness-empty').textContent).toBe(
        'Harness probe unavailable.',
      ),
    );
    expect(screen.getByTestId('homelab-empty').textContent).toBe('Home-lab health unavailable.');
    expect(view.container.innerHTML).not.toMatch(
      /cli-harness-card-|homelab-server-card-|M4\.2·|triple-check|Standard Autonomous Drain/,
    );
  });

  it('a queue table given no presets offers no made-up pipelines', () => {
    render(
      <QueueTable
        items={stagedItems(1).map((item) => ({ ...item, assignedPipeline: undefined }))}
      />,
    );
    const select = screen.getByTestId('pipeline-select-M4.2·1') as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(['No pipeline']);
  });

  it('a harness registry with no probe results shows no sample harnesses', () => {
    render(<HarnessRegistryView autoFetch={false} />);
    expect(screen.getByTestId('cli-harness-empty')).toBeTruthy();
    expect(screen.queryAllByTestId(/^cli-harness-card-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^homelab-server-card-/)).toHaveLength(0);
  });

  it('shows the drawer loading while the catalog reloads, and its error if the reload fails', async () => {
    const daemon = installFakeDaemon({ catalog: catalogWith('Open') });
    await renderLiveApp(daemon, { initialTab: 'cockpit' });
    daemon.hold('/api/projects/p1/catalogs');
    fireEvent.click(screen.getByTestId('stage-demo-task-btn'));
    await waitFor(() => expect(screen.getByTestId('drawer-loading')).toBeTruthy());
    expect(screen.queryByTestId('drawer-empty-msg')).toBeNull();
    daemon.down = true;
    daemon.release('/api/projects/p1/catalogs');
    // Opened from the cockpit: the failure shows inside the drawer, not only on the Queue tab.
    await waitFor(() =>
      expect(screen.getByTestId('drawer-error').textContent).toContain('Catalog unavailable'),
    );
    expect(screen.queryByTestId('drawer-empty-msg')).toBeNull();
  });

  it('shows a loading state on the Pipelines tab until the presets arrive', async () => {
    const daemon = installFakeDaemon();
    daemon.hold('/api/pipelines');
    render(<App initialTab="pipelines" />);
    await waitFor(() => expect(daemon.calls).toContain('GET /api/pipelines'));
    expect(screen.getByTestId('pipeline-presets-loading')).toBeTruthy();
    expect(screen.queryByTestId('pipeline-presets-empty')).toBeNull();
    daemon.release('/api/pipelines');
    await waitFor(() => expect(screen.getByTestId('pipeline-preset-card-standard')).toBeTruthy());
    expect(screen.queryByTestId('pipeline-presets-loading')).toBeNull();
  });

  it('says so when the daemon has no pipeline presets saved', async () => {
    const daemon = installFakeDaemon({ pipelines: [] });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-presets-empty').textContent).toBe(
        'No pipeline presets are saved.',
      ),
    );
  });

  it('shows the harness registry probing while the probe is in flight', async () => {
    const daemon = installFakeDaemon();
    daemon.hold('/api/harnesses');
    render(<HarnessRegistryView />);
    await waitFor(() =>
      expect(screen.getByTestId('cli-harness-empty').textContent).toBe(
        'Probing local CLI harnesses…',
      ),
    );
    daemon.release('/api/harnesses');
    await waitFor(() =>
      expect(screen.getByTestId('cli-harness-empty').textContent).toBe(
        'No harness probe results yet.',
      ),
    );
  });

  it('never names a made-up pipeline for an unassigned task', () => {
    const html = renderToString(
      <CockpitHeader
        activeTask={{ ...stagedItems(1)[0], assignedPipeline: undefined }}
        currentPhase="refine"
        isExecuting
      />,
    );
    expect(html).toMatch(/cockpit-pipeline-name">Unassigned</);
  });

  it('keeps no sample-data constants or demo props in the UI source', () => {
    const root = path.resolve(import.meta.dirname, '../ui/src');
    const files = fs
      .readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file));
    const offenders = files.filter((file) =>
      /DEFAULT_PIPELINE_OPTIONS|DEFAULT_CLI_HARNESSES|DEFAULT_HOMELAB_SERVERS|initialQueueCount|initialHalted\b|initialExecuting|initialPaused/.test(
        fs.readFileSync(path.join(root, file), 'utf8'),
      ),
    );
    expect(files.length).toBeGreaterThan(10);
    expect(offenders).toEqual([]);
  });
});
