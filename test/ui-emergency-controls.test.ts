import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  EmergencyControls,
  createEmergencyToast,
  EMERGENCY_HALT_REASONS,
  EmergencyToast,
} from '../ui/src/components/EmergencyControls.js';
import { App } from '../ui/src/App.js';

describe('EmergencyControls Component & Safety Safeguards (M4.3·3)', () => {
  describe('createEmergencyToast helper', () => {
    it('creates toast object with unique id, timestamps, and assigned metadata', () => {
      const toast = createEmergencyToast('warning', 'Paused', 'Execution suspended');
      expect(toast.id).toMatch(/^toast-\d+-[a-z0-9]+$/);
      expect(toast.type).toBe('warning');
      expect(toast.title).toBe('Paused');
      expect(toast.message).toBe('Execution suspended');
      expect(new Date(toast.timestamp).getTime()).not.toBeNaN();
    });

    it('supports all canonical toast types: warning, danger, success, and info', () => {
      const warnToast = createEmergencyToast('warning', 'W', 'msg');
      const dangerToast = createEmergencyToast('danger', 'D', 'msg');
      const successToast = createEmergencyToast('success', 'S', 'msg');
      const infoToast = createEmergencyToast('info', 'I', 'msg');

      expect(warnToast.type).toBe('warning');
      expect(dangerToast.type).toBe('danger');
      expect(successToast.type).toBe('success');
      expect(infoToast.type).toBe('info');
    });
  });

  describe('EMERGENCY_HALT_REASONS presets', () => {
    it('provides standard preset reasons covering common failure and runaway modes', () => {
      expect(EMERGENCY_HALT_REASONS).toContain('User emergency stop');
      expect(EMERGENCY_HALT_REASONS).toContain('Infinite loop / runaway execution detected');
      expect(EMERGENCY_HALT_REASONS).toContain('Suspected working tree corruption');
      expect(EMERGENCY_HALT_REASONS.length).toBeGreaterThanOrEqual(4);
    });
  });

  describe('Component Rendering in Standby / Idle State', () => {
    it('renders standby status pill when neither executing nor paused', () => {
      const html = renderToString(React.createElement(EmergencyControls, {}));
      expect(html).toContain('data-testid="emergency-pill-idle"');
      expect(html).toContain('Standby');
    });

    it('renders disabled pause and halt buttons when in standby state', () => {
      const html = renderToString(React.createElement(EmergencyControls, {}));
      expect(html).toContain('data-testid="emergency-pause-disabled-btn"');
      expect(html).toContain('data-testid="emergency-halt-btn"');
      expect(html).toContain('disabled=""');
    });

    it('renders toolbar role for accessible assistive tech grouping', () => {
      const html = renderToString(React.createElement(EmergencyControls, {}));
      expect(html).toContain('role="toolbar"');
      expect(html).toContain('aria-label="Emergency execution controls"');
    });
  });

  describe('Component Rendering in Active Executing State', () => {
    it('renders running status pill with pulse indicator dot', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
          isPaused: false,
        }),
      );
      expect(html).toContain('data-testid="emergency-pill-running"');
      expect(html).toContain('Active Execution');
      expect(html).toContain('class="phase-pulse-dot"');
    });

    it('renders active Pause button with warning style and Halt button with danger style', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
          isPaused: false,
        }),
      );
      expect(html).toContain('data-testid="emergency-pause-btn"');
      expect(html).toContain('baymax-btn--warn');
      expect(html).toContain('Pause Execution');

      expect(html).toContain('data-testid="emergency-halt-btn"');
      expect(html).toContain('baymax-btn--danger');
      expect(html).toContain('Halt Execution');
      // Halt button should not be disabled
      expect(html).not.toMatch(/data-testid="emergency-halt-btn"[^>]*disabled=""/);
    });

    it('displays active task ID pill when activeTaskId is supplied', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
          activeTaskId: '#M4.3·3',
        }),
      );
      expect(html).toContain('data-testid="emergency-active-task-pill"');
      expect(html).toContain('#M4.3·3');
    });
  });

  describe('Component Rendering in Paused State', () => {
    it('renders paused status pill and resume button with primary style', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
          isPaused: true,
        }),
      );
      expect(html).toContain('data-testid="emergency-pill-paused"');
      expect(html).toContain('Paused');

      expect(html).toContain('data-testid="emergency-resume-btn"');
      expect(html).toContain('baymax-btn--primary');
      expect(html).toContain('Resume Execution');

      expect(html).toContain('emergency-controls--paused');
    });

    it('keeps emergency halt button enabled when paused', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
          isPaused: true,
        }),
      );
      expect(html).toContain('data-testid="emergency-halt-btn"');
      expect(html).not.toMatch(/data-testid="emergency-halt-btn"[^>]*disabled=""/);
    });
  });

  describe('Component Rendering in Halted State', () => {
    it('renders alert banner with danger status pill and halt reason', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isHalted: true,
          haltReason: 'Emergency stop requested by supervisor: SIGINT dispatched',
        }),
      );
      expect(html).toContain('emergency-controls--halted');
      expect(html).toContain('role="alert"');
      expect(html).toContain('data-testid="emergency-status-halted"');
      expect(html).toContain('EXECUTION HALTED');
      expect(html).toContain('data-testid="emergency-halt-reason"');
      expect(html).toContain('Emergency stop requested by supervisor: SIGINT dispatched');
    });

    it('renders fallback halt reason when none is explicitly provided', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isHalted: true,
        }),
      );
      expect(html).toContain('Emergency halt dispatched by user.');
    });

    it('renders reset button when onResetHalt callback is supplied', () => {
      const onReset = vi.fn();
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isHalted: true,
          onResetHalt: onReset,
        }),
      );
      expect(html).toContain('data-testid="emergency-reset-btn"');
      expect(html).toContain('Reset Queue State');
    });
  });

  describe('Confirmation Safety Dialog', () => {
    it('renders native dialog element with accessible labels and closedby attribute', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
          activeTaskId: '#M4.3·3',
          activeTaskTitle: 'Emergency Pause and Halt Controls',
        }),
      );
      expect(html).toContain('data-testid="emergency-halt-dialog"');
      expect(html).toContain('aria-labelledby="emergency-dialog-title"');
      expect(html).toContain('aria-describedby="emergency-dialog-desc"');
      expect(html).toContain('closedby="any"');
      expect(html).toContain('Confirm Emergency Halt');
      expect(html).toContain('data-testid="emergency-dialog-task-info"');
      expect(html).toContain('#M4.3·3');
      expect(html).toContain('Emergency Pause and Halt Controls');
    });

    it('renders preset reason dropdown and cancel/confirm buttons in dialog', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
        }),
      );
      expect(html).toContain('data-testid="emergency-reason-select"');
      expect(html).toContain('User emergency stop');
      expect(html).toContain('data-testid="emergency-halt-cancel-btn"');
      expect(html).toContain('data-testid="emergency-halt-confirm-btn"');
      expect(html).toContain('Confirm &amp; Halt Immediately');
    });
  });

  describe('Feedback Toasts Rendering', () => {
    it('renders empty toast container with polite live region by default', () => {
      const html = renderToString(React.createElement(EmergencyControls, {}));
      expect(html).toContain('data-testid="emergency-toast-container"');
      expect(html).toContain('aria-live="polite"');
      expect(html).toContain('role="region"');
    });

    it('renders custom initial toasts with appropriate styles, badges, and dismiss buttons', () => {
      const sampleToasts: EmergencyToast[] = [
        {
          id: 't1',
          type: 'warning',
          title: 'Execution Paused',
          message: 'Task progress suspended',
          timestamp: '2026-09-24T12:00:00.000Z',
        },
        {
          id: 't2',
          type: 'danger',
          title: 'Emergency Halt',
          message: 'Process tree terminated with SIGKILL',
          timestamp: '2026-09-24T12:00:05.000Z',
        },
      ];

      const html = renderToString(
        React.createElement(EmergencyControls, {
          initialToasts: sampleToasts,
        }),
      );

      expect(html).toContain('data-testid="emergency-toast-warning"');
      expect(html).toContain('Execution Paused');
      expect(html).toContain('Task progress suspended');

      expect(html).toContain('data-testid="emergency-toast-danger"');
      expect(html).toContain('Emergency Halt');
      expect(html).toContain('Process tree terminated with SIGKILL');

      expect(html).toContain('data-testid="emergency-toast-close"');
      expect(html).toContain('aria-label="Dismiss notification"');
    });
  });

  describe('App Component Cockpit Integration', () => {
    it('integrates EmergencyControls into the Cockpit tab in standby mode by default', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
          initialExecuting: false,
        }),
      );
      expect(html).toContain('data-testid="emergency-controls-container"');
      expect(html).toContain('data-testid="emergency-pill-idle"');
      expect(html).toContain('data-testid="emergency-halt-btn"');
    });

    it('activates running controls in Cockpit when initialExecuting is true', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
          initialExecuting: true,
          initialQueueCount: 3,
        }),
      );
      expect(html).toContain('data-testid="emergency-controls-container"');
      expect(html).toContain('data-testid="emergency-pill-running"');
      expect(html).toContain('data-testid="emergency-pause-btn"');
      expect(html).toContain('data-testid="emergency-halt-btn"');
    });

    it('renders halted banner in Cockpit when initialHalted is true', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
          initialHalted: true,
          initialHaltReason: 'Developer emergency halt triggered',
        }),
      );
      expect(html).toContain('data-testid="emergency-controls-halted"');
      expect(html).toContain('data-testid="emergency-status-halted"');
      expect(html).toContain('Developer emergency halt triggered');
      expect(html).toContain('data-testid="emergency-reset-btn"');
    });

    it('renders paused status pill in CockpitHeader and resume button in EmergencyControls when initialPaused is true', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
          initialPaused: true,
          initialQueueCount: 3,
        }),
      );
      expect(html).toContain('data-testid="cockpit-status-paused"');
      expect(html).toContain('data-testid="emergency-pill-paused"');
      expect(html).toContain('data-testid="emergency-resume-btn"');
      expect(html).not.toContain('data-testid="cockpit-status-staged"');
    });

    it('does not display EmergencyControls when browsing outside cockpit (e.g. queue view)', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'queue',
          initialExecuting: false,
        }),
      );
      expect(html).not.toContain('data-testid="emergency-controls-container"');
    });
  });

  describe('Mutation Safeguard Check', () => {
    it('asserts presence of critical accessibility landmarks', () => {
      const html = renderToString(
        React.createElement(EmergencyControls, {
          isExecuting: true,
          activeTaskId: '#M4.3·3',
        }),
      );
      expect(html).toContain('role="toolbar"');
      expect(html).toContain('aria-label="Emergency execution controls"');
      expect(html).toContain('data-testid="emergency-halt-dialog"');
    });
  });
});
