// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  CockpitHeader,
  formatDuration,
  computeProgressionSteps,
  CockpitHeaderTask,
} from '../ui/src/components/CockpitHeader.js';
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

describe('CockpitHeader Component & Progression Logic (M4.3·1)', () => {
  describe('formatDuration helper', () => {
    it('formats zero seconds as mm:ss', () => {
      expect(formatDuration(0)).toBe('00:00');
    });

    it('formats seconds under one minute', () => {
      expect(formatDuration(42)).toBe('00:42');
      expect(formatDuration(9)).toBe('00:09');
    });

    it('formats minutes and seconds under one hour', () => {
      expect(formatDuration(65)).toBe('01:05');
      expect(formatDuration(599)).toBe('09:59');
      expect(formatDuration(3599)).toBe('59:59');
    });

    it('formats hours, minutes, and seconds for long runs', () => {
      expect(formatDuration(3600)).toBe('01:00:00');
      expect(formatDuration(3665)).toBe('01:01:05');
      expect(formatDuration(7325)).toBe('02:02:05');
    });

    it('handles negative or fractional inputs gracefully', () => {
      expect(formatDuration(-10)).toBe('00:00');
      expect(formatDuration(45.8)).toBe('00:45');
    });
  });

  describe('computeProgressionSteps helper', () => {
    it('computes steps when refine is active and running', () => {
      const steps = computeProgressionSteps('refine', 0, true, false);
      expect(steps).toHaveLength(4);

      expect(steps[0]?.key).toBe('refine');
      expect(steps[0]?.status).toBe('active');
      expect(steps[0]?.subLabel).toBe('Refining Spec');

      expect(steps[1]?.key).toBe('implement');
      expect(steps[1]?.status).toBe('pending');

      expect(steps[2]?.key).toBe('review');
      expect(steps[2]?.status).toBe('pending');

      expect(steps[3]?.key).toBe('qa');
      expect(steps[3]?.status).toBe('pending');
    });

    it('computes steps when implement is active', () => {
      const steps = computeProgressionSteps('implement', 0, true, false);

      expect(steps[0]?.status).toBe('completed');
      expect(steps[0]?.subLabel).toBe('Spec Ready');

      expect(steps[1]?.status).toBe('active');
      expect(steps[1]?.subLabel).toBe('Coding On Main');

      expect(steps[2]?.status).toBe('pending');
      expect(steps[3]?.status).toBe('pending');
    });

    it('computes steps when review is active', () => {
      const steps = computeProgressionSteps('review', 0, true, false);

      expect(steps[0]?.status).toBe('completed');
      expect(steps[1]?.status).toBe('completed');
      expect(steps[2]?.status).toBe('active');
      expect(steps[2]?.label).toBe('Review');
      expect(steps[2]?.subLabel).toBe('Max Effort Review');
      expect(steps[3]?.status).toBe('pending');
    });

    it('computes steps during rework cycle with round count', () => {
      const steps = computeProgressionSteps('rework', 2, true, false);

      expect(steps[0]?.status).toBe('completed');
      expect(steps[1]?.status).toBe('completed');
      expect(steps[2]?.status).toBe('active');
      expect(steps[2]?.isRework).toBe(true);
      expect(steps[2]?.round).toBe(2);
      expect(steps[2]?.label).toContain('Rework R2');
      expect(steps[2]?.subLabel).toBe('Rework In Progress');
      expect(steps[3]?.status).toBe('pending');
    });

    it('computes steps when qa is active', () => {
      const steps = computeProgressionSteps('qa', 0, true, false);

      expect(steps[0]?.status).toBe('completed');
      expect(steps[1]?.status).toBe('completed');
      expect(steps[2]?.status).toBe('completed');
      expect(steps[3]?.status).toBe('active');
      expect(steps[3]?.subLabel).toBe('Finalizing Main');
    });

    it('computes all steps as completed when task is fully done', () => {
      const steps = computeProgressionSteps('qa', 0, false, true);

      expect(steps[0]?.status).toBe('completed');
      expect(steps[1]?.status).toBe('completed');
      expect(steps[2]?.status).toBe('completed');
      expect(steps[3]?.status).toBe('completed');
    });
  });

  describe('CockpitHeader component rendering', () => {
    it('renders accessible standby banner when no task is active', () => {
      const onSwitch = vi.fn();
      const html = renderToString(
        React.createElement(CockpitHeader, {
          activeTask: null,
          onSwitchToQueue: onSwitch,
        }),
      );

      expect(html).toContain('data-testid="cockpit-header"');
      expect(html).toContain('cockpit-header--standby');
      expect(html).toContain('data-testid="cockpit-header-standby"');
      expect(html).toContain('No task currently executing');
      expect(html).toContain('The multi-harness engine is ready');
      expect(html).toContain('Standby');
      expect(html).toContain('data-testid="cockpit-open-queue-btn"');
      expect(html).toContain('Open Execution Queue');

      // Standby should not render timer or progression track
      expect(html).not.toContain('data-testid="cockpit-elapsed-timer"');
      expect(html).not.toContain('data-testid="stage-step-refine"');
    });

    it('renders active task progression header with metadata, preset, and live timer', () => {
      const sampleTask: CockpitHeaderTask = {
        id: '#M4.3·1',
        title: 'Active task progression header',
        milestoneTitle: 'M4.3 — Execution cockpit & live terminal console',
        assignedPipeline: 'Triple-Check',
      };

      const html = renderToString(
        React.createElement(CockpitHeader, {
          activeTask: sampleTask,
          currentPhase: 'implement',
          isExecuting: true,
          isPaused: false,
          elapsedSeconds: 84, // 01:24
        }),
      );

      expect(html).toContain('data-testid="cockpit-header"');
      expect(html).toContain('cockpit-header--active');
      expect(html).not.toContain('cockpit-header--paused');

      // Task Identity
      expect(html).toContain('data-testid="cockpit-status-running"');
      expect(html).toContain('phase-pulse-dot');
      expect(html).toContain('Running');
      expect(html).toContain('data-testid="cockpit-task-id"');
      expect(html).toContain('#M4.3·1');
      expect(html).toContain('data-testid="cockpit-task-title"');
      expect(html).toContain('Active task progression header');
      expect(html).toContain('M4.3 — Execution cockpit &amp; live terminal console');

      // Pipeline badge
      expect(html).toContain('data-testid="cockpit-pipeline-badge"');
      expect(html).toContain('Triple-Check');

      // Live Timer
      expect(html).toContain('data-testid="cockpit-elapsed-timer"');
      expect(html).toContain('data-testid="cockpit-timer-display"');
      expect(html).toContain('01:24');

      // Progression Steps
      expect(html).toContain('data-testid="stage-step-refine"');
      expect(html).toContain('data-testid="stage-step-implement"');
      expect(html).toContain('data-testid="stage-step-review"');
      expect(html).toContain('data-testid="stage-step-qa"');

      // Refine is completed
      expect(html).toContain('cockpit-stage-step--completed');
      expect(html).toContain('✓');

      // Implement is active
      expect(html).toContain('cockpit-stage-step--active');
      expect(html).toContain('aria-current="step"');

      // Review and QA are pending
      expect(html).toContain('cockpit-stage-step--pending');
    });

    it('renders paused state with pause indicator and frozen timer styling', () => {
      const sampleTask: CockpitHeaderTask = {
        id: '#M4.3·1',
        title: 'Active task progression header',
      };

      const html = renderToString(
        React.createElement(CockpitHeader, {
          activeTask: sampleTask,
          currentPhase: 'review',
          isExecuting: true,
          isPaused: true,
          elapsedSeconds: 150, // 02:30
        }),
      );

      expect(html).toContain('cockpit-header--paused');
      expect(html).toContain('data-testid="cockpit-status-paused"');
      expect(html).toContain('Paused');
      expect(html).toContain('cockpit-timer-value--paused');
      expect(html).toContain('02:30');
    });

    it('renders completed task status badge when not executing and status is Done', () => {
      const sampleTask: CockpitHeaderTask = {
        id: '#M4.2·3',
        title: 'Queue control bar execution actions',
        status: 'Done',
      };

      const html = renderToString(
        React.createElement(CockpitHeader, {
          activeTask: sampleTask,
          currentPhase: 'qa',
          isExecuting: false,
          isPaused: false,
          elapsedSeconds: 310,
        }),
      );

      expect(html).toContain('data-testid="cockpit-status-completed"');
      expect(html).toContain('Completed');
      expect(html).toContain('05:10');
    });

    it('renders rework pill and round count when in rework phase', () => {
      const sampleTask: CockpitHeaderTask = {
        id: '#M4.3·1',
        title: 'Active task progression header',
      };

      const html = renderToString(
        React.createElement(CockpitHeader, {
          activeTask: sampleTask,
          currentPhase: 'rework',
          reworkRound: 1,
          isExecuting: true,
        }),
      );

      expect(html).toContain('cockpit-stage-step--rework');
      expect(html).toContain('Review (Rework R1)');
      expect(html).toContain('Rework In Progress');
    });
  });

  describe('Integration with App', () => {
    it('renders Standby CockpitHeader in App when no tasks are staged', async () => {
      const daemon = installFakeDaemon();
      const { container } = await renderLiveApp(daemon, { initialTab: 'cockpit' });
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="view-cockpit"');
      expect(html).toContain('data-testid="cockpit-header"');
      expect(html).toContain('data-testid="cockpit-header-standby"');
      expect(html).toContain('No task currently executing');
    });

    it('renders active CockpitHeader in App when queue is executing', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(3),
        run: {
          ...IDLE_RUN,
          state: 'running',
          projectId: 'p1',
          taskId: 'M4.2·1',
          phase: 'implement',
        },
      });
      const { container } = await renderLiveApp(daemon, { initialTab: 'cockpit' });
      await waitFor(() => expect(container.innerHTML).toContain('data-testid="cockpit-task-id"'));
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="view-cockpit"');
      expect(html).toContain('data-testid="cockpit-header"');
      expect(html).toContain('cockpit-header--active');
      expect(html).toContain('data-testid="cockpit-task-id"');
      expect(html).toContain('M4.2·1');
      expect(html).toContain('data-testid="cockpit-task-title"');
      expect(html).toContain('Staged Task 1');
      expect(html).toContain('data-testid="cockpit-status-running"');
      expect(html).toContain('data-testid="stage-step-implement"');
      expect(html).toContain('cockpit-stage-step--active');
    });
  });
});
