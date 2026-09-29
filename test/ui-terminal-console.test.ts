// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  TerminalConsole,
  stripAnsi,
  formatTerminalFrame,
  isScrollAtBottom,
  BAYMAX_TERMINAL_THEME,
} from '../ui/src/components/TerminalConsole.js';
import type { TerminalFrame } from '../ui/src/types/websocket.js';
import { act, waitFor } from '@testing-library/react';
import {
  FakeWebSocket,
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

// A failed wait must not leak the stubbed fetch into the rest of the file.
afterEach(() => resetFakeDaemon());

describe('TerminalConsole Component & Streaming Logic (M4.3·2)', () => {
  describe('stripAnsi helper', () => {
    it('returns clean text when input has no ANSI codes', () => {
      expect(stripAnsi('Hello Baymax')).toBe('Hello Baymax');
    });

    it('strips standard 3-bit and 4-bit ANSI color sequences', () => {
      const colored = '\x1b[36m[baymax]\x1b[0m Starting autonomous loop...\r\n';
      expect(stripAnsi(colored)).toBe('[baymax] Starting autonomous loop...\r\n');
    });

    it('strips compound and multi-parameter ANSI styles', () => {
      const boldRed = '\x1b[1;31;40mCRITICAL ERROR\x1b[0m: Test failed.';
      expect(stripAnsi(boldRed)).toBe('CRITICAL ERROR: Test failed.');
    });

    it('handles empty string without error', () => {
      expect(stripAnsi('')).toBe('');
    });
  });

  describe('formatTerminalFrame helper', () => {
    it('formats stdout frames preserving raw chunk data', () => {
      const frame: TerminalFrame = {
        type: 'stdout',
        chunk: 'Compiling TypeScript modules...\n',
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      expect(formatTerminalFrame(frame)).toBe('Compiling TypeScript modules...\n');
    });

    it('formats stderr frames preserving raw chunk data', () => {
      const frame: TerminalFrame = {
        type: 'stderr',
        chunk: 'Warning: unused variable "foo"\n',
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      expect(formatTerminalFrame(frame)).toBe('Warning: unused variable "foo"\n');
    });

    it('formats system notifications with cyan [baymax] badge and CRLF', () => {
      const frame: TerminalFrame = {
        type: 'system',
        data: 'Process started with PID 4821',
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      const formatted = formatTerminalFrame(frame);
      expect(formatted).toContain('\x1b[36m[baymax]\x1b[0m');
      expect(formatted).toContain('Process started with PID 4821');
      expect(formatted.startsWith('\r\n')).toBe(true);
      expect(formatted.endsWith('\r\n')).toBe(true);
    });

    it('formats successful exit frames with green code annotation', () => {
      const frame: TerminalFrame = {
        type: 'exit',
        data: { exitCode: 0, signal: null, durationMs: 100 },
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      const formatted = formatTerminalFrame(frame);
      expect(formatted).toContain('\x1b[32m[process exited with code 0]\x1b[0m');
    });

    it('formats non-zero exit frames with red code annotation', () => {
      const frame: TerminalFrame = {
        type: 'exit',
        data: { exitCode: 137, signal: null, durationMs: 250 },
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      const formatted = formatTerminalFrame(frame);
      expect(formatted).toContain('\x1b[31m[process exited with code 137]\x1b[0m');
    });

    it('formats error frames with red [error] label', () => {
      const frame: TerminalFrame = {
        type: 'error',
        data: 'Connection reset by peer',
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      const formatted = formatTerminalFrame(frame);
      expect(formatted).toContain('\x1b[31m[error] Connection reset by peer\x1b[0m');
    });

    it('formats spawn frames with blue label and process ID', () => {
      const frame: TerminalFrame = {
        type: 'spawn',
        processId: 'proc-9823',
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      const formatted = formatTerminalFrame(frame);
      expect(formatted).toContain('\x1b[34m[spawned process proc-9823]\x1b[0m');
    });

    it('formats clear frames with ANSI screen clear sequence', () => {
      const frame: TerminalFrame = {
        type: 'clear',
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      expect(formatTerminalFrame(frame)).toBe('\x1b[2J\x1b[3J\x1b[H');
    });

    it('falls back gracefully when chunk or data is missing', () => {
      const emptyFrame: TerminalFrame = {
        type: 'stdout',
        timestamp: '2026-09-24T12:00:00.000Z',
      };
      expect(formatTerminalFrame(emptyFrame)).toBe('');
    });
  });

  describe('isScrollAtBottom helper', () => {
    it('returns true when viewport is exactly at the bottom', () => {
      expect(isScrollAtBottom(100, 100)).toBe(true);
    });

    it('returns true within the default tolerance window', () => {
      expect(isScrollAtBottom(99, 100, 1)).toBe(true);
      expect(isScrollAtBottom(98, 100, 2)).toBe(true);
    });

    it('returns false when viewport has scrolled up past tolerance', () => {
      expect(isScrollAtBottom(50, 100)).toBe(false);
      expect(isScrollAtBottom(98, 100, 1)).toBe(false);
    });

    it('returns true when viewport exceeds baseY (safety check)', () => {
      expect(isScrollAtBottom(105, 100)).toBe(true);
    });
  });

  describe('BAYMAX_TERMINAL_THEME', () => {
    it('defines Window Tide palette compatible theme colors', () => {
      expect(BAYMAX_TERMINAL_THEME.background).toBe('#16223a');
      expect(BAYMAX_TERMINAL_THEME.foreground).toBe('#fafcfd');
      expect(BAYMAX_TERMINAL_THEME.cyan).toBe('#5885af');
      expect(BAYMAX_TERMINAL_THEME.green).toBe('#4a8b6f');
      expect(BAYMAX_TERMINAL_THEME.red).toBe('#b8595c');
    });
  });

  describe('TerminalConsole SSR Component Rendering', () => {
    it('renders basic container, toolbar, and fallback screen', () => {
      const html = renderToString(
        React.createElement(TerminalConsole, {
          title: 'Claude Code Agent Stream',
          status: 'connected',
        }),
      );

      expect(html).toContain('data-testid="terminal-console"');
      expect(html).toContain('data-testid="terminal-toolbar"');
      expect(html).toContain('Claude Code Agent Stream');
      expect(html).toContain('data-testid="terminal-viewport"');
      expect(html).toContain('data-testid="terminal-fallback-buffer"');
    });

    it('renders connected streaming status badge with active pulse dot', () => {
      const html = renderToString(
        React.createElement(TerminalConsole, {
          status: 'connected',
        }),
      );

      expect(html).toContain('data-testid="terminal-status-connected"');
      expect(html).toContain('phase-pulse-dot');
      expect(html).toContain('Streaming');
    });

    it('renders reconnecting status badge with attempt count', () => {
      const html = renderToString(
        React.createElement(TerminalConsole, {
          status: 'reconnecting',
          reconnectAttempts: 3,
        }),
      );

      expect(html).toContain('data-testid="terminal-status-reconnecting"');
      expect(html).toContain('Reconnecting (3)');
    });

    it('renders disconnected status badge', () => {
      const html = renderToString(
        React.createElement(TerminalConsole, {
          status: 'disconnected',
        }),
      );

      expect(html).toContain('data-testid="terminal-status-disconnected"');
      expect(html).toContain('Disconnected');
    });

    it('renders active task and process ID context pills when provided', () => {
      const html = renderToString(
        React.createElement(TerminalConsole, {
          activeTaskId: '#M4.3·2',
          activeProcessId: 'proc-8812',
        }),
      );

      expect(html).toContain('data-testid="terminal-task-pill"');
      expect(html).toContain('#M4.3·2');
      expect(html).toContain('data-testid="terminal-pid-pill"');
      expect(html).toContain('proc-8812');
    });

    it('renders toolbar Copy and Clear action buttons', () => {
      const html = renderToString(
        React.createElement(TerminalConsole, {
          status: 'connected',
        }),
      );

      expect(html).toContain('data-testid="terminal-copy-btn"');
      expect(html).toContain('Copy');
      expect(html).toContain('data-testid="terminal-clear-btn"');
      expect(html).toContain('Clear');
    });

    it('renders formatted fallback preview text stripped of ANSI codes during SSR', () => {
      const sampleFrames: TerminalFrame[] = [
        {
          type: 'system',
          data: 'Autonomous loop started',
          timestamp: '2026-09-24T12:00:00.000Z',
        },
        {
          type: 'stdout',
          chunk: '\x1b[32mAll 42 tests passed cleanly.\x1b[0m\n',
          timestamp: '2026-09-24T12:00:01.000Z',
        },
      ];

      const html = renderToString(
        React.createElement(TerminalConsole, {
          frames: sampleFrames,
        }),
      );

      expect(html).toContain('[baymax] Autonomous loop started');
      expect(html).toContain('All 42 tests passed cleanly.');
      expect(html).not.toContain('\x1b[32m');
    });

    it('renders default placeholder text in fallback buffer when frames array is empty', () => {
      const html = renderToString(
        React.createElement(TerminalConsole, {
          frames: [],
        }),
      );

      expect(html).toContain('Ready for live subprocess stdout/stderr streaming...');
    });
  });

  describe('Execution Cockpit App Integration', () => {
    it('renders TerminalConsole inside the Execution Cockpit view', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(1),
        run: { ...IDLE_RUN, state: 'running', projectId: 'p1', taskId: 'M4.2·1', phase: 'refine' },
      });
      const { container } = await renderLiveApp(daemon, { initialTab: 'cockpit' });
      // The terminal reports the socket, not the run: connected once the daemon socket opens.
      act(() => FakeWebSocket.latest()!.open());
      await waitFor(() => expect(container.innerHTML).toContain('terminal-status-connected'));
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="view-cockpit"');
      expect(html).toContain('data-testid="cockpit-header"');
      expect(html).toContain('data-testid="terminal-console"');
      expect(html).toContain('data-testid="terminal-status-connected"');
      expect(html).toContain('Task: <strong>M4.2·1</strong>');
    });

    it('renders terminal in disconnected state when not executing', async () => {
      const daemon = installFakeDaemon();
      const { container } = await renderLiveApp(daemon, { initialTab: 'cockpit' });
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="view-cockpit"');
      expect(html).toContain('data-testid="terminal-console"');
      expect(html).toContain('data-testid="terminal-status-disconnected"');
    });
  });
});
