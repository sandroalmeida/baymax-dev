// @vitest-environment happy-dom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

const TWO_PROJECTS = [
  { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: false },
  { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: true },
];

/** A run of Project One while Project Two is the one selected. */
function daemonWithRunElsewhere() {
  return installFakeDaemon({
    projects: TWO_PROJECTS,
    activeProjectId: 'p2',
    items: stagedItems(2),
    run: {
      ...IDLE_RUN,
      state: 'running',
      runId: 'r1',
      projectId: 'p1',
      taskId: 'M4.2·1',
      phase: 'implement',
    },
  });
}

describe('the running queue kept in view while another project is selected (M10.2·4)', () => {
  afterEach(() => resetFakeDaemon());

  it('shows the running project, its task and phase on every tab', async () => {
    const daemon = daemonWithRunElsewhere();
    await renderLiveApp(daemon, { initialTab: 'queue' });

    for (const tab of ['queue', 'cockpit', 'settings', 'costs']) {
      fireEvent.click(screen.getByTestId(`nav-tab-${tab}`));
      const chip = await screen.findByTestId('run-chip');
      expect(chip.getAttribute('aria-label')).toBe('Running queue run: Project One');
      expect(screen.getByTestId('run-chip-project').textContent).toBe('Project One');
      expect(screen.getByTestId('run-chip-detail').textContent).toContain('implement');
    }
    // The selection did not follow the run.
    expect(daemon.activeProjectId).toBe('p2');
  });

  it('shows no chip when no run is under way', async () => {
    const daemon = installFakeDaemon({ projects: TWO_PROJECTS, activeProjectId: 'p2' });
    await renderLiveApp(daemon, { initialTab: 'queue' });
    expect(screen.queryByTestId('run-chip')).toBeNull();
  });

  it("disables Start on the selected project's queue and names the running project", async () => {
    const daemon = daemonWithRunElsewhere();
    await renderLiveApp(daemon, { initialTab: 'queue' });

    const start = (await screen.findByTestId('queue-start-btn')) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    // The daemon's own sentence, from the availability route (M10.3·6).
    expect(start.title).toBe('A queue run is already active for project "Project One" (p1)');
    expect(screen.getByTestId('queue-start-blocked').textContent).toBe(
      'A queue run is already active for project "Project One" (p1)',
    );
    fireEvent.click(start);
    expect(daemon.calls.filter((call) => call.endsWith('/run/start'))).toEqual([]);
  });

  it('pauses, resumes and aborts the run from another project', async () => {
    const daemon = daemonWithRunElsewhere();
    await renderLiveApp(daemon, { initialTab: 'queue' });

    fireEvent.click(await screen.findByTestId('run-chip-pause'));
    await waitFor(() => expect(screen.getByTestId('run-chip-state').textContent).toBe('Paused'));
    expect(daemon.calls).toContain('POST /api/projects/p1/run/pause');

    fireEvent.click(screen.getByTestId('run-chip-resume'));
    await waitFor(() => expect(screen.getByTestId('run-chip-state').textContent).toBe('Running'));
    expect(daemon.calls).toContain('POST /api/projects/p1/run/resume');

    // Abort asks for a second click, then ends the run.
    fireEvent.click(screen.getByTestId('run-chip-abort'));
    expect(daemon.calls).not.toContain('POST /api/projects/p1/run/resolve');
    fireEvent.click(screen.getByTestId('run-chip-abort-confirm'));
    await waitFor(() => expect(screen.queryByTestId('run-chip')).toBeNull());
    expect(daemon.bodies['POST /api/projects/p1/run/resolve']).toEqual([
      { action: 'abort', note: 'Aborted from the run chip' },
    ]);
    expect(daemon.activeProjectId).toBe('p2');
  });

  it('shows a halt of the run that happens while another project is selected', async () => {
    const daemon = daemonWithRunElsewhere();
    await renderLiveApp(daemon, { initialTab: 'queue' });
    await screen.findByTestId('run-chip');

    daemon.run = { ...daemon.run, state: 'halted', haltReason: 'STATUS_UNCHANGED' };
    daemon.halt = {
      taskId: 'M4.2·1',
      reason: 'STATUS_UNCHANGED',
      message: 'Implement left the report In progress',
      timestamp: '2026-10-16T12:00:00.000Z',
    };

    // The chip follows the run on the daemon's poll, without the owner switching projects.
    await waitFor(() => expect(screen.getByTestId('run-chip-state').textContent).toBe('Halted'), {
      timeout: 5_000,
    });
    expect(screen.getByTestId('run-chip-detail').textContent).toBe(
      'Implement left the report In progress',
    );
    expect(screen.queryByTestId('run-chip-pause')).toBeNull();
    expect(daemon.activeProjectId).toBe('p2');
  });

  it("opens the running project's cockpit from the chip", async () => {
    const daemon = daemonWithRunElsewhere();
    await renderLiveApp(daemon, { initialTab: 'settings' });

    fireEvent.click(await screen.findByTestId('run-chip-open'));

    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p1/activate'));
    await screen.findByTestId('view-cockpit');
    expect(daemon.activeProjectId).toBe('p1');
    // The run is the selected project's now: Start is no longer blocked by it.
    expect(screen.getByTestId('run-chip-project').textContent).toBe('Project One');
  });
});
