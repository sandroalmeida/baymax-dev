// @vitest-environment happy-dom
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../ui/src/App.js';
import { stageModelWarning } from '../ui/src/components/PipelineListView.js';
import {
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

const stage = (harness: string, model: string, effort?: string) => ({
  harness,
  model,
  ...(effort ? { effort } : {}),
});

const FAST = {
  id: 'fast',
  name: 'Fast Lane',
  isDefault: false,
  maxReviewRounds: 5,
  refine: stage('claude', 'claude-sonnet-5-5', 'medium'),
  implement: stage('codex', 'gpt-6.1-sol', 'medium'),
  review: stage('codex', 'gpt-5-codex', 'high'),
  rework: stage('claude', 'claude-3-opus-latest'),
};
const OLD = {
  id: 'old',
  name: 'Retired Preset',
  isDefault: false,
  archivedAt: '2026-09-30 10:00:00',
  refine: stage('claude', 'opus'),
  implement: stage('codex', 'gpt'),
  review: stage('codex', 'gpt'),
  rework: stage('claude', 'opus'),
};
const CATALOG = [
  {
    harness: 'codex',
    efforts: [],
    models: [
      { model: 'gpt-6.1-sol', verificationStatus: 'verified', stale: false },
      {
        model: 'gpt-5-codex',
        verificationStatus: 'failed',
        verificationError: 'not supported with a ChatGPT account',
        stale: false,
      },
    ],
  },
  {
    harness: 'claude',
    efforts: [],
    models: [{ model: 'claude-3-opus-latest', verificationStatus: 'unverified', stale: true }],
  },
];

const queueOptions = () =>
  Array.from((screen.getByTestId('pipeline-select-M4.2·1') as HTMLSelectElement).options).map(
    (option) => option.textContent,
  );

describe('pipeline list with manage actions (M7.3·1)', () => {
  afterEach(() => resetFakeDaemon());

  it('flags failed and stale catalog models, and nothing the catalog does not list', () => {
    expect(stageModelWarning(FAST.review, CATALOG)).toBe(
      'Model failed verification: not supported with a ChatGPT account',
    );
    expect(stageModelWarning(FAST.rework, CATALOG)).toBe(
      'Model is no longer reported by its harness',
    );
    expect(stageModelWarning(FAST.implement, CATALOG)).toBeNull();
    expect(stageModelWarning(FAST.refine, CATALOG)).toBeNull();
  });

  it('shows the same global list with or without a selected project', async () => {
    for (const projects of [
      [{ id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true }],
      [],
    ]) {
      const daemon = installFakeDaemon({
        projects,
        activeProjectId: projects[0]?.id ?? null,
      });
      daemon.pipelines.push(FAST);
      const view = render(<App initialTab="pipelines" />);
      await screen.findByTestId('pipeline-preset-card-fast');
      const tab = screen.getByTestId('view-pipelines');
      expect(screen.getByTestId('pipeline-preset-card-standard')).toBeTruthy();
      expect(tab.textContent).not.toContain('p1');
      expect(tab.textContent).not.toMatch(/for project/i);
      view.unmount();
      resetFakeDaemon();
    }
  });

  it('shows every stage, the review round limit and catalog warnings on each card', async () => {
    const daemon = installFakeDaemon({ modelCatalog: CATALOG });
    daemon.pipelines.push(FAST);
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    const card = await screen.findByTestId('pipeline-preset-card-fast');
    expect(within(card).getByTestId('pipeline-stage-fast-refine').textContent).toBe(
      'refine: claude · claude-sonnet-5-5 · medium',
    );
    expect(within(card).getByTestId('pipeline-stage-fast-implement').textContent).toBe(
      'implement: codex · gpt-6.1-sol · medium',
    );
    expect(within(card).getByTestId('pipeline-rounds-fast').textContent).toBe(
      'review ⇄ rework, up to 5 rounds',
    );
    await waitFor(() =>
      expect(within(card).getByTestId('pipeline-stage-warning-fast-review').textContent).toBe(
        'Model failed verification: not supported with a ChatGPT account',
      ),
    );
    expect(within(card).getByTestId('pipeline-stage-warning-fast-rework').textContent).toBe(
      'Model is no longer reported by its harness',
    );
    expect(within(card).queryByTestId('pipeline-stage-warning-fast-implement')).toBeNull();
    expect(within(card).queryByTestId('pipeline-stage-warning-fast-refine')).toBeNull();
    // A pipeline saved before review limits existed shows the drain's default.
    expect(screen.getByTestId('pipeline-rounds-standard').textContent).toBe(
      'review ⇄ rework, up to 3 rounds',
    );
  });

  it('shows a stage’s sandbox on its card, and nothing for a stage that sets none', async () => {
    const daemon = installFakeDaemon({ modelCatalog: CATALOG });
    daemon.pipelines.push({
      ...FAST,
      review: { ...FAST.review, sandbox: 'danger-full-access' },
    });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    const card = await screen.findByTestId('pipeline-preset-card-fast');
    expect(within(card).getByTestId('pipeline-stage-fast-review').textContent).toContain(
      'review: codex · gpt-5-codex · high · sandbox: danger-full-access',
    );
    expect(within(card).getByTestId('pipeline-stage-fast-implement').textContent).toBe(
      'implement: codex · gpt-6.1-sol · medium',
    );
  });

  it('lists archived pipelines only in the Archived section, never in the queue', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1) });
    daemon.pipelines.push(OLD);
    await renderLiveApp(daemon, { initialTab: 'queue' });
    await waitFor(() => expect(queueOptions()).toEqual(['Standard Drain']));

    fireEvent.click(screen.getByTestId('nav-tab-pipelines'));
    const archived = await screen.findByTestId('pipeline-archived-section');
    expect(within(archived).getByTestId('pipeline-preset-card-old')).toBeTruthy();
    expect(within(archived).queryByTestId('pipeline-preset-card-standard')).toBeNull();
    expect(within(archived).queryByTestId('pipeline-clone-old')).toBeNull();
  });

  it('clone, set default and restore update the list and the queue without a reload', async () => {
    const daemon = installFakeDaemon({ items: stagedItems(1) });
    daemon.pipelines.push(OLD);
    await renderLiveApp(daemon, { initialTab: 'pipelines' });

    fireEvent.click(await screen.findByTestId('pipeline-clone-standard'));
    await screen.findByTestId('pipeline-preset-card-standard-copy');
    expect(daemon.calls).toContain('POST /api/pipelines/standard/clone');

    fireEvent.click(screen.getByTestId('pipeline-default-standard-copy'));
    await waitFor(() =>
      expect(
        within(screen.getByTestId('pipeline-preset-card-standard-copy')).getByText(
          'Default Preset',
        ),
      ).toBeTruthy(),
    );
    expect(screen.queryByTestId('pipeline-default-standard-copy')).toBeNull();
    expect(screen.getByTestId('pipeline-default-standard')).toBeTruthy();

    fireEvent.click(screen.getByTestId('pipeline-restore-old'));
    await waitFor(() => expect(screen.queryByTestId('pipeline-archived-section')).toBeNull());
    expect(screen.getByTestId('pipeline-clone-old')).toBeTruthy();

    fireEvent.click(screen.getByTestId('nav-tab-queue'));
    await waitFor(() =>
      expect(queueOptions()).toEqual(['Standard Drain', 'Retired Preset', 'Standard Drain (Copy)']),
    );
  });

  it('shows the server error when an action fails', async () => {
    const daemon = installFakeDaemon();
    daemon.pipelines.push(FAST);
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    await screen.findByTestId('pipeline-clone-fast');
    daemon.pipelines = daemon.pipelines.filter((pipeline) => pipeline.id !== 'fast');
    fireEvent.click(screen.getByTestId('pipeline-clone-fast'));
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-action-error').textContent).toBe(
        'Pipeline preset "fast" not found',
      ),
    );
  });

  describe('archive confirmation (M7.3·2)', () => {
    it('lists the waiting tasks by project, and Cancel changes nothing', async () => {
      const daemon = installFakeDaemon({
        archivePreviews: {
          fast: {
            isDefault: false,
            projects: [
              {
                projectId: 'p1',
                projectName: 'Project One',
                tasks: [{ queueId: 'q1', id: 'A1', title: 'First' }],
              },
              {
                projectId: 'p2',
                projectName: 'Project Two',
                tasks: [{ queueId: 'q9', id: 'B4', title: 'Other' }],
              },
            ],
          },
        },
      });
      daemon.pipelines.push(FAST);
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      fireEvent.click(await screen.findByTestId('pipeline-archive-fast'));

      const dialog = await screen.findByTestId('archive-dialog');
      // A native modal <dialog>, opened (review round 1).
      expect(dialog.tagName).toBe('DIALOG');
      expect((dialog as HTMLDialogElement).open).toBe(true);
      await within(dialog).findByTestId('archive-dialog-task-q1');
      expect(within(dialog).getByTestId('archive-dialog-project-p1').textContent).toContain(
        'Project One',
      );
      expect(within(dialog).getByTestId('archive-dialog-task-q1').textContent).toBe('A1 — First');
      expect(within(dialog).getByTestId('archive-dialog-task-q9').textContent).toBe('B4 — Other');
      expect(within(dialog).queryByTestId('archive-new-default')).toBeNull();

      fireEvent.click(within(dialog).getByTestId('archive-cancel'));
      await waitFor(() => expect(screen.queryByTestId('archive-dialog')).toBeNull());
      expect(daemon.calls.some((call) => call.endsWith('/archive'))).toBe(false);
      expect(screen.queryByTestId('pipeline-archived-section')).toBeNull();
      expect(
        daemon.pipelines.find((pipeline) => pipeline.id === 'fast')!.archivedAt,
      ).toBeUndefined();
    });

    it('archiving the default needs a new default, then moves the card and reloads the queue', async () => {
      const daemon = installFakeDaemon();
      daemon.pipelines.push(FAST);
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      fireEvent.click(await screen.findByTestId('pipeline-archive-standard'));
      const dialog = await screen.findByTestId('archive-dialog');
      await within(dialog).findByTestId('archive-dialog-none');
      const confirm = within(dialog).getByTestId('archive-confirm') as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);

      fireEvent.change(within(dialog).getByTestId('archive-new-default'), {
        target: { value: 'fast' },
      });
      expect(confirm.disabled).toBe(false);
      const queueLoads = daemon.calls.filter((call) => call.startsWith('GET /api/queue?')).length;
      fireEvent.click(confirm);

      await waitFor(() => expect(screen.queryByTestId('archive-dialog')).toBeNull());
      expect(daemon.calls).toContain('POST /api/pipelines/standard/archive');
      const archived = await screen.findByTestId('pipeline-archived-section');
      expect(within(archived).getByTestId('pipeline-preset-card-standard')).toBeTruthy();
      expect(
        within(screen.getByTestId('pipeline-preset-card-fast')).getByText('Default Preset'),
      ).toBeTruthy();
      await waitFor(() =>
        expect(
          daemon.calls.filter((call) => call.startsWith('GET /api/queue?')).length,
        ).toBeGreaterThan(queueLoads),
      );
    });

    it('shows the server error in the dialog', async () => {
      const daemon = installFakeDaemon();
      daemon.pipelines.push(FAST);
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      fireEvent.click(await screen.findByTestId('pipeline-archive-fast'));
      const dialog = await screen.findByTestId('archive-dialog');
      await within(dialog).findByTestId('archive-dialog-none');
      daemon.pipelines = daemon.pipelines.filter((pipeline) => pipeline.id !== 'fast');
      fireEvent.click(within(dialog).getByTestId('archive-confirm'));
      await waitFor(() =>
        expect(within(dialog).getByTestId('archive-dialog-error').textContent).toBe(
          'Pipeline preset "fast" not found',
        ),
      );
      expect(screen.getByTestId('archive-dialog')).toBeTruthy();
    });
  });
});
