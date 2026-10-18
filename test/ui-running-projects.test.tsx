// @vitest-environment happy-dom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

const THREE_PROJECTS = [
  { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: false },
  { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: true },
  { id: 'p3', name: 'Project Three', path: '/repo/p3', isActive: false },
];

const running = (projectId: string, taskId: string, phase: string) => ({
  ...IDLE_RUN,
  state: 'running' as const,
  runId: `run-${projectId}`,
  projectId,
  taskId,
  phase,
});

/** Project Two selected; Project One and Project Three each have a run under way. */
function daemonWithTwoRuns(limit = 2) {
  return installFakeDaemon({
    projects: THREE_PROJECTS,
    activeProjectId: 'p2',
    items: stagedItems(2),
    maxRunningProjects: limit,
    run: running('p1', 'M4.2·1', 'implement'),
    otherRuns: [{ run: running('p3', 'M7.1·2', 'review'), halt: null }],
  });
}

/** The halt dialog stays in the page when closed: only its `open` attribute says it shows. */
const dialogOpen = () => screen.queryByTestId('halt-modal-dialog')?.hasAttribute('open') ?? false;

const chipOf = (projectId: string) =>
  screen
    .getAllByTestId('run-chip')
    .find((chip) => chip.getAttribute('data-project-id') === projectId)!;

describe('every running project in the cockpit (M10.3·6)', () => {
  afterEach(() => resetFakeDaemon());

  it('shows one chip per run, each opening and controlling its own project', async () => {
    const daemon = daemonWithTwoRuns();
    await renderLiveApp(daemon, { initialTab: 'queue' });

    await waitFor(() => expect(screen.getAllByTestId('run-chip')).toHaveLength(2));
    expect(within(chipOf('p1')).getByTestId('run-chip-project').textContent).toBe('Project One');
    expect(within(chipOf('p1')).getByTestId('run-chip-detail').textContent).toContain('implement');
    expect(within(chipOf('p3')).getByTestId('run-chip-project').textContent).toBe('Project Three');
    expect(within(chipOf('p3')).getByTestId('run-chip-detail').textContent).toContain('review');

    // Each chip's controls go to its own project's run.
    fireEvent.click(within(chipOf('p3')).getByTestId('run-chip-pause'));
    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p3/run/pause'));
    expect(daemon.calls).not.toContain('POST /api/projects/p1/run/pause');
    await waitFor(() =>
      expect(within(chipOf('p3')).getByTestId('run-chip-state').textContent).toBe('Paused'),
    );
    expect(within(chipOf('p1')).getByTestId('run-chip-state').textContent).toBe('Running');

    // Each chip opens its own project's cockpit.
    fireEvent.click(within(chipOf('p3')).getByTestId('run-chip-open'));
    await waitFor(() => expect(daemon.calls).toContain('POST /api/projects/p3/activate'));
    await screen.findByTestId('view-cockpit');
    expect(daemon.activeProjectId).toBe('p3');
    const asked = daemon.calls.length;
    fireEvent.click(within(chipOf('p1')).getByTestId('run-chip-open'));
    await waitFor(() => expect(daemon.activeProjectId).toBe('p1'));
    // Settled: p1's cockpit is shown and its run was read again, so nothing is left in flight.
    await screen.findByTestId('view-cockpit');
    await waitFor(() =>
      expect(daemon.calls.slice(asked)).toContain('GET /api/projects/p1/run/availability'),
    );
  });

  it('raises a notice for a halt in a project that is not selected, which opens it', async () => {
    const daemon = daemonWithTwoRuns();
    daemon.run = { ...daemon.run, state: 'halted', haltReason: 'STATUS_UNCHANGED' };
    daemon.halt = {
      taskId: 'M4.2·1',
      reason: 'STATUS_UNCHANGED',
      message: 'Implement left the report In progress',
      timestamp: '2026-10-16T12:00:00.000Z',
    };
    await renderLiveApp(daemon, { initialTab: 'queue' });

    const notice = await screen.findByTestId('halt-notice');
    expect(notice.getAttribute('data-project-id')).toBe('p1');
    expect(notice.textContent).toContain(
      'Project One halted: Implement left the report In progress',
    );
    // Only the halted project has one; the dialog is not open here.
    expect(screen.getAllByTestId('halt-notice')).toHaveLength(1);
    expect(dialogOpen()).toBe(false);

    fireEvent.click(within(notice).getByTestId('halt-notice-open'));
    await waitFor(() => expect(daemon.activeProjectId).toBe('p1'));
    // In its own project the halt opens the dialog, and the notice goes.
    await waitFor(() => expect(dialogOpen()).toBe(true), { timeout: 5_000 });
    await waitFor(() => expect(screen.queryByTestId('halt-notice')).toBeNull());
  });

  it('drops the notice once the run is no longer halted', async () => {
    const daemon = daemonWithTwoRuns();
    daemon.otherRuns = [
      {
        run: { ...running('p3', 'M7.1·2', 'review'), state: 'halted' },
        halt: { reason: 'AGENT_HALTED', message: 'Review asked a question', taskId: 'M7.1·2' },
      },
    ];
    await renderLiveApp(daemon, { initialTab: 'queue' });
    await screen.findByTestId('halt-notice');

    daemon.otherRuns = [{ run: running('p3', 'M7.1·2', 'review'), halt: null }];
    await waitFor(() => expect(screen.queryByTestId('halt-notice')).toBeNull(), {
      timeout: 5_000,
    });
  });

  it("enables Start below the limit and disables it with the daemon's reason at the limit", async () => {
    // One run elsewhere, limit 2: Start is free.
    const below = installFakeDaemon({
      projects: THREE_PROJECTS,
      activeProjectId: 'p2',
      items: stagedItems(2),
      maxRunningProjects: 2,
      run: running('p1', 'M4.2·1', 'implement'),
    });
    await renderLiveApp(below, { initialTab: 'queue' });
    await waitFor(() => expect(below.calls).toContain('GET /api/projects/p2/run/availability'));
    const start = (await screen.findByTestId('queue-start-btn')) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(screen.queryByTestId('queue-start-blocked')).toBeNull();
    resetFakeDaemon();

    // Two runs elsewhere, limit 2: Start waits, saying why.
    const at = daemonWithTwoRuns(2);
    await renderLiveApp(at, { initialTab: 'queue' });
    const reason =
      'The limit of 2 running projects is reached: "Project One" (p1), "Project Three" (p3)';
    await waitFor(() => expect(screen.getByTestId('queue-start-blocked').textContent).toBe(reason));
    const blocked = screen.getByTestId('queue-start-btn') as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(blocked.title).toBe(reason);
  });

  it("disables Start with the daemon's reason when another run holds the repository", async () => {
    const daemon = daemonWithTwoRuns(5);
    daemon.availability = {
      canStart: false,
      reason: 'Repository /repo is held by the queue run of project "Project One" (p1)',
    };
    await renderLiveApp(daemon, { initialTab: 'queue' });
    await waitFor(() =>
      expect(screen.getByTestId('queue-start-blocked').textContent).toBe(
        'Repository /repo is held by the queue run of project "Project One" (p1)',
      ),
    );
    expect((screen.getByTestId('queue-start-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('reads and changes the limit on running projects in Settings', async () => {
    const daemon = installFakeDaemon({ projects: THREE_PROJECTS, activeProjectId: 'p2' });
    await renderLiveApp(daemon, { initialTab: 'settings' });

    const field = (await screen.findByTestId('running-projects-limit')) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe('1'));
    fireEvent.change(field, { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('running-projects-save'));
    await waitFor(() => expect(daemon.maxRunningProjects).toBe(3));
    expect(daemon.bodies['PUT /api/settings']).toEqual([{ maxRunningProjects: 3 }]);

    // A refused value shows the daemon's reason and saves nothing.
    fireEvent.change(field, { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('running-projects-save'));
    expect((await screen.findByTestId('running-projects-error')).textContent).toBe(
      'The limit on running projects must be a whole number of at least 1',
    );
    expect(daemon.maxRunningProjects).toBe(3);
  });

  it.each(['halted', 'paused'] as const)(
    'asks the daemon again once the limit is raised, also while the other run is %s',
    async (state) => {
      const daemon = installFakeDaemon({
        projects: THREE_PROJECTS,
        activeProjectId: 'p2',
        items: stagedItems(2),
        maxRunningProjects: 1,
        run: { ...running('p1', 'M4.2·1', 'implement'), state },
        halt:
          state === 'halted'
            ? { taskId: 'M4.2·1', reason: 'STATUS_UNCHANGED', message: 'Implement stopped' }
            : null,
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() =>
        expect(screen.getByTestId('queue-start-blocked').textContent).toBe(
          'A queue run is already active for project "Project One" (p1)',
        ),
      );

      fireEvent.click(screen.getByTestId('nav-tab-settings'));
      const field = (await screen.findByTestId('running-projects-limit')) as HTMLInputElement;
      await waitFor(() => expect(field.value).toBe('1'));
      const asked = daemon.calls.filter(
        (call) => call === 'GET /api/projects/p2/run/availability',
      ).length;
      fireEvent.change(field, { target: { value: '2' } });
      fireEvent.click(screen.getByTestId('running-projects-save'));
      await waitFor(() => expect(daemon.maxRunningProjects).toBe(2));
      // No run is moving, so nothing polls: the save itself asks again.
      await waitFor(() =>
        expect(
          daemon.calls.filter((call) => call === 'GET /api/projects/p2/run/availability').length,
        ).toBeGreaterThan(asked),
      );

      fireEvent.click(screen.getByTestId('nav-tab-queue'));
      const start = (await screen.findByTestId('queue-start-btn')) as HTMLButtonElement;
      await waitFor(() => expect(start.disabled).toBe(false));
      expect(screen.queryByTestId('queue-start-blocked')).toBeNull();
    },
  );

  it('opens the halt dialog from the notice even after the owner closed it', async () => {
    const daemon = daemonWithTwoRuns();
    daemon.run = { ...daemon.run, state: 'halted', haltReason: 'STATUS_UNCHANGED' };
    daemon.halt = {
      taskId: 'M4.2·1',
      reason: 'STATUS_UNCHANGED',
      message: 'Implement left the report In progress',
      timestamp: '2026-10-16T12:00:00.000Z',
    };
    await renderLiveApp(daemon, { initialTab: 'queue' });

    fireEvent.click(
      within(await screen.findByTestId('halt-notice')).getByTestId('halt-notice-open'),
    );
    await waitFor(() => expect(dialogOpen()).toBe(true), { timeout: 5_000 });
    fireEvent.click(await screen.findByTestId('halt-modal-close-btn'));
    await waitFor(() => expect(dialogOpen()).toBe(false));

    // Back to another project, then the notice again: the same halt opens again.
    fireEvent.change(screen.getByTestId('project-selector'), { target: { value: 'p2' } });
    await waitFor(() => expect(daemon.activeProjectId).toBe('p2'));
    fireEvent.click(
      within(await screen.findByTestId('halt-notice')).getByTestId('halt-notice-open'),
    );
    await waitFor(() => expect(daemon.activeProjectId).toBe('p1'));
    await waitFor(() => expect(dialogOpen()).toBe(true), { timeout: 5_000 });
  });

  it('shows what a waiting run waits for on its chip', async () => {
    const daemon = daemonWithTwoRuns();
    daemon.otherRuns = [
      {
        run: {
          ...running('p3', 'M7.1·2', 'refine'),
          waitingFor: 'Waiting for a free slot on home-lab server "llm-server" (1 of 1 in use)',
        },
        halt: null,
      },
    ];
    await renderLiveApp(daemon, { initialTab: 'queue' });
    await waitFor(() => expect(screen.getAllByTestId('run-chip')).toHaveLength(2));
    expect(within(chipOf('p3')).getByTestId('run-chip-detail').textContent).toBe(
      'Waiting for a free slot on home-lab server "llm-server" (1 of 1 in use)',
    );
    expect(within(chipOf('p1')).getByTestId('run-chip-detail').textContent).toContain('implement');
  });
});
