// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { QueueControls, QueueControlManager } from '../ui/src/components/QueueControls.js';
import { QueuedTaskItem } from '../ui/src/components/QueueTable.js';
import { waitFor } from '@testing-library/react';
import {
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

// A failed wait must not leak the stubbed fetch into the rest of the file.
afterEach(() => resetFakeDaemon());

describe('Queue Controls Component & Manager (M4.2·3)', () => {
  const sampleTasks: QueuedTaskItem[] = [
    {
      id: 'M4.2·1',
      title: 'Catalog staging drawer',
      status: 'Done',
      type: 'feature',
      href: 'm4/m4.2-visual-execution-queue-staging-manager/feature-catalog-staging-drawer.html',
      milestoneId: 'm4.2',
      milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
      assignedPipeline: 'triple-check',
    },
    {
      id: 'M4.2·2',
      title: 'Drag and drop execution queue table',
      status: 'Done',
      type: 'feature',
      href: 'm4/m4.2-visual-execution-queue-staging-manager/feature-drag-and-drop-execution-queue-table.html',
      milestoneId: 'm4.2',
      milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
      assignedPipeline: 'frontier-speed-rigor',
    },
    {
      id: 'M4.2·3',
      title: 'Queue control bar execution actions',
      status: 'In progress',
      type: 'feature',
      href: 'm4/m4.2-visual-execution-queue-staging-manager/feature-queue-control-bar-execution-actions.html',
      milestoneId: 'm4.2',
      milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
      assignedPipeline: 'home-lab-zero-cost',
    },
  ];

  describe('QueueControls Component Rendering', () => {
    it('renders empty queue state with disabled start and clear buttons and empty message', () => {
      const html = renderToString(
        React.createElement(QueueControls, {
          items: [],
        }),
      );

      expect(html).toContain('role="toolbar"');
      expect(html).toContain('aria-label="Queue execution controls"');
      expect(html).toContain('data-testid="queue-controls-bar"');
      expect(html).toContain('data-testid="queue-status-badge"');
      expect(html).toContain('Idle');
      expect(html).toContain('data-testid="queue-telemetry-empty"');
      expect(html).toContain('Queue is empty — stage tasks from catalog to begin');
      // Start button is disabled
      expect(html).toContain('data-testid="queue-start-btn" disabled=""');
      // Clear button is disabled
      expect(html).toContain('data-testid="queue-clear-btn" disabled=""');
    });

    it('renders idle queue state with enabled start and clear buttons and count telemetry', () => {
      const html = renderToString(
        React.createElement(QueueControls, {
          items: sampleTasks,
        }),
      );

      expect(html).toContain('data-testid="queue-status-badge"');
      expect(html).toContain('Idle');
      expect(html).toContain('data-testid="queue-telemetry-idle"');
      expect(html).toContain('<strong>3</strong> tasks staged for serial execution');
      // Start button is enabled (not disabled)
      expect(html).toContain('data-testid="queue-start-btn"');
      expect(html).not.toContain('data-testid="queue-start-btn" disabled=""');
      // Clear button is enabled (not disabled)
      expect(html).toContain('data-testid="queue-clear-btn"');
      expect(html).not.toContain('data-testid="queue-clear-btn" disabled=""');
    });

    it('renders running queue state with pulsing indicator and pause button', () => {
      const manager = new QueueControlManager({
        state: 'running',
        totalTasks: sampleTasks.length,
        currentTaskIndex: 0,
        activeTask: sampleTasks[0],
      });

      const html = renderToString(
        React.createElement(QueueControls, {
          items: sampleTasks,
          manager,
        }),
      );

      expect(html).toContain('queue-status-badge-running');
      expect(html).toContain('queue-pulse-dot');
      expect(html).toContain('Running');
      expect(html).toContain('data-testid="queue-pause-btn"');
      expect(html).toContain('⏸ Pause After Current Phase');
      // Clear button is disabled during running state
      expect(html).toContain('data-testid="queue-clear-btn" disabled=""');
      // Progress telemetry displays active task
      expect(html).toContain('data-testid="queue-progress-info"');
      expect(html).toContain('Task 1 of 3:');
      expect(html).toContain('Catalog staging drawer');
      expect(html).toContain('data-testid="queue-progress-track"');
      expect(html).toContain('data-testid="queue-progress-fill"');
    });

    it('renders paused queue state with warn badge and resume button', () => {
      const manager = new QueueControlManager({
        state: 'paused',
        totalTasks: sampleTasks.length,
        currentTaskIndex: 1,
        activeTask: sampleTasks[1],
      });

      const html = renderToString(
        React.createElement(QueueControls, {
          items: sampleTasks,
          manager,
        }),
      );

      expect(html).toContain('badge--warn');
      expect(html).toContain('Paused');
      expect(html).toContain('data-testid="queue-resume-btn"');
      expect(html).toContain('▶ Resume Queue');
      expect(html).toContain('Task 2 of 3:');
      expect(html).toContain('Drag and drop execution queue table');
    });

    it('renders completed queue state with completed badge and restart button', () => {
      const manager = new QueueControlManager({
        state: 'completed',
        totalTasks: sampleTasks.length,
        currentTaskIndex: 2,
      });

      const html = renderToString(
        React.createElement(QueueControls, {
          items: sampleTasks,
          manager,
        }),
      );

      expect(html).toContain('data-testid="queue-status-badge"');
      expect(html).toContain('Completed');
      expect(html).toContain('data-testid="queue-restart-btn"');
      expect(html).toContain('↺ Re-run Queue');
      expect(html).toContain('data-testid="queue-telemetry-completed"');
      expect(html).toContain('All <strong>3</strong> tasks completed');
    });

    it('renders clear confirmation prompt when requestClearConfirm is active', () => {
      const manager = new QueueControlManager({
        totalTasks: sampleTasks.length,
      });
      manager.requestClearConfirm();

      const html = renderToString(
        React.createElement(QueueControls, {
          items: sampleTasks,
          manager,
        }),
      );

      expect(html).toContain('data-testid="clear-confirm-dialog"');
      expect(html).toContain('Confirm clear all 3 tasks?');
      expect(html).toContain('data-testid="confirm-clear-btn"');
      expect(html).toContain('Confirm Clear');
      expect(html).toContain('data-testid="cancel-clear-btn"');
      expect(html).toContain('Cancel');
    });

    it('renders stage task button when onStageTasks callback is provided', () => {
      const onStage = vi.fn();
      const html = renderToString(
        React.createElement(QueueControls, {
          items: sampleTasks,
          onStageTasks: onStage,
        }),
      );

      expect(html).toContain('data-testid="queue-add-btn"');
      expect(html).toContain('+ Stage Task');
    });

    it('mutation check: verifies presence of role="toolbar" attribute', () => {
      const html = renderToString(React.createElement(QueueControls, { items: [] }));
      expect(html).toContain('role="toolbar"');
      expect(html).not.toContain('role="toolbar-invalid"');
    });

    it('integrates seamlessly in App component with QueueControls rendered in queue tab', async () => {
      const daemon = installFakeDaemon({ items: stagedItems(3) });
      const { container } = await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(container.innerHTML).toContain('queue-start-btn'));
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="view-queue"');
      expect(html).toContain('data-testid="queue-management-card"');
      expect(html).toContain('data-testid="queue-controls-bar"');
      expect(html).toContain('data-testid="queue-start-btn"');
      expect(html).toContain('data-testid="queue-clear-btn"');
    });

    it('updates global Header badge when the server run is running', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(3),
        run: { ...IDLE_RUN, state: 'running', projectId: 'p1', taskId: 'M4.2·1', phase: 'refine' },
      });
      const { container } = await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(container.innerHTML).toContain('header-execution-badge'));
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="header-execution-badge"');
      expect(html).toContain('baymax-queue-badge--executing');
      expect(html).toContain('baymax-queue-badge-dot--running');
      expect(html).toContain('data-testid="queue-pause-btn"');
    });

    it('does not render header execution badge when App queue is idle', async () => {
      const daemon = installFakeDaemon({ items: stagedItems(3) });
      const { container } = await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(container.innerHTML).toContain('queue-start-btn'));
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).not.toContain('data-testid="header-execution-badge"');
      expect(html).not.toContain('baymax-queue-badge--executing');
      expect(html).toContain('data-testid="queue-start-btn"');
    });
  });

  describe('QueueControlManager State & Lifecycle Logic', () => {
    it('initializes in idle state with correct total tasks and index', () => {
      const manager = new QueueControlManager({ totalTasks: 5 });
      expect(manager.getState()).toBe('idle');
      expect(manager.getCurrentIndex()).toBe(0);
      expect(manager.getTotalTasks()).toBe(5);
      expect(manager.getActiveTask()).toBeNull();
      expect(manager.isConfirmingClear()).toBe(false);
    });

    it('starts queue execution and triggers onStart callback', () => {
      const onStart = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 3, onStart });

      const started = manager.start();
      expect(started).toBe(true);
      expect(manager.getState()).toBe('running');
      expect(onStart).toHaveBeenCalledTimes(1);
    });

    it('rejects start when queue is empty (0 tasks)', () => {
      const onStart = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 0, onStart });

      const started = manager.start();
      expect(started).toBe(false);
      expect(manager.getState()).toBe('idle');
      expect(onStart).not.toHaveBeenCalled();
    });

    it('rejects duplicate start when already running', () => {
      const onStart = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 2, onStart });
      manager.start();

      const secondStart = manager.start();
      expect(secondStart).toBe(false);
      expect(manager.getState()).toBe('running');
      expect(onStart).toHaveBeenCalledTimes(1);
    });

    it('pauses running queue and triggers onPause callback', () => {
      const onPause = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 3, onPause });
      manager.start();

      const paused = manager.pause();
      expect(paused).toBe(true);
      expect(manager.getState()).toBe('paused');
      expect(onPause).toHaveBeenCalledTimes(1);
    });

    it('rejects pause when not running', () => {
      const onPause = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 3, onPause });

      const paused = manager.pause();
      expect(paused).toBe(false);
      expect(manager.getState()).toBe('idle');
      expect(onPause).not.toHaveBeenCalled();
    });

    it('resumes paused queue and triggers onResume callback', () => {
      const onResume = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 3, onResume });
      manager.start();
      manager.pause();

      const resumed = manager.resume();
      expect(resumed).toBe(true);
      expect(manager.getState()).toBe('running');
      expect(onResume).toHaveBeenCalledTimes(1);
    });

    it('rejects resume when not paused', () => {
      const onResume = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 3, onResume });

      const resumed = manager.resume();
      expect(resumed).toBe(false);
      expect(manager.getState()).toBe('idle');
      expect(onResume).not.toHaveBeenCalled();
    });

    it('advances tasks during run and completes on reaching final task', () => {
      const onComplete = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 2, onComplete });
      manager.start();

      expect(manager.getCurrentIndex()).toBe(0);

      // Advance to task 2
      const adv1 = manager.advanceTask(sampleTasks[1]);
      expect(adv1).toBe(true);
      expect(manager.getCurrentIndex()).toBe(1);
      expect(manager.getActiveTask()?.id).toBe('M4.2·2');
      expect(manager.getState()).toBe('running');

      // Advance beyond last task -> completes
      const adv2 = manager.advanceTask();
      expect(adv2).toBe(true);
      expect(manager.getState()).toBe('completed');
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    it('handles clear confirmation request, cancellation, and execution', () => {
      const onClear = vi.fn();
      const manager = new QueueControlManager({ totalTasks: 3, onClear });

      // Request confirmation
      expect(manager.requestClearConfirm()).toBe(true);
      expect(manager.isConfirmingClear()).toBe(true);

      // Cancel confirmation
      manager.cancelClearConfirm();
      expect(manager.isConfirmingClear()).toBe(false);
      expect(onClear).not.toHaveBeenCalled();
      expect(manager.getTotalTasks()).toBe(3);

      // Re-request and confirm
      manager.requestClearConfirm();
      expect(manager.confirmClear()).toBe(true);
      expect(manager.isConfirmingClear()).toBe(false);
      expect(manager.getState()).toBe('idle');
      expect(manager.getTotalTasks()).toBe(0);
      expect(onClear).toHaveBeenCalledTimes(1);
    });

    it('rejects clear confirmation request during active execution', () => {
      const manager = new QueueControlManager({ totalTasks: 3 });
      manager.start();

      const requested = manager.requestClearConfirm();
      expect(requested).toBe(false);
      expect(manager.isConfirmingClear()).toBe(false);
    });

    it('notifies subscribers on state mutations and supports unsubscribe', () => {
      const manager = new QueueControlManager({ totalTasks: 3 });
      const listener = vi.fn();
      const unsub = manager.onChange(listener);

      manager.start();
      expect(listener).toHaveBeenCalledTimes(1);

      manager.pause();
      expect(listener).toHaveBeenCalledTimes(2);

      unsub();
      manager.resume();
      // Listener should not receive further calls after unsubscribe
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it('updates totalTasks and resets to idle if count becomes zero', () => {
      const manager = new QueueControlManager({ totalTasks: 3 });
      manager.start();
      expect(manager.getState()).toBe('running');

      manager.setTotalTasks(0);
      expect(manager.getTotalTasks()).toBe(0);
      expect(manager.getState()).toBe('idle');
    });
  });
});
