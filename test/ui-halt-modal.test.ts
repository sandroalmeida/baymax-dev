// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { HaltModal, formatHaltReasonLabel, HaltModalData } from '../ui/src/components/HaltModal.js';
import { App } from '../ui/src/App.js';
import { submitHaltResolution } from '../ui/src/haltResolution.js';
import { UNANSWERED_QUESTION, composeQuestionReply } from '../ui/src/replyAvailability.js';
import { RUN_POLL_INTERVAL_MS } from '../ui/src/serverRunState.js';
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

describe('HaltModal Component & Resolution Controls (#M4.3·4)', () => {
  describe('formatHaltReasonLabel helper', () => {
    it('returns default label when reason is undefined or empty', () => {
      expect(formatHaltReasonLabel()).toBe('System Halt');
      expect(formatHaltReasonLabel('')).toBe('System Halt');
    });

    it('formats canonical halt reason codes into user-friendly badge labels', () => {
      expect(formatHaltReasonLabel('REWORK_LIMIT_EXCEEDED')).toBe('Rework Cap Exceeded');
      expect(formatHaltReasonLabel('SESSION_LOST')).toBe('Agent Session Lost');
      expect(formatHaltReasonLabel('PROCESS_CRASH')).toBe('CLI Subprocess Crash');
      expect(formatHaltReasonLabel('NON_ZERO_EXIT')).toBe('Non-Zero Exit Code');
      expect(formatHaltReasonLabel('UNCAUGHT_EXCEPTION')).toBe('Uncaught Exception');
      expect(formatHaltReasonLabel('FOREIGN_MODIFICATIONS_DETECTED')).toBe('Working Tree Conflict');
      expect(formatHaltReasonLabel('SAFETY_CHECK_FAILED')).toBe('Safety Check Failed');
      expect(formatHaltReasonLabel('MANUAL_HALT')).toBe('Manual Emergency Stop');
      expect(formatHaltReasonLabel('CLARIFICATION_NEEDED')).toBe('Clarification Required');
    });

    it('replaces underscores for unrecognized custom reasons', () => {
      expect(formatHaltReasonLabel('CUSTOM_TIMEOUT_ERROR')).toBe('CUSTOM TIMEOUT ERROR');
    });
  });

  describe('Modal Rendering and Accessibility Landmarks', () => {
    it('renders native dialog element with closedby="any" and accessibility attributes', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toContain('<dialog');
      expect(html).toContain('closedby="any"');
      expect(html).toContain('class="halt-modal-dialog"');
      expect(html).toContain('aria-labelledby="halt-modal-title"');
      expect(html).toContain('aria-describedby="halt-modal-desc"');
      expect(html).toContain('data-testid="halt-modal-dialog"');
    });

    it('renders modal header with danger icon and title', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toContain('Execution Halted');
      expect(html).toContain('🛑');
      expect(html).toContain('data-testid="halt-modal-title"');
    });

    it('renders default fallback message when haltData is missing', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toContain('Execution was halted by the supervisor due to a failure condition.');
    });

    it('renders close button when onClose prop is provided', () => {
      const onClose = vi.fn();
      const html = renderToString(React.createElement(HaltModal, { isOpen: true, onClose }));
      expect(html).toContain('data-testid="halt-modal-close-btn"');
      expect(html).toContain('aria-label="Close dialog"');
    });
  });

  describe('Rich Failure Diagnostics Presentation', () => {
    it('renders rework round cap information when failedRounds is provided (AC 1)', () => {
      const haltData: HaltModalData = {
        taskId: 'M3.2·4',
        reason: 'REWORK_LIMIT_EXCEEDED',
        message: 'Rework limit exceeded after multiple failed review rounds.',
        failedRounds: 3,
        maxReworkRounds: 3,
      };

      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).toContain('data-testid="halt-modal-rounds-meta"');
      expect(html).toContain('Rework Rounds');
      expect(html).toContain('3 / 3');
      expect(html).toContain('Rework Cap Exceeded');
      expect(html).toContain('M3.2·4');
    });

    it('renders the pipeline review round limit the halt carries (M7.1·3)', () => {
      const haltData: HaltModalData = {
        taskId: 'A1',
        reason: 'REWORK_CAP_EXCEEDED',
        message: 'Halted: Rework attempt cap exceeded (1/1 failed review rounds).',
        failedRounds: 1,
        maxReworkRounds: 1,
      };

      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).toContain('data-testid="halt-modal-rounds-meta"');
      expect(html).toContain('1 / 1');
    });

    it('renders exit code, diagnostic trace, and process metadata for CLI crashes (AC 2)', () => {
      const haltData: HaltModalData = {
        taskId: 'M4.1·2',
        reason: 'PROCESS_CRASH',
        message: 'Agent subprocess terminated unexpectedly.',
        exitCode: 137,
        processId: 'proc-8921',
        error: 'FATAL: SIGKILL received during git rebase. Memory limit exceeded.',
      };

      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).toContain('data-testid="halt-modal-exit-meta"');
      expect(html).toContain('Exit Code');
      expect(html).toContain('137');
      expect(html).toContain('data-testid="halt-modal-process-meta"');
      expect(html).toContain('proc-8921');
      expect(html).toContain('data-testid="halt-modal-error-card"');
      expect(html).toContain('Diagnostic Trace');
      expect(html).toContain('FATAL: SIGKILL received during git rebase. Memory limit exceeded.');
    });

    it('shows the agent’s summary and questions as text, with no answer fields (M8.3·1)', () => {
      const haltData: HaltModalData = {
        taskId: 'M8.3·1',
        reason: 'NEEDS_OWNER_DECISION',
        message: 'The agent needs an owner decision: two tables fit.',
        agentSummary: 'The report names two tables and I cannot tell which one to change.',
        agentQuestions: ['Which table holds the run records?', 'May I add a <column>?'],
      };
      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).toContain('data-testid="halt-modal-agent-report"');
      expect(html).toContain('From the agent');
      expect(html).toContain('The report names two tables and I cannot tell which one to change.');
      expect(html).toContain('Which table holds the run records?');
      // Text an agent wrote is shown as text.
      expect(html).toContain('May I add a &lt;column&gt;?');
      // Baymax's own message stays beside it.
      expect(html).toContain('The agent needs an owner decision: two tables fit.');
      // The questions are not a clarification list: nothing asks for an answer per question.
      expect(html).not.toContain('data-testid="halt-modal-clarifications"');
      expect(html).not.toContain('halt-clarification-answer-');
      expect(html).not.toContain('<textarea id="halt-clarification');
    });

    it('shows the agent’s summary on a halt Baymax raised itself, and nothing when there is none', () => {
      const unchanged: HaltModalData = {
        taskId: 'M8.3·1',
        reason: 'STATUS_UNCHANGED',
        message: "Task status remained 'Open' after refinement process completed with exit code 0",
        agentSummary: 'I refined the report but could not write the file.',
      };
      const withSummary = renderToString(
        React.createElement(HaltModal, { isOpen: true, haltData: unchanged }),
      );
      expect(withSummary).toContain('data-testid="halt-modal-agent-summary"');
      expect(withSummary).toContain('I refined the report but could not write the file.');
      expect(withSummary).toContain('Task status remained');
      expect(withSummary).not.toContain('data-testid="halt-modal-agent-questions"');

      const without = renderToString(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: { ...unchanged, agentSummary: undefined },
        }),
      );
      expect(without).not.toContain('data-testid="halt-modal-agent-report"');
    });

    it('shows what the agent said once when Baymax’s message already ends with it', () => {
      const summary = 'The Docker socket is not reachable, so CI cannot run.';
      const count = (html: string, text: string) => html.split(text).length - 1;
      const halted = renderToString(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: {
            reason: 'AGENT_HALTED',
            message: `The agent halted: ${summary}`,
            agentSummary: summary,
          },
        }),
      );
      expect(count(halted, summary)).toBe(1);
      expect(halted).not.toContain('data-testid="halt-modal-agent-report"');

      // An agent that asked and listed no question: its summary is its one question.
      const asked = renderToString(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: {
            reason: 'NEEDS_OWNER_DECISION',
            message: `The agent needs an owner decision: ${summary}`,
            agentSummary: summary,
            agentQuestions: [summary],
          },
        }),
      );
      expect(count(asked, summary)).toBe(1);

      // Real questions are still listed under the message.
      const listed = renderToString(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: {
            reason: 'NEEDS_OWNER_DECISION',
            message: `The agent needs an owner decision: ${summary}`,
            agentSummary: summary,
            agentQuestions: ['May I start Docker?'],
          },
        }),
      );
      expect(count(listed, summary)).toBe(1);
      expect(listed).toContain('data-testid="halt-modal-agent-questions"');
      expect(listed).toContain('May I start Docker?');
      expect(listed).not.toContain('data-testid="halt-modal-agent-summary"');

      // A summary that is only somewhere inside Baymax's message is still shown.
      const inside = renderToString(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: {
            reason: 'STATUS_UNCHANGED',
            message:
              "Task status remained 'Open' after refinement process completed with exit code 0",
            agentSummary: 'completed',
          },
        }),
      );
      expect(inside).toContain('data-testid="halt-modal-agent-summary"');
    });

    it('renders structured clarification question callout when present (AC 3)', () => {
      const haltData: HaltModalData = {
        taskId: 'M2.1·3',
        reason: 'CLARIFICATION_NEEDED',
        message: 'Review blocked by ambiguous acceptance criteria.',
        clarificationQuestions: [
          'Should websocket reconnect use exponential backoff or linear polling?',
          'Is the fallback storage sessionStorage or in-memory state?',
        ],
      };

      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).toContain('data-testid="halt-modal-clarifications"');
      expect(html).toContain('Clarification Needed');
      expect(html).toContain(
        'Should websocket reconnect use exponential backoff or linear polling?',
      );
      expect(html).toContain('Is the fallback storage sessionStorage or in-memory state?');
    });

    it('renders foreign modified files detected in working tree', () => {
      const haltData: HaltModalData = {
        taskId: 'M3.3·1',
        reason: 'FOREIGN_MODIFICATIONS_DETECTED',
        message: 'Modified files outside report boundary detected in working directory.',
        foreignFiles: ['server/src/unrelated-service.ts', 'package.json'],
      };

      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).toContain('data-testid="halt-modal-foreign-files"');
      expect(html).toContain('Foreign Modified Files Detected');
      expect(html).toContain('server/src/unrelated-service.ts');
      expect(html).toContain('package.json');
    });
  });

  describe('Interactive Resolution Action Controls', () => {
    it('renders all three resolution actions: Retry Task, Skip Task, and Abort Run', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toContain('data-testid="halt-resolve-retry-btn"');
      expect(html).toContain('data-testid="halt-resolve-skip-btn"');
      expect(html).toContain('data-testid="halt-resolve-abort-btn"');
      expect(html).toContain('Retry Task');
      expect(html).toContain('Skip Task');
      expect(html).toContain('Abort Run');
    });

    it('labels an undeclared-changes halt an older daemon raised, with a plain retry', () => {
      const haltData: HaltModalData = {
        taskId: 'M11.1·3',
        reason: 'UNDECLARED_TASK_CHANGES',
        message: 'The rework phase of this task changed files its PR writeup does not declare.',
      };
      expect(formatHaltReasonLabel('UNDECLARED_TASK_CHANGES')).toBe('Undeclared Task Changes');
      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).toContain('Retry Task');
    });

    it('renders optional resolution note input with placeholder', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toContain('data-testid="halt-modal-note-input"');
      expect(html).toContain('Note (Optional). A retry sends it to the agent');
      expect(html).toContain(
        'placeholder="e.g. The spec is fixed now; read its Details section again"',
      );
    });

    it('disables action buttons and shows resolving state when isResolving is true', () => {
      const html = renderToString(
        React.createElement(HaltModal, { isOpen: true, isResolving: true }),
      );
      expect(html).toContain('disabled=""');
      expect(html).toContain('Resolving...');
    });
  });

  describe('Execution Cockpit & App Integration', () => {
    it('renders HaltModal in Cockpit view when the server run is halted', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(2),
        run: {
          ...IDLE_RUN,
          state: 'halted',
          projectId: 'p1',
          taskId: 'M4.2·1',
          phase: 'implement',
        },
        halt: {
          taskId: 'M4.2·1',
          reason: 'HARNESS_EXECUTION_FAILED',
          message: 'Subprocess error code 1',
          timestamp: '2026-09-28T10:00:00.000Z',
        },
      });
      const { container } = await renderLiveApp(daemon);
      await waitFor(() => expect(container.innerHTML).toContain('Subprocess error code 1'));
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="emergency-controls-halted"');
      expect(html).toContain('data-testid="emergency-open-resolve-modal-btn"');
      expect(html).toContain('data-testid="halt-modal-dialog"');
      expect(html).toContain('Subprocess error code 1');
    });

    it('renders rich halt context when initialHaltData is passed to App', () => {
      const haltData: HaltModalData = {
        taskId: 'M4.3·4',
        reason: 'REWORK_LIMIT_EXCEEDED',
        message: 'Max rework threshold of 3 rounds reached in review.',
        failedRounds: 3,
        maxReworkRounds: 3,
        error: 'Reviewer verdict: confidence 78 below gate threshold 90',
        clarificationQuestions: ['Is retry cap configurable via environment variable?'],
      };

      const html = renderToString(
        React.createElement(App, {
          initialHaltModalOpen: true,
          initialHaltData: haltData,
        }),
      );

      expect(html).toContain('data-testid="halt-modal-dialog"');
      expect(html).toContain('data-testid="halt-modal-rounds-meta"');
      expect(html).toContain('3 / 3');
      expect(html).toContain('data-testid="halt-modal-error-card"');
      expect(html).toContain('Reviewer verdict: confidence 78 below gate threshold 90');
      expect(html).toContain('Is retry cap configurable via environment variable?');
    });

    it('provides Resolve Halt button in EmergencyControls toolbar when halted', async () => {
      const daemon = installFakeDaemon({
        items: stagedItems(2),
        run: {
          ...IDLE_RUN,
          state: 'halted',
          projectId: 'p1',
          taskId: 'M4.2·1',
          phase: 'implement',
        },
        halt: {
          taskId: 'M4.2·1',
          reason: 'HARNESS_EXECUTION_FAILED',
          message: 'Uncaught error in worker thread',
          timestamp: '2026-09-28T10:00:00.000Z',
        },
      });
      const { container } = await renderLiveApp(daemon);
      await waitFor(() =>
        expect(container.innerHTML).toContain('emergency-open-resolve-modal-btn'),
      );
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="emergency-open-resolve-modal-btn"');
      expect(html).toContain('Resolve Halt');
    });
  });

  describe('Mutation & Regression Safeguards', () => {
    it('guarantees closedby="any" attribute is present on native dialog', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toMatch(/<dialog[^>]*closedby="any"/);
    });

    it('ensures distinct button class names for primary, secondary, and danger styles', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toContain('baymax-btn baymax-btn--primary');
      expect(html).toContain('baymax-btn baymax-btn--secondary');
      expect(html).toContain('baymax-btn baymax-btn--danger');
    });
  });
});

describe('Halt resolution against the server run (#M6.2·3)', () => {
  const clarification: HaltModalData = {
    taskId: 'A1',
    reason: 'NEEDS_CLARIFICATION',
    message: 'Halted: Task requires clarification (1 question(s) pending).',
    clarificationQuestions: ['Which database?'],
  };

  it('renders an answer field per question and a Submit Answers action that starts disabled', () => {
    const html = renderToString(
      React.createElement(HaltModal, { isOpen: true, haltData: clarification }),
    );
    expect(html).toContain('data-testid="halt-modal-answer-0"');
    expect(html).toMatch(/<button[^>]*data-testid="halt-resolve-clarify-btn"[^>]*disabled=""/);
  });

  it('offers one free-text answer for a clarification halt without a question list', () => {
    const html = renderToString(
      React.createElement(HaltModal, {
        isOpen: true,
        haltData: { reason: 'NEEDS_CLARIFICATION', message: 'Needs human input' },
      }),
    );
    expect(html).toContain('data-testid="halt-modal-answer-0"');
    expect(html).not.toContain('data-testid="halt-modal-answer-1"');
    expect(html).toMatch(/<button[^>]*data-testid="halt-resolve-clarify-btn"[^>]*disabled=""/);
  });

  it('omits Submit Answers when the halt has no questions', () => {
    const html = renderToString(
      React.createElement(HaltModal, {
        isOpen: true,
        haltData: { reason: 'HARNESS_EXECUTION_FAILED', message: 'boom' },
      }),
    );
    expect(html).not.toContain('halt-resolve-clarify-btn');
  });

  it('shows the server refusal instead of closing', () => {
    const html = renderToString(
      React.createElement(HaltModal, {
        isOpen: true,
        haltData: clarification,
        resolveError: 'Resume preflight failed: stray.txt',
      }),
    );
    expect(html).toContain('data-testid="halt-modal-resolve-error"');
    expect(html).toContain('Resume preflight failed: stray.txt');
  });

  it('styles the refusal so it reads as one', async () => {
    const { readFile } = await import('node:fs/promises');
    const css = await readFile(`${process.cwd()}/ui/src/theme.css`, 'utf8');
    const rule = /\.halt-modal-resolve-error \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('background-color: var(--bad-bg)');
    expect(rule).toContain('border: 1px solid var(--bad)');
    expect(rule).toContain('overflow-y: auto');
  });

  it('steers a clarification halt to Submit Answers, away from Retry', () => {
    const html = renderToString(
      React.createElement(HaltModal, { isOpen: true, haltData: clarification }),
    );
    expect(html).toContain('data-testid="halt-modal-retry-hint"');
    expect(html).toContain('Retry does not send');
    expect(html).toMatch(
      /<button[^>]*class="baymax-btn baymax-btn--secondary"[^>]*data-testid="halt-resolve-retry-btn"/,
    );
    expect(html).toMatch(
      /<button[^>]*class="baymax-btn baymax-btn--primary"[^>]*data-testid="halt-resolve-clarify-btn"/,
    );
  });

  it('leaves Retry the primary action on any other halt', () => {
    const html = renderToString(
      React.createElement(HaltModal, {
        isOpen: true,
        haltData: { reason: 'HARNESS_EXECUTION_FAILED', message: 'boom' },
      }),
    );
    expect(html).not.toContain('halt-modal-retry-hint');
    expect(html).toMatch(
      /<button[^>]*class="baymax-btn baymax-btn--primary"[^>]*data-testid="halt-resolve-retry-btn"/,
    );
  });

  describe('a halt that ends, or a retry that is refused, through the cockpit', () => {
    const halt = { ...clarification, timestamp: '2026-11-02T10:00:00.000Z' };
    const haltedRun = { ...IDLE_RUN, runId: 'r1', state: 'halted' as const, projectId: 'p1' };
    const start = async () => {
      const daemon = installFakeDaemon({
        projects: [{ id: 'p1', name: 'one', path: '/repo/one', isActive: true }],
        activeProjectId: 'p1',
        items: stagedItems(1),
        run: haltedRun,
        halt,
      });
      const view = await renderLiveApp(daemon, { initialTab: 'cockpit' });
      const dialog = view.getByTestId('halt-modal-dialog');
      await waitFor(() => expect(dialog.hasAttribute('open')).toBe(true));
      return { daemon, view, dialog };
    };
    const type = async (view: Awaited<ReturnType<typeof start>>['view'], text: string) => {
      const { fireEvent } = await import('@testing-library/react');
      const field = view.getByTestId('halt-modal-answer-0') as HTMLTextAreaElement;
      fireEvent.change(field, { target: { value: text } });
      return field;
    };
    const POLL = { timeout: RUN_POLL_INTERVAL_MS * 3 };

    it('closes the dialog when the run leaves halted, without any action in it', async () => {
      const { daemon, dialog } = await start();
      daemon.run = { ...haltedRun, state: 'running' };
      daemon.halt = null;
      await waitFor(() => expect(dialog.hasAttribute('open')).toBe(false), POLL);
    }, 15_000);

    it('keeps the dialog and the typed answer while the same halt holds', async () => {
      const { daemon, view, dialog } = await start();
      const field = await type(view, 'SQLite');
      const before = daemon.calls.filter((call) => call === 'GET /api/runs').length;
      await waitFor(
        () =>
          expect(daemon.calls.filter((call) => call === 'GET /api/runs').length).toBeGreaterThan(
            before,
          ),
        POLL,
      );
      expect(dialog.hasAttribute('open')).toBe(true);
      expect(field.value).toBe('SQLite');
    }, 15_000);

    it('keeps the typed answer when the daemon refuses a retry of the open halt', async () => {
      const { fireEvent } = await import('@testing-library/react');
      const { daemon, view, dialog } = await start();
      daemon.resolve = { refuse: 'The report still needs clarification' };
      const field = await type(view, 'SQLite');
      fireEvent.click(view.getByTestId('halt-resolve-retry-btn'));

      await view.findByTestId('halt-modal-resolve-error');
      await waitFor(() =>
        expect(view.getByTestId('halt-resolve-retry-btn').hasAttribute('disabled')).toBe(false),
      );
      expect(dialog.hasAttribute('open')).toBe(true);
      expect(field.value).toBe('SQLite');
    });

    it('closes at once when a resolution finds the halt already over', async () => {
      const { fireEvent } = await import('@testing-library/react');
      const { daemon, view, dialog } = await start();
      daemon.resolve = { refuse: 'No halted queue run to resolve' };
      daemon.run = { ...haltedRun, state: 'completed' };
      daemon.halt = null;
      fireEvent.click(view.getByTestId('halt-resolve-retry-btn'));

      await waitFor(() => expect(dialog.hasAttribute('open')).toBe(false));
      expect(view.queryByTestId('halt-modal-resolve-error')).toBeNull();
    });
  });

  it('reports a refused resolution as not ok with the server message', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'No halted queue run to resolve' } }), {
          status: 409,
        }),
    );
    const outcome = await submitHaltResolution(
      'p1',
      { action: 'retry' },
      fetchImpl as typeof fetch,
    );
    expect(outcome).toEqual({ ok: false, message: 'No halted queue run to resolve' });
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/projects/p1/run/resolve',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'retry' }) }),
    );
  });

  it('reports an applied resolution with the server run', async () => {
    const run = { state: 'running', taskId: 'A1', message: null, skippedTaskIds: [] };
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: { message: 'resumed', run } }), { status: 200 }),
    );
    const outcome = await submitHaltResolution(
      'p1',
      { action: 'clarify', answers: ['SQLite'] },
      fetchImpl as typeof fetch,
    );
    expect(outcome).toEqual({ ok: true, message: 'resumed', run });
  });

  it('reports an unreachable daemon as not ok', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connection refused');
    });
    const outcome = await submitHaltResolution(
      'p1',
      { action: 'abort' },
      fetchImpl as typeof fetch,
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('connection refused');
  });
});

describe('Approve as is on a review halt', () => {
  const cappedHalt: HaltModalData = {
    taskId: 'M14·17',
    reason: 'REWORK_CAP_EXCEEDED',
    message: 'Halted: Rework attempt cap exceeded (3/3 failed review rounds).',
    failedRounds: 3,
    maxReworkRounds: 3,
    latestReview: 'Review 2026-10-04 — confidence 88 — Changes requested',
  };

  it('offers the approval, the latest review and a required note on a review halt', () => {
    const html = renderToString(
      React.createElement(HaltModal, { isOpen: true, haltData: cappedHalt }),
    );
    expect(html).toContain('data-testid="halt-modal-approval"');
    expect(html).toContain('data-testid="halt-resolve-approve-btn"');
    expect(html).toContain('Review 2026-10-04 — confidence 88 — Changes requested');
    expect(html).toContain('required to approve as is');
    expect(html).toContain('Rework Cap Exceeded');
    // Nothing to confirm until the operator asks for it.
    expect(html).not.toContain('data-testid="halt-modal-approval-confirm"');
  });

  it('offers the approval on a change after review, labelled as one (M9.2·2)', () => {
    const html = renderToString(
      React.createElement(HaltModal, {
        isOpen: true,
        haltData: {
          taskId: 'M9.2·2',
          reason: 'REVIEWED_CHANGE_DIFFERS',
          message:
            'The tree changed after the passing review, so it is not the change that passed: late.ts.',
        },
      }),
    );
    expect(html).toContain('data-testid="halt-resolve-approve-btn"');
    expect(html).toContain('Changed After Review');
  });

  it('does not offer the approval on any other halt, or without a task', () => {
    for (const haltData of [
      { taskId: 'A1', reason: 'STATUS_UNCHANGED', message: 'm' },
      { taskId: 'A1', reason: 'BLOCKED_SELF_CHECK', message: 'm' },
      { reason: 'REWORK_CAP_EXCEEDED', message: 'm' },
    ]) {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
      expect(html).not.toContain('halt-resolve-approve-btn');
      expect(html).not.toContain('halt-modal-approval');
      expect(html).toContain('(Optional)');
    }
  });

  it('needs a note, then a confirmation, before it sends the approval', async () => {
    const { render, fireEvent } = await import('@testing-library/react');
    const onResolve = vi.fn().mockResolvedValue(true);
    const view = render(
      React.createElement(HaltModal, { isOpen: true, haltData: cappedHalt, onResolve }),
    );
    const approve = view.getByTestId('halt-resolve-approve-btn') as HTMLButtonElement;
    expect(approve.disabled).toBe(true);

    fireEvent.change(view.getByTestId('halt-modal-note-input'), {
      target: { value: ' Checked by hand ' },
    });
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    expect(onResolve).not.toHaveBeenCalled();
    expect(view.getByTestId('halt-modal-approval-confirm').textContent).toContain('M14·17');

    // Cancel backs out without sending anything.
    fireEvent.click(view.getByTestId('halt-approve-cancel-btn'));
    expect(view.queryByTestId('halt-modal-approval-confirm')).toBeNull();
    expect(onResolve).not.toHaveBeenCalled();

    fireEvent.click(view.getByTestId('halt-resolve-approve-btn'));
    fireEvent.click(view.getByTestId('halt-approve-confirm-btn'));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve).toHaveBeenCalledWith('approve', 'Checked by hand', undefined);
    view.unmount();
  });
});

describe('Reply to the agent from the halt modal (#M8.4·2)', () => {
  const TASK = 'M4.2·1';
  const asking: HaltModalData = {
    taskId: TASK,
    reason: 'NEEDS_OWNER_DECISION',
    message: 'Halted: the agent needs a decision from the owner.',
    agentSummary: 'Two ways to do this; I stopped before choosing.',
    agentQuestions: ['Keep the old column, or drop it?'],
    executionId: 'e-halted',
    timestamp: '2026-10-07T10:00:00.000Z',
  };
  const available = { available: true as const, executionId: 'e-halted' };
  const noSession = { available: false as const, why: 'the halted run stored no session ID' };

  /** The execution the halt followed, as `GET /api/executions` returns it. */
  const halted = (overrides: Record<string, unknown> = {}) => ({
    id: 'e-halted',
    projectId: 'p1',
    taskId: TASK,
    phase: 'implement',
    harness: 'claude',
    model: 'claude-opus-5-5',
    effort: null,
    command: 'claude',
    args: ['--model', 'claude-opus-5-5', '-p', '/implement-report docs/tasks/a.html'],
    cwd: '/repo/p1',
    env: {},
    state: 'finished',
    startedAt: '2026-10-07T09:50:00.000Z',
    endedAt: '2026-10-07T09:59:00.000Z',
    durationMs: 540_000,
    exitCode: 0,
    signal: null,
    timedOut: false,
    haltReason: 'NEEDS_OWNER_DECISION',
    sessionId: 'session-1',
    continuesExecutionId: null,
    tokens: null,
    ...overrides,
  });

  const haltedDaemon = (
    executions: Array<Record<string, unknown>>,
    halt: Record<string, unknown> = { ...asking },
  ) =>
    installFakeDaemon({
      items: stagedItems(2),
      run: {
        ...IDLE_RUN,
        state: 'halted',
        runId: 'r1',
        projectId: 'p1',
        taskId: TASK,
        phase: 'implement',
        haltReason: String(halt.reason),
      },
      halt,
      executions,
    });

  const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
  const executionCalls = (daemon: ReturnType<typeof installFakeDaemon>) =>
    daemon.calls.filter((call) => call.includes('/api/executions'));

  describe('the modal on its own', () => {
    const open = async (props: Record<string, unknown>) => {
      const { render } = await import('@testing-library/react');
      return render(React.createElement(HaltModal, { isOpen: true, haltData: asking, ...props }));
    };
    const value = (element: HTMLElement) => (element as HTMLTextAreaElement).value;

    it('shows the agent’s questions, a reply field and Send reply beside the other actions', async () => {
      const view = await open({ reply: available });
      expect(view.getByTestId('halt-modal-agent-summary').textContent).toBe(asking.agentSummary);
      expect(view.getByTestId('halt-modal-agent-questions').textContent).toContain(
        'Keep the old column, or drop it?',
      );
      expect(view.getByTestId('halt-modal-reply-input')).toBeTruthy();
      expect(view.getByTestId('halt-resolve-reply-btn').textContent).toBe('Send reply');
      // The actions that were there are still there, under their names.
      expect(view.getByTestId('halt-resolve-retry-btn').textContent).toBe('Retry Task');
      expect(view.getByTestId('halt-resolve-skip-btn')).toBeTruthy();
      expect(view.getByTestId('halt-resolve-abort-btn')).toBeTruthy();
      expect(view.queryByTestId('halt-modal-reply-unavailable')).toBeNull();
      expect(view.queryByTestId('halt-modal-session-lost')).toBeNull();
      view.unmount();
    });

    it('sends the reply only once there is text, trimmed, and as the reply', async () => {
      const { fireEvent } = await import('@testing-library/react');
      const onResolve = vi.fn().mockResolvedValue(true);
      const view = await open({ reply: available, onResolve });
      const send = view.getByTestId('halt-resolve-reply-btn') as HTMLButtonElement;
      const field = view.getByTestId('halt-modal-reply-input');
      expect(send.disabled).toBe(true);
      fireEvent.change(field, { target: { value: '   \n ' } });
      expect(send.disabled).toBe(true);
      fireEvent.click(send);
      expect(onResolve).not.toHaveBeenCalled();

      fireEvent.change(field, { target: { value: '  Drop it.\nKeep the index. ' } });
      expect(send.disabled).toBe(false);
      fireEvent.click(send);
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      expect(onResolve).toHaveBeenCalledWith(
        'reply',
        undefined,
        undefined,
        'Drop it.\nKeep the index.',
      );
      // Sent: the field is empty for the next halt.
      await waitFor(() => expect(value(field)).toBe(''));
      view.unmount();
    });

    describe('an answer field for each of the agent’s questions', () => {
      const questions = ['Keep the old column, or drop it?', 'May I add an index?'];
      const twoQuestions: HaltModalData = { ...asking, agentQuestions: questions };
      const openTwo = (props: Record<string, unknown> = {}) =>
        open({ haltData: twoQuestions, reply: available, ...props });
      const type = async (element: HTMLElement, text: string) => {
        const { fireEvent } = await import('@testing-library/react');
        fireEvent.change(element, { target: { value: text } });
      };

      it('puts one field under each question, each labelled by its question', async () => {
        const view = await openTwo();
        expect(view.getByLabelText(questions[0]!)).toBe(
          view.getByTestId('halt-modal-question-answer-0'),
        );
        expect(view.getByLabelText(questions[1]!)).toBe(
          view.getByTestId('halt-modal-question-answer-1'),
        );
        expect(view.queryByTestId('halt-modal-question-answer-2')).toBeNull();
        expect(view.getByLabelText('Anything else for the agent')).toBe(
          view.getByTestId('halt-modal-reply-input'),
        );
        view.unmount();
      });

      it('sends each answer under its own question, in the agent’s order', async () => {
        const { fireEvent } = await import('@testing-library/react');
        const onResolve = vi.fn().mockResolvedValue(true);
        const view = await openTwo({ onResolve });
        // Typed out of order: the pairing follows the field, not the typing.
        await type(view.getByTestId('halt-modal-question-answer-1'), ' Yes.\nOn run_id. ');
        await type(view.getByTestId('halt-modal-question-answer-0'), 'Drop it.');
        fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
        await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
        expect(onResolve).toHaveBeenCalledWith(
          'reply',
          undefined,
          undefined,
          [
            'My answers to your questions, in the order you asked them:',
            '1. Keep the old column, or drop it?\nAnswer: Drop it.',
            '2. May I add an index?\nAnswer: Yes.\nOn run_id.',
          ].join('\n\n'),
        );
        // Sent: nothing is left for the next halt.
        await waitFor(() =>
          expect(value(view.getByTestId('halt-modal-question-answer-0'))).toBe(''),
        );
        view.unmount();
      });

      it('needs one answer, and tells the agent which questions stayed open', async () => {
        const { fireEvent } = await import('@testing-library/react');
        const onResolve = vi.fn().mockResolvedValue(true);
        const view = await openTwo({ onResolve });
        const send = view.getByTestId('halt-resolve-reply-btn') as HTMLButtonElement;
        expect(send.disabled).toBe(true);
        expect(send.getAttribute('title')).toBe('Answer at least one question first');
        await type(view.getByTestId('halt-modal-question-answer-0'), '   ');
        expect(send.disabled).toBe(true);

        await type(view.getByTestId('halt-modal-question-answer-1'), 'Yes.');
        expect(send.disabled).toBe(false);
        fireEvent.click(send);
        await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
        const sent = onResolve.mock.calls[0]![3] as string;
        expect(sent).toContain(
          `1. Keep the old column, or drop it?\nAnswer: ${UNANSWERED_QUESTION}`,
        );
        expect(sent).toContain('2. May I add an index?\nAnswer: Yes.');
        view.unmount();
      });

      it('sends the other field after the answers, or alone when nothing was answered', async () => {
        expect(composeQuestionReply(questions, ['Drop it.', 'No.'], ' Rebase first. ')).toContain(
          'Answer: No.\n\nAlso: Rebase first.',
        );

        const { fireEvent } = await import('@testing-library/react');
        const onResolve = vi.fn().mockResolvedValue(true);
        const view = await openTwo({ onResolve });
        await type(view.getByTestId('halt-modal-reply-input'), ' Read the spec again. ');
        fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
        await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
        expect(onResolve).toHaveBeenCalledWith(
          'reply',
          undefined,
          undefined,
          'Read the spec again.',
        );
        view.unmount();
      });

      it('keeps every answer when the send is refused, and drops them on a new halt', async () => {
        const { fireEvent } = await import('@testing-library/react');
        const onResolve = vi.fn().mockResolvedValue(false);
        const view = await openTwo({ onResolve });
        await type(view.getByTestId('halt-modal-question-answer-0'), 'Drop it.');
        fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
        await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect((view.getByTestId('halt-resolve-reply-btn') as HTMLButtonElement).disabled).toBe(
            false,
          ),
        );
        expect(value(view.getByTestId('halt-modal-question-answer-0'))).toBe('Drop it.');

        view.rerender(
          React.createElement(HaltModal, {
            isOpen: true,
            haltData: { ...twoQuestions, timestamp: '2026-10-07T11:00:00.000Z' },
            reply: available,
          }),
        );
        expect(value(view.getByTestId('halt-modal-question-answer-0'))).toBe('');
        view.unmount();
      });

      it('leaves the questions as text where no reply can reach the agent', async () => {
        for (const reply of [noSession, null]) {
          const view = await openTwo({ reply });
          expect(view.getByTestId('halt-modal-agent-questions').textContent).toContain(
            questions[0]!,
          );
          expect(view.queryByTestId('halt-modal-question-answer-0')).toBeNull();
          view.unmount();
        }
      });
    });

    it('sends the note with the reply when one is written', async () => {
      const { fireEvent } = await import('@testing-library/react');
      const onResolve = vi.fn().mockResolvedValue(true);
      const view = await open({ reply: available, onResolve });
      fireEvent.change(view.getByTestId('halt-modal-note-input'), { target: { value: ' why ' } });
      fireEvent.change(view.getByTestId('halt-modal-reply-input'), {
        target: { value: 'Drop it.' },
      });
      fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      expect(onResolve).toHaveBeenCalledWith('reply', 'why', undefined, 'Drop it.');
      view.unmount();
    });

    it('keeps the typed reply and the note when the send is refused', async () => {
      const { fireEvent } = await import('@testing-library/react');
      const onResolve = vi.fn().mockResolvedValue(false);
      const view = await open({ reply: available, onResolve });
      fireEvent.change(view.getByTestId('halt-modal-note-input'), { target: { value: 'why' } });
      fireEvent.change(view.getByTestId('halt-modal-reply-input'), {
        target: { value: 'Drop it.' },
      });
      fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect((view.getByTestId('halt-resolve-reply-btn') as HTMLButtonElement).disabled).toBe(
          false,
        ),
      );
      expect(value(view.getByTestId('halt-modal-reply-input'))).toBe('Drop it.');
      expect(value(view.getByTestId('halt-modal-note-input'))).toBe('why');
      view.unmount();
    });

    it('does not carry a typed reply over to another halt', async () => {
      const { fireEvent } = await import('@testing-library/react');
      const view = await open({ reply: available });
      fireEvent.change(view.getByTestId('halt-modal-reply-input'), {
        target: { value: 'Drop it.' },
      });
      view.rerender(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: { ...asking, timestamp: '2026-10-07T11:00:00.000Z' },
          reply: available,
        }),
      );
      expect(value(view.getByTestId('halt-modal-reply-input'))).toBe('');
      view.unmount();
    });

    it('shows the reason in place of the field when a reply is not possible', async () => {
      const view = await open({ reply: noSession });
      expect(view.queryByTestId('halt-modal-reply-input')).toBeNull();
      expect(view.queryByTestId('halt-resolve-reply-btn')).toBeNull();
      expect(view.getByTestId('halt-modal-reply-unavailable').textContent).toBe(
        'A reply is not possible: the halted run stored no session ID. A retry starts the phase again in a new session, without this conversation.',
      );
      const retry = view.getByTestId('halt-resolve-retry-btn');
      expect(retry.textContent).toBe('Retry in a new session');
      expect(retry.getAttribute('title')).toBe(
        'Start the phase again in a new session, without this conversation',
      );
      view.unmount();
    });

    it('shows neither a field nor a notice until the check is made', async () => {
      for (const reply of [null, undefined]) {
        const view = await open({ reply });
        expect(view.queryByTestId('halt-modal-reply-input')).toBeNull();
        expect(view.queryByTestId('halt-resolve-reply-btn')).toBeNull();
        expect(view.queryByTestId('halt-modal-reply-unavailable')).toBeNull();
        expect(view.getByTestId('halt-resolve-retry-btn').textContent).toBe('Retry Task');
        view.unmount();
      }
    });

    it('explains a lost session, offers no reply, and names the retry a new session', async () => {
      const view = await open({
        haltData: {
          taskId: TASK,
          reason: 'SESSION_LOST',
          message: 'Halted: the reply was answered by another session.',
        },
      });
      const text = view.getByTestId('halt-modal-session-lost').textContent ?? '';
      expect(text).toContain("The agent's session could not be continued");
      expect(text).toContain('Nothing further ran.');
      expect(view.queryByTestId('halt-modal-reply-input')).toBeNull();
      expect(view.queryByTestId('halt-resolve-reply-btn')).toBeNull();
      expect(view.queryByTestId('halt-modal-reply-unavailable')).toBeNull();
      expect(view.getByTestId('halt-resolve-retry-btn').textContent).toBe('Retry in a new session');
      view.unmount();
    });

    it('links to the run details on an agent’s halt, and on no other', async () => {
      const { fireEvent } = await import('@testing-library/react');
      const onOpenRunDetails = vi.fn();
      const view = await open({ reply: available, onOpenRunDetails });
      fireEvent.click(view.getByTestId('halt-modal-run-details-link'));
      expect(onOpenRunDetails).toHaveBeenCalledTimes(1);
      view.unmount();

      const lost = await open({
        haltData: { taskId: TASK, reason: 'SESSION_LOST', message: 'm' },
        onOpenRunDetails,
      });
      expect(lost.getByTestId('halt-modal-run-details-link')).toBeTruthy();
      lost.unmount();

      for (const haltData of [
        { taskId: TASK, reason: 'REVIEW_GATE_FAILED', message: 'm' },
        { taskId: TASK, reason: 'FOREIGN_GIT_CONFLICT', message: 'm' },
        { reason: 'NEEDS_OWNER_DECISION', message: 'm' },
      ]) {
        const other = await open({ haltData, onOpenRunDetails });
        expect(other.queryByTestId('halt-modal-run-details-link')).toBeNull();
        other.unmount();
      }
      // Without a handler there is nowhere to go.
      const bare = await open({ reply: available });
      expect(bare.queryByTestId('halt-modal-run-details-link')).toBeNull();
      bare.unmount();
    });
  });

  describe('through the cockpit', () => {
    const tools = async () => await import('@testing-library/react');
    const dialogOpen = (view: { getByTestId: (id: string) => HTMLElement }) =>
      view.getByTestId('halt-modal-dialog').hasAttribute('open');

    it('the owner reads the questions, types an answer and sends it without leaving the cockpit', async () => {
      const { fireEvent } = await tools();
      const daemon = haltedDaemon([halted()]);
      daemon.resolve = { accept: true };
      const view = await renderLiveApp(daemon);

      const field = await view.findByTestId('halt-modal-reply-input');
      expect(view.getByTestId('view-cockpit')).toBeTruthy();
      expect(view.getByTestId('halt-modal-agent-summary').textContent).toBe(asking.agentSummary);
      expect(view.getByTestId('halt-modal-agent-questions').textContent).toContain(
        'Keep the old column, or drop it?',
      );
      // The check read the task's newest execution, once.
      expect(executionCalls(daemon)).toEqual([
        `GET /api/executions?taskId=${encodeURIComponent(TASK)}&limit=1&projectId=p1`,
      ]);

      fireEvent.change(field, { target: { value: 'Drop it.' } });
      fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
      await waitFor(() =>
        expect(daemon.bodies['POST /api/projects/p1/run/resolve']).toHaveLength(1),
      );
      expect(daemon.bodies['POST /api/projects/p1/run/resolve']![0]).toEqual({
        action: 'reply',
        taskId: TASK,
        reply: 'Drop it.',
      });
      // Sent: the modal closes and the cockpit follows the run.
      await waitFor(() => expect(dialogOpen(view)).toBe(false));
      expect(view.getByTestId('view-cockpit')).toBeTruthy();
      await waitFor(() => expect(view.getByTestId('cockpit-status-running')).toBeTruthy());
    });

    it('the owner answers each question and the daemon receives them paired', async () => {
      const { fireEvent } = await tools();
      const daemon = haltedDaemon([halted()]);
      daemon.resolve = { accept: true };
      const view = await renderLiveApp(daemon);

      const field = await view.findByTestId('halt-modal-question-answer-0');
      fireEvent.change(field, { target: { value: 'Drop it.' } });
      fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
      await waitFor(() =>
        expect(daemon.bodies['POST /api/projects/p1/run/resolve']).toHaveLength(1),
      );
      expect(daemon.bodies['POST /api/projects/p1/run/resolve']![0]).toEqual({
        action: 'reply',
        taskId: TASK,
        reply:
          'My answers to your questions, in the order you asked them:\n\n1. Keep the old column, or drop it?\nAnswer: Drop it.',
      });
    });

    it('shows the daemon’s refusal and keeps the text', async () => {
      const { fireEvent } = await tools();
      const refusal =
        'Task M4.2·0 is ahead of M4.2·1 in the queue and is not finished, so the run would not send this reply next; finish, skip or reorder it first';
      const daemon = haltedDaemon([halted()]);
      daemon.resolve = { refuse: refusal };
      const view = await renderLiveApp(daemon);

      const field = (await view.findByTestId('halt-modal-reply-input')) as HTMLTextAreaElement;
      fireEvent.change(field, { target: { value: 'Drop it.' } });
      fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
      expect((await view.findByTestId('halt-modal-resolve-error')).textContent).toBe(refusal);
      expect(dialogOpen(view)).toBe(true);
      expect((view.getByTestId('halt-modal-reply-input') as HTMLTextAreaElement).value).toBe(
        'Drop it.',
      );
      expect((view.getByTestId('halt-resolve-reply-btn') as HTMLButtonElement).disabled).toBe(
        false,
      );
    });

    it('keeps the text when the request gets no answer', async () => {
      const { fireEvent } = await tools();
      const daemon = haltedDaemon([halted()]);
      const view = await renderLiveApp(daemon);

      const field = await view.findByTestId('halt-modal-reply-input');
      fireEvent.change(field, { target: { value: 'Drop it.' } });
      daemon.down = true;
      fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
      expect((await view.findByTestId('halt-modal-resolve-error')).textContent).toBe(
        'Resolve request failed: Failed to fetch',
      );
      expect(dialogOpen(view)).toBe(true);
      expect((view.getByTestId('halt-modal-reply-input') as HTMLTextAreaElement).value).toBe(
        'Drop it.',
      );
    });

    const unavailable: Array<[string, Array<Record<string, unknown>>, string]> = [
      ['the task has never run', [], 'this task has no run to reply to'],
      [
        'the newest run is still going',
        [halted({ state: 'running', endedAt: null, exitCode: null })],
        "the task's newest run is still going",
      ],
      [
        'the last turn was answered by another session',
        [halted({ haltReason: 'SESSION_LOST' })],
        'the last turn was answered by another session',
      ],
      [
        'the halt did not follow the newest execution',
        [halted({ id: 'e-newer', phase: 'review' }), halted()],
        "this halt did not follow an agent's run",
      ],
      [
        'the run stored no session ID',
        [halted({ sessionId: null })],
        'the halted run stored no session ID',
      ],
      [
        'the harness cannot continue a session',
        [halted({ harness: 'unknown' })],
        'unknown sessions cannot be continued',
      ],
    ];
    for (const [name, executions, why] of unavailable) {
      it(`offers no reply and says why when ${name}`, async () => {
        const daemon = haltedDaemon(executions);
        const view = await renderLiveApp(daemon);

        const notice = await view.findByTestId('halt-modal-reply-unavailable');
        expect(notice.textContent).toContain(`A reply is not possible: ${why}`);
        expect(notice.textContent).toContain('in a new session, without this conversation');
        expect(view.queryByTestId('halt-modal-reply-input')).toBeNull();
        expect(view.queryByTestId('halt-resolve-reply-btn')).toBeNull();
        expect(view.getByTestId('halt-resolve-retry-btn').textContent).toBe(
          'Retry in a new session',
        );
      });
    }

    it('offers no reply when the check itself fails, with the daemon’s own message', async () => {
      const daemon = haltedDaemon([halted()]);
      daemon.executionsError = { status: 503, message: 'Execution records are unavailable' };
      const view = await renderLiveApp(daemon);

      expect((await view.findByTestId('halt-modal-reply-unavailable')).textContent).toContain(
        'Whether a reply is possible could not be checked: The daemon answered with an error: Execution records are unavailable.',
      );
      expect(view.queryByTestId('halt-modal-reply-input')).toBeNull();
    });

    it('leaves a halt that is not a reply halt as it was, and reads nothing for it', async () => {
      for (const reason of ['REVIEW_GATE_FAILED', 'FOREIGN_GIT_CONFLICT', 'NEEDS_CLARIFICATION']) {
        const daemon = haltedDaemon([halted()], {
          taskId: TASK,
          reason,
          message: `Halted: ${reason}`,
          timestamp: '2026-10-07T10:00:00.000Z',
        });
        const view = await renderLiveApp(daemon);
        await waitFor(() => expect(dialogOpen(view)).toBe(true));
        await settle();

        expect(executionCalls(daemon), reason).toEqual([]);
        expect(view.queryByTestId('halt-modal-reply-input')).toBeNull();
        expect(view.queryByTestId('halt-resolve-reply-btn')).toBeNull();
        expect(view.queryByTestId('halt-modal-reply-unavailable')).toBeNull();
        expect(view.queryByTestId('halt-modal-session-lost')).toBeNull();
        expect(view.queryByTestId('halt-modal-run-details-link')).toBeNull();
        expect(view.getByTestId('halt-resolve-retry-btn').textContent).toBe('Retry Task');
        resetFakeDaemon();
      }
    });

    it('explains a SESSION_LOST halt and reads nothing for it', async () => {
      const daemon = haltedDaemon([halted({ haltReason: 'SESSION_LOST' })], {
        taskId: TASK,
        reason: 'SESSION_LOST',
        message: 'Halted: the reply was answered by another session.',
        executionId: 'e-halted',
        timestamp: '2026-10-07T10:00:00.000Z',
      });
      const view = await renderLiveApp(daemon);

      const text = (await view.findByTestId('halt-modal-session-lost')).textContent ?? '';
      expect(text).toContain("The agent's session could not be continued");
      expect(text).toContain('Nothing further ran.');
      await settle();
      expect(executionCalls(daemon)).toEqual([]);
      expect(view.queryByTestId('halt-modal-reply-input')).toBeNull();
      expect(view.getByTestId('halt-resolve-retry-btn').textContent).toBe('Retry in a new session');
    });

    it('opens the run details from the modal, on the output of the run the reply continues', async () => {
      const { fireEvent } = await tools();
      const daemon = haltedDaemon([halted(), halted({ id: 'e-older', phase: 'refine' })]);
      const view = await renderLiveApp(daemon);

      await view.findByTestId('halt-modal-reply-input');
      fireEvent.click(view.getByTestId('halt-modal-run-details-link'));
      expect((await view.findByTestId('run-details-title')).textContent).toContain(TASK);
      await view.findByTestId('run-output-e-halted');
      expect(view.queryByTestId('run-output-e-older')).toBeNull();
      // The reply can be written there too.
      expect(await view.findByTestId('run-reply-input')).toBeTruthy();
    });
  });
});

describe('The retry note and the clarification answers (#M8.4·3)', () => {
  const labelOf = (haltData: HaltModalData) => {
    const html = renderToString(React.createElement(HaltModal, { isOpen: true, haltData }));
    return html.match(/<label for="halt-resolution-note"[^>]*>([^<]*)<\/label>/)![1];
  };

  it('says that a retry sends the note to the agent, and that a skip or an abort only records it', () => {
    const label = labelOf({ taskId: 'A1', reason: 'HARNESS_EXECUTION_FAILED', message: 'boom' });
    expect(label).toBe(
      'Note (Optional). A retry sends it to the agent; a skip or an abort only records it:',
    );
  });

  it('says the same on a halt that can be approved, where the note is required to approve', () => {
    const label = labelOf({ taskId: 'A1', reason: 'REVIEW_GATE_FAILED', message: 'm' });
    expect(label).toBe('Note (required to approve as is). A retry sends it to the agent:');
    // At the round limit, one more round sends it too.
    expect(labelOf({ taskId: 'A1', reason: 'REWORK_CAP_EXCEEDED', message: 'm' })).toBe(
      'Note (required to approve as is). One more round or a retry sends it to the agent:',
    );
  });

  it('takes one answer for each question of a clarification halt, and sends them in order', async () => {
    const { fireEvent, render } = await import('@testing-library/react');
    const onResolve = vi.fn().mockResolvedValue(true);
    const view = render(
      React.createElement(HaltModal, {
        isOpen: true,
        onResolve,
        haltData: {
          taskId: 'A1',
          reason: 'NEEDS_CLARIFICATION',
          message: 'Halted: Task requires clarification (2 question(s) pending).',
          clarificationQuestions: ['Which table holds the run records?', 'May I add a column?'],
        },
      }),
    );
    const submit = view.getByTestId('halt-resolve-clarify-btn') as HTMLButtonElement;
    expect(view.queryByTestId('halt-modal-answer-2')).toBeNull();
    expect(view.getByTestId('halt-modal-answers-progress').textContent).toContain(
      'Answered 0 of 2.',
    );
    expect(submit.title).toBe('Answer every question first');
    // One answer is not an answer to both questions.
    fireEvent.change(view.getByTestId('halt-modal-answer-0'), {
      target: { value: ' The executions table. ' },
    });
    expect(submit.disabled).toBe(true);
    expect(view.getByTestId('halt-modal-answers-progress').textContent).toContain(
      'Answered 1 of 2.',
    );
    fireEvent.change(view.getByTestId('halt-modal-answer-1'), { target: { value: 'Yes.' } });
    expect(submit.disabled).toBe(false);
    expect(view.queryByTestId('halt-modal-answers-progress')).toBeNull();

    fireEvent.click(submit);
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve).toHaveBeenCalledWith('clarify', undefined, ['The executions table.', 'Yes.']);
    view.unmount();
  });

  describe('one more round at the review round limit', () => {
    const capHalt: HaltModalData = {
      taskId: 'M15·02',
      reason: 'REWORK_CAP_EXCEEDED',
      message: 'Halted: Rework attempt cap exceeded (3/3 failed review rounds).',
      failedRounds: 3,
      maxReworkRounds: 3,
    };

    it('offers one more round as the main action, sending the note with it', async () => {
      const { render, fireEvent } = await import('@testing-library/react');
      const onResolve = vi.fn().mockResolvedValue(true);
      const view = render(
        React.createElement(HaltModal, { isOpen: true, onResolve, haltData: capHalt }),
      );
      expect(view.getByTestId('halt-modal-extra-round').textContent).toContain(
        'the pipeline stays as it is',
      );
      const more = view.getByTestId('halt-resolve-extra-round-btn');
      expect(more.textContent).toBe('One more round');
      expect(more.className).toContain('baymax-btn--primary');
      expect(view.getByTestId('halt-resolve-retry-btn').className).toContain(
        'baymax-btn--secondary',
      );
      // Approve as is is still there, and still needs a note.
      expect((view.getByTestId('halt-resolve-approve-btn') as HTMLButtonElement).disabled).toBe(
        true,
      );

      fireEvent.change(view.getByTestId('halt-modal-note-input'), {
        target: { value: ' Fix the stale responses first ' },
      });
      fireEvent.click(more);
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      expect(onResolve).toHaveBeenCalledWith(
        'extra_round',
        'Fix the stale responses first',
        undefined,
      );
      view.unmount();
    });

    it('is not offered for any other halt', async () => {
      const { render } = await import('@testing-library/react');
      for (const reason of ['REVIEW_GATE_FAILED', 'HARNESS_EXECUTION_FAILED']) {
        const view = render(
          React.createElement(HaltModal, {
            isOpen: true,
            haltData: { taskId: 'M15·02', reason, message: 'Halted.' },
          }),
        );
        expect(view.queryByTestId('halt-resolve-extra-round-btn')).toBeNull();
        expect(view.queryByTestId('halt-modal-extra-round')).toBeNull();
        view.unmount();
      }
    });
  });

  describe('budget limit halt', () => {
    const budgetHalt: HaltModalData = {
      taskId: 'M15·02',
      reason: 'BUDGET_LIMIT_REACHED',
      message: 'The claude run stopped at its budget limit.',
      budget: { limitUsd: 10, taskSpentUsd: 12.0279 },
    };

    it('offers only adding the limit and stopping, with the spend of all the runs', async () => {
      const { render, fireEvent } = await import('@testing-library/react');
      const onResolve = vi.fn().mockResolvedValue(true);
      const view = render(
        React.createElement(HaltModal, {
          isOpen: true,
          onResolve,
          haltData: budgetHalt,
          reply: { available: true, executionId: 'e1' },
        }),
      );
      expect(view.getByTestId('halt-modal-budget-spent').textContent).toContain(
        'used its $10 limit. The task has spent $12.03 across all its runs.',
      );
      expect(view.getByTestId('halt-modal-budget').textContent).toContain('uncommitted');
      for (const hidden of [
        'halt-resolve-retry-btn',
        'halt-resolve-skip-btn',
        'halt-resolve-abort-btn',
        'halt-resolve-reply-btn',
        'halt-modal-reply-input',
        'halt-modal-note-input',
      ]) {
        expect(view.queryByTestId(hidden)).toBeNull();
      }

      const add = view.getByTestId('halt-budget-add-btn');
      expect(add.textContent).toBe("Add $10 to this task's limit");
      fireEvent.click(add);
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      expect(onResolve.mock.calls[0]![0]).toBe('add_budget');
      view.unmount();
    });

    it('stops the run from the same dialog', async () => {
      const { render, fireEvent } = await import('@testing-library/react');
      const onResolve = vi.fn().mockResolvedValue(true);
      const view = render(
        React.createElement(HaltModal, { isOpen: true, onResolve, haltData: budgetHalt }),
      );
      fireEvent.click(view.getByTestId('halt-budget-stop-btn'));
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      expect(onResolve.mock.calls[0]![0]).toBe('abort');
      view.unmount();
    });

    it('keeps the usual actions on a halt with no budget', () => {
      const html = renderToString(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: { reason: 'HARNESS_EXECUTION_FAILED', message: 'It failed.' },
        }),
      );
      expect(html).toContain('halt-resolve-retry-btn');
      expect(html).not.toContain('halt-budget-add-btn');
    });

    it('names the reason', () => {
      expect(formatHaltReasonLabel('BUDGET_LIMIT_REACHED')).toBe('Budget Limit Reached');
    });
  });

  describe('a review the environment stopped', () => {
    const SUMMARY = 'Computer Use was not approved to use Google Chrome. CI passed.';
    const environmentHalt: HaltModalData = {
      taskId: 'M15·02',
      reason: 'ENVIRONMENT_LIMIT',
      message: `A required check cannot run in this environment: ${SUMMARY}`,
      agentSummary: SUMMARY,
    };

    it('says what the limit is, and asks nothing a chat answer would have to resolve', async () => {
      const { render } = await import('@testing-library/react');
      const view = render(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: environmentHalt,
          reply: { available: true, executionId: 'e1' },
        }),
      );
      expect(view.getByTestId('halt-modal-environment-limit').textContent).toContain(
        'no answer here can lift it',
      );
      expect(view.queryByTestId('halt-modal-agent-questions')).toBeNull();
      expect(view.queryByTestId('halt-modal-question-answer-0')).toBeNull();
      expect(view.queryByTestId('halt-modal-answers-notice')).toBeNull();
      view.unmount();
    });

    it('offers the ways on: a waiver in the agent’s session, and an approval with a note', async () => {
      const { render, fireEvent } = await import('@testing-library/react');
      const onResolve = vi.fn().mockResolvedValue(true);
      const view = render(
        React.createElement(HaltModal, {
          isOpen: true,
          onResolve,
          haltData: environmentHalt,
          reply: { available: true, executionId: 'e1' },
        }),
      );
      const ways = view.getByTestId('halt-modal-environment-ways').textContent;
      expect(ways).toContain('name the check in a reply');
      expect(ways).toContain('Approve as is');
      expect(ways).toContain('change where the review stage runs');
      expect(view.getByTestId('halt-modal-reply').textContent).toContain('Waive a check');

      const waiver = 'I waive the browser check.';
      fireEvent.change(view.getByTestId('halt-modal-reply-input'), { target: { value: waiver } });
      fireEvent.click(view.getByTestId('halt-resolve-reply-btn'));
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      expect(onResolve).toHaveBeenCalledWith('reply', undefined, undefined, waiver);

      const approve = view.getByTestId('halt-resolve-approve-btn') as HTMLButtonElement;
      expect(approve.disabled).toBe(true);
      expect(view.getByTestId('halt-modal-approval').textContent).toContain(
        'so this work has no passing review',
      );
      fireEvent.change(view.getByTestId('halt-modal-note-input'), {
        target: { value: 'Checked the page by hand' },
      });
      fireEvent.click(view.getByTestId('halt-resolve-approve-btn'));
      fireEvent.click(view.getByTestId('halt-approve-confirm-btn'));
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(2));
      expect(onResolve).toHaveBeenLastCalledWith('approve', 'Checked the page by hand', undefined);
      view.unmount();
    });

    it('takes the waiver through a retry note where the agent’s session cannot be continued', () => {
      const html = renderToString(
        React.createElement(HaltModal, {
          isOpen: true,
          haltData: environmentHalt,
          reply: { available: false, why: 'the halted run stored no session ID' },
        }),
      );
      expect(html).toContain('name the check in the note and retry');
      expect(html).not.toContain('halt-modal-reply-input');
    });

    it('names the reason', () => {
      expect(formatHaltReasonLabel('ENVIRONMENT_LIMIT')).toBe('Environment Limit');
    });
  });
});
