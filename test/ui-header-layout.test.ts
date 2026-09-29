// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { Header, NAV_TABS, ProjectOption } from '../ui/src/components/Header.js';
import { Layout } from '../ui/src/components/Layout.js';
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

describe('Header & Layout Components (M4.1·2)', () => {
  const sampleProjects: ProjectOption[] = [
    { id: 'baymax-dev', name: 'baymax-dev' },
    { id: 'baymax-core', name: 'baymax-core' },
    { id: 'custom-harness', name: 'custom-harness' },
  ];

  type TestElement = React.ReactElement<{
    children?: unknown;
    'data-testid'?: string;
    onChange?: (e: React.ChangeEvent<HTMLSelectElement>) => void;
    onClick?: () => void;
    [key: string]: unknown;
  }>;

  describe('Header Component', () => {
    it('renders Baymax logo, title, and subtitle correctly', () => {
      const html = renderToString(
        React.createElement(Header, {
          title: 'Baymax Orchestrator',
          subtitle: 'Multi-Agent Cockpit',
        }),
      );

      expect(html).toContain('Baymax Orchestrator');
      expect(html).toContain('Multi-Agent Cockpit');
      expect(html).toContain('baymax-logo');
      expect(html).toContain('data-testid="baymax-header"');
    });

    it('renders project selector dropdown with available projects and active selection', () => {
      const onProjectChange = vi.fn();
      const headerElement = Header({
        projects: sampleProjects,
        activeProjectId: 'baymax-core',
        onProjectChange,
      });

      const html = renderToString(headerElement);
      expect(html).toContain('data-testid="project-selector"');
      expect(html).toContain('data-testid="project-option-baymax-dev"');
      expect(html).toContain('data-testid="project-option-baymax-core"');
      expect(html).toContain('data-testid="project-option-custom-harness"');
      expect(html).toContain('value="baymax-core"');

      // Test onChange handler directly on the element tree
      // Locate the select element in the headerElement children
      const brandGroup = (headerElement.props.children as TestElement[])[0];
      const selectorWrapper = (brandGroup.props.children as TestElement[])[1];
      const selectElement = (selectorWrapper.props.children as TestElement[])[1];

      expect(selectElement.props['data-testid']).toBe('project-selector');
      selectElement.props.onChange?.({
        currentTarget: { value: 'custom-harness' },
      } as React.ChangeEvent<HTMLSelectElement>);

      expect(onProjectChange).toHaveBeenCalledTimes(1);
      expect(onProjectChange).toHaveBeenCalledWith('custom-harness');
    });

    it('renders queue count badge with exact count and appropriate state classes', () => {
      // Empty queue (0)
      const emptyHtml = renderToString(React.createElement(Header, { queueCount: 0 }));
      expect(emptyHtml).toContain('data-testid="queue-count-badge"');
      expect(emptyHtml).toContain('baymax-queue-badge--empty');
      expect(emptyHtml).toContain('0');

      // Staged tasks (> 0)
      const activeHtml = renderToString(React.createElement(Header, { queueCount: 5 }));
      expect(activeHtml).toContain('baymax-queue-badge--active');
      expect(activeHtml).toContain('5');
      expect(activeHtml).toContain('Execution queue: 5 staged tasks');
    });

    it('renders all 5 navigation tabs with ARIA roles and handles tab selection', () => {
      const onTabChange = vi.fn();
      const headerElement = Header({
        activeTab: 'queue',
        onTabChange,
      });

      const html = renderToString(headerElement);
      expect(html).toContain('role="tablist"');
      expect(html).toContain('data-testid="main-navigation"');

      for (const tab of NAV_TABS) {
        expect(html).toContain(`data-testid="nav-tab-${tab.id}"`);
        expect(html).toContain(tab.label);
      }

      // Check active tab attribute
      expect(html).toContain('id="tab-queue" aria-selected="true"');
      expect(html).toContain('id="tab-cockpit" aria-selected="false"');

      // Test tab click handler directly
      const navElement = (headerElement.props.children as TestElement[])[1];
      const tablist = navElement.props.children as TestElement;
      const tabButtons = tablist.props.children as TestElement[];

      const pipelinesButton = tabButtons.find(
        (btn) => btn.props['data-testid'] === 'nav-tab-pipelines',
      );
      expect(pipelinesButton).toBeDefined();

      pipelinesButton?.props.onClick?.();
      expect(onTabChange).toHaveBeenCalledTimes(1);
      expect(onTabChange).toHaveBeenCalledWith('pipelines');
    });

    it('includes accessible labels, roles, and focusable attributes for keyboard navigation', () => {
      const html = renderToString(React.createElement(Header, {}));
      expect(html).toContain('aria-label="Select active project"');
      expect(html).toContain('aria-label="Main Navigation"');
      expect(html).toContain('role="status"');
      expect(html).toContain('tabindex="0"');
    });
  });

  describe('Layout Component', () => {
    it('wraps Header, main role container, and footer with Window Tide shell layout', () => {
      const html = renderToString(
        React.createElement(
          Layout,
          {
            title: 'Layout Shell Test',
            footerText: 'Custom Footer System',
          },
          React.createElement('div', { id: 'test-view-outlet' }, 'Active View Content'),
        ),
      );

      expect(html).toContain('class="baymax-shell"');
      expect(html).toContain('class="baymax-header"');
      expect(html).toContain('class="baymax-main"');
      expect(html).toContain('role="main"');
      expect(html).toContain('class="baymax-footer"');
      expect(html).toContain('Custom Footer System');
      expect(html).toContain('Active View Content');
    });
  });

  describe('App Tab Switching & State Integration', () => {
    it('renders initial Cockpit view by default', () => {
      const html = renderToString(React.createElement(App, {}));
      expect(html).toContain('data-testid="view-cockpit"');
      expect(html).toContain('Operational Execution Cockpit');
      expect(html).toContain('data-testid="cockpit-card-queue"');
      expect(html).toContain('data-testid="cockpit-card-terminal"');
      expect(html).toContain('data-testid="cockpit-card-harnesses"');
    });

    it('renders Queue view when initialTab is set to queue', async () => {
      const daemon = installFakeDaemon({ items: stagedItems(3) });
      const { container } = await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(container.innerHTML).toContain('Staged Task 3'));
      const html = container.innerHTML;
      resetFakeDaemon();
      expect(html).toContain('data-testid="view-queue"');
      expect(html).toContain('Visual Execution Queue &amp; Staging');
      expect(html).toContain('data-testid="queue-management-card"');
      expect(html).toContain('Currently <strong>3</strong>');
      expect(html).toContain('staged for sequential execution');
    });

    it('renders Pipelines view when initialTab is set to pipelines', () => {
      const html = renderToString(React.createElement(App, { initialTab: 'pipelines' }));
      expect(html).toContain('data-testid="view-pipelines"');
      expect(html).toContain('Agent Pipeline Engine');
      expect(html).not.toContain('Standard Autonomous Drain');
    });

    it('renders Costs view when initialTab is set to costs', () => {
      const html = renderToString(React.createElement(App, { initialTab: 'costs' }));
      expect(html).toContain('data-testid="view-costs"');
      expect(html).toContain('Cost Attribution Ledger');
      expect(html).toContain('data-testid="costs-summary-card"');
    });

    it('renders Settings view when initialTab is set to settings', () => {
      const html = renderToString(
        React.createElement(App, { initialTab: 'settings', initialProject: 'baymax-dev' }),
      );
      expect(html).toContain('data-testid="view-settings"');
      expect(html).toContain('Cockpit Settings &amp; Harness Configuration');
      expect(html).toContain('data-testid="settings-card"');
      expect(html).toContain('<code>baymax-dev</code>');
    });
  });
});
