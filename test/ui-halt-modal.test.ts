// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { HaltModal, formatHaltReasonLabel, HaltModalData } from '../ui/src/components/HaltModal.js';
import { App } from '../ui/src/App.js';
import { submitHaltResolution } from '../ui/src/haltResolution.js';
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

    it('renders optional resolution note input with placeholder', () => {
      const html = renderToString(React.createElement(HaltModal, { isOpen: true }));
      expect(html).toContain('data-testid="halt-modal-note-input"');
      expect(html).toContain('Resolution Note or Instruction (Optional):');
      expect(html).toContain(
        'placeholder="e.g. Fixed syntax error in spec, rerun with higher retry cap..."',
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

  it('reports a refused resolution as not ok with the server message', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'No halted queue run to resolve' } }), {
          status: 409,
        }),
    );
    const outcome = await submitHaltResolution({ action: 'retry' }, fetchImpl as typeof fetch);
    expect(outcome).toEqual({ ok: false, message: 'No halted queue run to resolve' });
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/queue/resolve',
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
      { action: 'clarify', answers: ['SQLite'] },
      fetchImpl as typeof fetch,
    );
    expect(outcome).toEqual({ ok: true, message: 'resumed', run });
  });

  it('reports an unreachable daemon as not ok', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connection refused');
    });
    const outcome = await submitHaltResolution({ action: 'abort' }, fetchImpl as typeof fetch);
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
