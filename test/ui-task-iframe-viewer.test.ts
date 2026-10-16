// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { TaskIframeViewer, resolveTaskDocUrl } from '../ui/src/components/TaskIframeViewer.js';
import { App } from '../ui/src/App.js';
import { waitFor } from '@testing-library/react';
import {
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

// A failed wait must not leak the stubbed fetch into the rest of the file.
afterEach(() => resetFakeDaemon());

describe('TaskIframeViewer Component & Sandboxed Preview (#M4.4·1)', () => {
  describe('resolveTaskDocUrl helper', () => {
    it('returns empty string for undefined, empty, or whitespace href', () => {
      expect(resolveTaskDocUrl()).toBe('');
      expect(resolveTaskDocUrl('')).toBe('');
      expect(resolveTaskDocUrl('   ')).toBe('');
    });

    it('returns verbatim fully-qualified http/https URLs', () => {
      expect(resolveTaskDocUrl('https://example.com/spec.html')).toBe(
        'https://example.com/spec.html',
      );
      expect(resolveTaskDocUrl('http://127.0.0.1:4000/docs/tasks/task-1.html')).toBe(
        'http://127.0.0.1:4000/docs/tasks/task-1.html',
      );
    });

    it('normalizes relative milestone task paths to Fastify /docs/tasks/ endpoint', () => {
      expect(
        resolveTaskDocUrl(
          'm4/m4.4-native-task-iframe-viewer-inspection-drawer/feature-isolated-task-preview-iframe.html',
        ),
      ).toBe(
        '/docs/tasks/m4/m4.4-native-task-iframe-viewer-inspection-drawer/feature-isolated-task-preview-iframe.html',
      );
    });

    it('handles paths already prefixed with /docs/ or docs/', () => {
      expect(resolveTaskDocUrl('/docs/tasks/m1/task-spec.html')).toBe(
        '/docs/tasks/m1/task-spec.html',
      );
      expect(resolveTaskDocUrl('docs/tasks/m1/task-spec.html')).toBe(
        '/docs/tasks/m1/task-spec.html',
      );
    });

    it('handles paths prefixed with /tasks/ or tasks/', () => {
      expect(resolveTaskDocUrl('/tasks/m2/task-test.html')).toBe('/docs/tasks/m2/task-test.html');
      expect(resolveTaskDocUrl('tasks/m2/task-test.html')).toBe('/docs/tasks/m2/task-test.html');
    });

    it('prepends baseUrl without double slashes when specified', () => {
      expect(resolveTaskDocUrl('m4/task-1.html', 'http://localhost:3000/')).toBe(
        'http://localhost:3000/docs/tasks/m4/task-1.html',
      );
      expect(resolveTaskDocUrl('/docs/tasks/m4/task-1.html', 'http://localhost:3000')).toBe(
        'http://localhost:3000/docs/tasks/m4/task-1.html',
      );
    });
  });

  describe('Isolated Sandbox Iframe Rendering (AC 1, AC 2)', () => {
    const defaultTask = {
      id: 'M4.4·1',
      title: 'Isolated Task Preview Iframe',
      status: 'In progress',
      href: 'm4/m4.4-native-task-iframe-viewer-inspection-drawer/feature-isolated-task-preview-iframe.html',
      milestoneId: 'm4.4',
      milestoneTitle: 'M4.4 — Native task iframe viewer & inspection drawer',
    };

    it('mounts an iframe pointing to resolved Fastify static doc endpoint', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task: defaultTask }));
      expect(html).toContain('<iframe');
      expect(html).toContain('data-testid="task-iframe-element"');
      expect(html).toContain(
        'src="/docs/tasks/m4/m4.4-native-task-iframe-viewer-inspection-drawer/feature-isolated-task-preview-iframe.html"',
      );
    });

    it('strictly applies sandbox="allow-scripts allow-forms" without allow-same-origin or allow-top-navigation', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task: defaultTask }));
      expect(html).toContain('sandbox="allow-scripts allow-forms"');
      expect(html).not.toContain('allow-same-origin');
      expect(html).not.toContain('allow-top-navigation');
    });

    it('provides accessible region landmark, title, and iframe aria-label', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task: defaultTask }));
      expect(html).toContain('role="region"');
      expect(html).toContain('aria-label="Task document preview viewer"');
      expect(html).toContain('title="Task Document Preview - M4.4·1"');
      expect(html).toContain('aria-label="Task document preview iframe"');
    });

    it('renders initial loading overlay with spinner when iframe is mounting', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task: defaultTask }));
      expect(html).toContain('data-testid="task-iframe-loading"');
      expect(html).toContain('Loading task document from disk...');
      expect(html).toContain('task-iframe-spinner');
    });
  });

  describe('Viewer Toolbar Controls & Actions (AC 3, AC 4, AC 5)', () => {
    const task = {
      id: 'M4.4·1',
      title: 'Isolated Task Preview Iframe',
      status: 'Ready',
      href: 'm4/m4.4-native-task-iframe-viewer-inspection-drawer/feature-isolated-task-preview-iframe.html',
    };

    it('renders task ID pill, title, and disk status pill in toolbar', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task }));
      expect(html).toContain('data-testid="task-iframe-id"');
      expect(html).toContain('M4.4·1');
      expect(html).toContain('data-testid="task-iframe-title"');
      expect(html).toContain('Isolated Task Preview Iframe');
      expect(html).toContain('data-testid="task-iframe-status"');
      expect(html).toContain('status-pill--ready');
      expect(html).toContain('Ready');
    });

    it('renders manual reload button in toolbar (AC 3)', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task }));
      expect(html).toContain('data-testid="task-iframe-reload-btn"');
      expect(html).toContain('↻ Reload');
      expect(html).toContain('aria-label="Reload task document"');
    });

    it('renders external tab link with target="_blank" and rel="noopener noreferrer" (AC 5)', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task }));
      expect(html).toContain('data-testid="task-iframe-external-link"');
      expect(html).toContain('target="_blank"');
      expect(html).toContain('rel="noopener noreferrer"');
      expect(html).toContain('↗ Open in Tab');
      expect(html).toContain(
        'href="/docs/tasks/m4/m4.4-native-task-iframe-viewer-inspection-drawer/feature-isolated-task-preview-iframe.html"',
      );
    });

    it('renders expand/collapse toggle button', () => {
      const collapsedHtml = renderToString(
        React.createElement(TaskIframeViewer, { task, initialExpanded: false }),
      );
      expect(collapsedHtml).toContain('data-testid="task-iframe-expand-btn"');
      expect(collapsedHtml).toContain('⤢ Expand');

      const expandedHtml = renderToString(
        React.createElement(TaskIframeViewer, { task, initialExpanded: true }),
      );
      expect(expandedHtml).toContain('task-iframe-viewer--expanded');
      expect(expandedHtml).toContain('⤡ Collapse');
    });

    it('renders optional close button when onClose callback is provided', () => {
      const onClose = vi.fn();
      const html = renderToString(React.createElement(TaskIframeViewer, { task, onClose }));
      expect(html).toContain('data-testid="task-iframe-close-btn"');
      expect(html).toContain('aria-label="Close document preview"');
    });

    it('supports standalone props without task object (taskHref, taskId, taskTitle, taskStatus)', () => {
      const html = renderToString(
        React.createElement(TaskIframeViewer, {
          taskId: 'CUSTOM·9',
          taskTitle: 'Custom Direct Spec',
          taskStatus: 'Halted',
          taskHref: 'custom/spec.html',
        }),
      );
      expect(html).toContain('CUSTOM·9');
      expect(html).toContain('Custom Direct Spec');
      expect(html).toContain('status-pill--danger');
      expect(html).toContain('Halted');
      expect(html).toContain('src="/docs/tasks/custom/spec.html"');
    });
  });

  describe('Status Pill Styling Mapping', () => {
    const checkStatus = (status: string, expectedClass: string) => {
      const html = renderToString(
        React.createElement(TaskIframeViewer, {
          taskStatus: status,
          taskHref: 'test.html',
        }),
      );
      expect(html).toContain(expectedClass);
    };

    it('maps Ready and Done statuses to good/ready badge classes', () => {
      checkStatus('Ready', 'status-pill--ready');
      checkStatus('Done', 'status-pill--ready');
      checkStatus('Completed', 'status-pill--ready');
    });

    it('maps Running and In progress statuses to running badge classes', () => {
      checkStatus('Running', 'status-pill--running');
      checkStatus('In progress', 'status-pill--running');
    });

    it('maps Paused status to paused badge class', () => {
      checkStatus('Paused', 'status-pill--paused');
    });

    it('maps Halted status to danger badge class', () => {
      checkStatus('Halted', 'status-pill--danger');
    });

    it('maps Open, Proposed, In Review, QA to idle badge class', () => {
      checkStatus('Open', 'status-pill--idle');
      checkStatus('Proposed', 'status-pill--idle');
      checkStatus('In Review', 'status-pill--idle');
      checkStatus('QA', 'status-pill--idle');
    });
  });

  describe('Empty State Fallback Handling (AC 6)', () => {
    it('renders accessible empty state placeholder when task is null or undefined', () => {
      const html = renderToString(React.createElement(TaskIframeViewer, { task: null }));
      expect(html).toContain('data-testid="task-iframe-empty-state"');
      expect(html).toContain('No Task Selected');
      expect(html).toContain('Select any task from the execution queue or catalog staging drawer');
      expect(html).not.toContain('<iframe');
    });

    it('renders empty state when task object has empty href', () => {
      const html = renderToString(
        React.createElement(TaskIframeViewer, {
          task: { id: 'EMPTY·1', title: 'Empty Href', status: 'Ready', href: '' },
        }),
      );
      expect(html).toContain('data-testid="task-iframe-empty-state"');
      expect(html).toContain('No Task Selected');
      expect(html).not.toContain('<iframe');
    });
  });

  describe('App Integration in Cockpit View', () => {
    it('renders TaskIframeViewer in cockpit view with empty state when queue is empty', async () => {
      const daemon = installFakeDaemon();
      const { container } = await renderLiveApp(daemon, { initialTab: 'cockpit' });
      const html = container.innerHTML;
      resetFakeDaemon();
      expect(html).toContain('data-testid="task-iframe-viewer"');
      expect(html).toContain('data-testid="task-iframe-empty-state"');
      expect(html).toContain('No Task Selected');
    });

    it('renders TaskIframeViewer populated with the active task when queue has staged tasks', async () => {
      const daemon = installFakeDaemon({ items: stagedItems(2) });
      const { container } = await renderLiveApp(daemon, { initialTab: 'cockpit' });
      await waitFor(() => expect(container.innerHTML).toContain('Staged Task 1'));
      const html = container.innerHTML;
      resetFakeDaemon();
      expect(html).toContain('data-testid="task-iframe-viewer"');
      expect(html).toContain('data-testid="task-iframe-element"');
      expect(html).toContain('M4.2·1');
      expect(html).toContain('Staged Task 1');
    });

    it('renders TaskIframeViewer with initialSelectedTask when provided', () => {
      const customTask = {
        id: 'M4.4·1',
        title: 'Isolated Task Preview Iframe',
        status: 'In progress',
        href: 'm4/m4.4-native-task-iframe-viewer-inspection-drawer/feature-isolated-task-preview-iframe.html',
      };

      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
          initialSelectedTask: customTask,
        }),
      );
      expect(html).toContain('data-testid="task-iframe-viewer"');
      expect(html).toContain('data-testid="task-iframe-element"');
      expect(html).toContain('M4.4·1');
      expect(html).toContain('Isolated Task Preview Iframe');
      expect(html).toContain('status-pill--running');
    });
  });

  describe('Mutation Safeguard Test', () => {
    it('strictly guarantees sandbox attributes cannot be bypassed or weakened', () => {
      const html = renderToString(
        React.createElement(TaskIframeViewer, {
          task: {
            id: 'TEST',
            title: 'Test',
            status: 'Ready',
            href: 'test.html',
          },
        }),
      );

      // Must have exactly allow-scripts allow-forms: same-origin access would expose the daemon API
      expect(html).toMatch(/sandbox="allow-scripts\s+allow-forms"/);
      expect(html).not.toMatch(/allow-same-origin/);

      // Must NEVER have allow-top-navigation or allow-top-navigation-by-user-activation
      expect(html).not.toMatch(/allow-top-navigation/);
      expect(html).not.toMatch(/allow-modals/);
      expect(html).not.toMatch(/allow-popups-to-escape-sandbox/);
    });
  });

  describe('Document URLs that name their project (M10.2·1)', () => {
    it('puts the project in the document URL for every href shape', () => {
      expect(resolveTaskDocUrl('m4/task-1.html', '', 'p-1')).toBe(
        '/projects/p-1/docs/tasks/m4/task-1.html',
      );
      expect(resolveTaskDocUrl('/docs/tasks/m1/task-spec.html', '', 'p-1')).toBe(
        '/projects/p-1/docs/tasks/m1/task-spec.html',
      );
      expect(resolveTaskDocUrl('docs/tasks/m1/task-spec.html', '', 'p-1')).toBe(
        '/projects/p-1/docs/tasks/m1/task-spec.html',
      );
      expect(resolveTaskDocUrl('tasks/m2/task-test.html', 'http://localhost:3000/', 'p-1')).toBe(
        'http://localhost:3000/projects/p-1/docs/tasks/m2/task-test.html',
      );
      expect(resolveTaskDocUrl('m4/task-1.html', '', 'a b/c')).toBe(
        '/projects/a%20b%2Fc/docs/tasks/m4/task-1.html',
      );
    });

    it("points the iframe and the open link at the given project's document", () => {
      const html = renderToString(
        React.createElement(TaskIframeViewer, {
          task: { id: 'M1.1·1', title: 'Spec', href: 'm1/task-spec.html' },
          projectId: 'p-2',
        }),
      );
      expect(html).toContain('src="/projects/p-2/docs/tasks/m1/task-spec.html"');
      expect(html).toContain('href="/projects/p-2/docs/tasks/m1/task-spec.html"');
      expect(html).not.toContain('"/docs/tasks/m1/task-spec.html"');
    });

    it("has the cockpit open the selected task from the selected project's URL", () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'cockpit',
          initialProject: 'p-3',
          initialSelectedTask: { id: 'M1.1·1', title: 'Spec', href: 'm1/task-spec.html' },
        }),
      );
      // The cockpit passes a reload key, so the URL carries a cache-busting query.
      expect(html).toContain('src="/projects/p-3/docs/tasks/m1/task-spec.html?_r=');
    });
  });
});
