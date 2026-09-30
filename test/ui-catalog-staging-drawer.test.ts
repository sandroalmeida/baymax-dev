// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  CatalogStagingDrawer,
  CatalogStagingManager,
  CatalogDrawerMilestone,
} from '../ui/src/components/CatalogStagingDrawer.js';
import { waitFor } from '@testing-library/react';
import {
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

// A failed wait must not leak the stubbed fetch into the rest of the file.
afterEach(() => resetFakeDaemon());

describe('Catalog Staging Drawer Component & Manager (M4.2·1)', () => {
  const customMilestones: CatalogDrawerMilestone[] = [
    {
      id: 'm1.1',
      title: 'M1.1 — Embedded SQLite configuration engine',
      tasks: [
        {
          id: 'M1.1·1',
          title: 'Database manager SQLite initialization',
          status: 'Open',
          type: 'task',
          href: 'm1/task-db.html',
          milestoneId: 'm1.1',
          milestoneTitle: 'M1.1 — Embedded SQLite configuration engine',
        },
        {
          id: 'M1.1·2',
          title: 'Schema migration runner initial tables',
          status: 'In progress',
          type: 'task',
          href: 'm1/task-migrations.html',
          milestoneId: 'm1.1',
          milestoneTitle: 'M1.1 — Embedded SQLite configuration engine',
        },
      ],
    },
    {
      id: 'm4.2',
      title: 'M4.2 — Visual execution queue & staging manager',
      tasks: [
        {
          id: 'M4.2·1',
          title: 'Catalog staging drawer',
          status: 'Ready',
          type: 'feature',
          href: 'm4/feature-catalog-staging-drawer.html',
          milestoneId: 'm4.2',
          milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
        },
        {
          id: 'M4.2·2',
          title: 'Drag and drop execution queue table',
          status: 'Open',
          type: 'feature',
          href: 'm4/feature-queue-table.html',
          milestoneId: 'm4.2',
          milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
        },
      ],
    },
  ];

  describe('Component SSR & DOM Rendering', () => {
    it('renders nothing when isOpen is false', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: false,
          onClose: vi.fn(),
        }),
      );

      expect(html).toBe('');
    });

    it('renders drawer dialog with accessibility attributes when isOpen is true', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          projectId: 'test-project',
        }),
      );

      expect(html).toContain('data-testid="catalog-staging-drawer-root"');
      expect(html).toContain('data-testid="drawer-backdrop"');
      expect(html).toContain('data-testid="catalog-staging-drawer"');
      expect(html).toContain('role="dialog"');
      expect(html).toContain('aria-modal="true"');
      expect(html).toContain('aria-label="Catalog Staging Drawer"');
      expect(html).toContain('test-project');
    });

    it('displays milestone hierarchy, task titles, and status badges', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: customMilestones,
        }),
      );

      expect(html).toContain('M1.1 — Embedded SQLite configuration engine');
      // & is encoded as &amp; in SSR HTML
      expect(html).toContain('M4.2 — Visual execution queue &amp; staging manager');
      expect(html).toContain('M1.1·1');
      expect(html).toContain('Database manager SQLite initialization');
      expect(html).toContain('M4.2·1');
      expect(html).toContain('Catalog staging drawer');
      expect(html).toContain('badge--good'); // Ready uses badge--good
      expect(html).toContain('badge--dark'); // Open uses badge--dark
    });

    it('marks already-staged tasks with distinct badge and disables their checkboxes', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: customMilestones,
          stagedTaskIds: ['M1.1·1'],
        }),
      );

      // M1.1·1 should be staged
      expect(html).toContain('data-testid="staged-badge-M1.1·1"');
      expect(html).toContain('Staged');
      expect(html).toContain('drawer-task-item--staged');

      // M4.2·1 should not be staged
      expect(html).not.toContain('data-testid="staged-badge-M4.2·1"');
    });

    it('displays loading state message when loading prop is true', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          loading: true,
        }),
      );

      expect(html).toContain('data-testid="drawer-loading"');
      expect(html).toContain('Loading catalog tasks...');
    });

    it('displays empty state when milestones list is empty', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: [],
        }),
      );

      expect(html).toContain('data-testid="drawer-empty-catalog"');
      expect(html).toContain('No task files found');
      expect(html).not.toContain('No tasks match your search');
    });

    it('lists every discovery issue in a notice above the tasks', () => {
      const issues = [
        {
          kind: 'missing-id',
          files: ['m1/task-no-id.html'],
          message: 'Skipped m1/task-no-id.html: missing ID in the report header',
        },
        {
          kind: 'duplicate-id',
          id: '184',
          files: ['m3/task-184-a.html', 'm4/task-184-b.html'],
          message: 'Duplicate ID 184 in 2 files: m3/task-184-a.html, m4/task-184-b.html',
        },
      ];
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: customMilestones,
          issues,
        }),
      );

      expect(html).toContain('data-testid="drawer-catalog-issues"');
      expect(html).toContain('2 catalog issues');
      expect(html).toContain('Skipped m1/task-no-id.html: missing ID in the report header');
      expect(html).toContain('Duplicate ID 184 in 2 files: m3/task-184-a.html, m4/task-184-b.html');
      expect(html).toContain('M1.1·1');
    });

    it('explains an empty catalog whose files were all skipped', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: [],
          issues: [
            {
              kind: 'missing-id',
              files: ['task-a.html'],
              message: 'Skipped task-a.html: missing ID in the report header',
            },
          ],
        }),
      );

      expect(html).toContain('1 catalog issue:');
      expect(html).toContain('Skipped task-a.html: missing ID in the report header');
      expect(html).toContain('data-testid="drawer-empty-catalog"');
    });

    it('shows no issue notice without issues, while loading, or on a load error', () => {
      const issues = [
        { kind: 'missing-id', files: ['task-a.html'], message: 'Skipped task-a.html' },
      ];
      const render = (props: Record<string, unknown>) =>
        renderToString(
          React.createElement(CatalogStagingDrawer, {
            isOpen: true,
            onClose: vi.fn(),
            milestones: customMilestones,
            ...props,
          }),
        );

      expect(render({})).not.toContain('drawer-catalog-issues');
      expect(render({ issues: [] })).not.toContain('drawer-catalog-issues');
      expect(render({ issues, loading: true })).not.toContain('drawer-catalog-issues');
      expect(render({ issues, error: 'boom' })).not.toContain('drawer-catalog-issues');
    });

    it('hides Done tasks, which can never be staged', () => {
      const withDone: CatalogDrawerMilestone[] = [
        {
          id: 'm9',
          title: 'M9 — Mixed',
          tasks: [
            {
              id: 'M9·1',
              title: 'Shipped task',
              status: 'Done',
              milestoneId: 'm9',
              milestoneTitle: 'M9',
            },
            {
              id: 'M9·2',
              title: 'Open task',
              status: 'Open',
              milestoneId: 'm9',
              milestoneTitle: 'M9',
            },
          ],
        },
        {
          id: 'm10',
          title: 'M10 — All shipped',
          tasks: [
            {
              id: 'M10·1',
              title: 'Also shipped',
              status: 'done',
              milestoneId: 'm10',
              milestoneTitle: 'M10',
            },
          ],
        },
      ];
      const manager = new CatalogStagingManager({ milestones: withDone });
      expect(manager.getFilteredMilestones().map((m) => m.id)).toEqual(['m9']);
      expect(manager.getAvailableFilteredTasks().map((t) => t.id)).toEqual(['M9·2']);
      manager.setSearchQuery('shipped');
      expect(manager.getFilteredMilestones()).toEqual([]);

      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: withDone,
        }),
      );
      expect(html).toContain('Open task');
      expect(html).not.toContain('Shipped task');
      expect(html).not.toContain('M10 — All shipped');
      expect(html).toMatch(/Select All \((?:<!-- -->)?1(?:<!-- -->)?\)/);
    });

    it('says there is nothing to stage when every task is Done', () => {
      const allDone: CatalogDrawerMilestone[] = [
        {
          id: 'm1',
          title: 'M1',
          tasks: [
            {
              id: 'M1·1',
              title: 'Shipped',
              status: 'Done',
              milestoneId: 'm1',
              milestoneTitle: 'M1',
            },
          ],
        },
      ];
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: allDone,
        }),
      );
      expect(html).toContain('data-testid="drawer-all-done"');
      expect(html).not.toContain('data-testid="drawer-empty-catalog"');
      expect(html).not.toContain('No tasks match your search');
    });

    it('shows the search-miss message only when the catalog has tasks', () => {
      const manager = new CatalogStagingManager({ milestones: customMilestones });
      manager.setSearchQuery('NonExistentKeyword');
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          milestones: customMilestones,
          manager,
        }),
      );

      expect(html).toContain('data-testid="drawer-empty-msg"');
      expect(html).toContain('No tasks match your search');
      expect(html).not.toContain('data-testid="drawer-empty-catalog"');
    });

    it('does not show sample milestones when none are provided', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
        }),
      );

      expect(html).toContain('data-testid="drawer-empty-catalog"');
      expect(html).not.toContain('M4.1·1');
    });

    it('integrates seamlessly in App component without breaking layout', async () => {
      const daemon = installFakeDaemon({ items: stagedItems(2) });
      const { container } = await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(container.innerHTML).toContain('Staged Task 1'));
      const html = container.innerHTML;
      resetFakeDaemon();

      expect(html).toContain('data-testid="view-queue"');
      expect(html).toContain('data-testid="queue-management-card"');
      expect(html).toContain('Stage Task');
      expect(html).toContain('Clear Queue');
    });

    it('mutation verification: role="dialog" presence on drawer panel', () => {
      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
        }),
      );

      // Verify role="dialog" is strictly present and not mutated
      expect(html).toContain('role="dialog"');
      expect(html).not.toContain('role="mutated-dialog"');
    });
  });

  describe('CatalogStagingManager State & Business Logic', () => {
    it('initializes with provided milestones and staged tasks', () => {
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
        stagedTaskIds: ['M1.1·1'],
      });

      expect(manager.getMilestones()).toHaveLength(2);
      expect(manager.getStagedTaskIds().has('M1.1·1')).toBe(true);
      expect(manager.getSelectedTaskIds().size).toBe(0);
      expect(manager.getSearchQuery()).toBe('');
    });

    it('filters tasks by search query across titles, ids, and milestone titles', () => {
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
      });

      // Filter by task ID
      manager.setSearchQuery('M4.2·1');
      let filtered = manager.getFilteredMilestones();
      expect(filtered).toHaveLength(1);
      expect(filtered[0].tasks).toHaveLength(1);
      expect(filtered[0].tasks[0].id).toBe('M4.2·1');

      // Filter by unique task title
      manager.setSearchQuery('Database manager');
      filtered = manager.getFilteredMilestones();
      expect(filtered).toHaveLength(1);
      expect(filtered[0].tasks).toHaveLength(1);
      expect(filtered[0].tasks[0].id).toBe('M1.1·1');

      // Filter by milestone title
      manager.setSearchQuery('Embedded SQLite');
      filtered = manager.getFilteredMilestones();
      expect(filtered).toHaveLength(1);
      expect(filtered[0].tasks).toHaveLength(2);

      // Filter with no match
      manager.setSearchQuery('NonExistentKeyword');
      filtered = manager.getFilteredMilestones();
      expect(filtered).toHaveLength(0);

      // Clear search query
      manager.setSearchQuery('');
      expect(manager.getFilteredMilestones()).toHaveLength(2);
    });

    it('prevents selecting already staged tasks and toggles selection for available tasks', () => {
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
        stagedTaskIds: ['M1.1·1'],
      });

      // Staged task toggle should return false and not be added
      const stagedToggled = manager.toggleTask('M1.1·1');
      expect(stagedToggled).toBe(false);
      expect(manager.getSelectedTaskIds().has('M1.1·1')).toBe(false);

      // Available task toggle should add to selection
      const availableToggled = manager.toggleTask('M4.2·1');
      expect(availableToggled).toBe(true);
      expect(manager.getSelectedTaskIds().has('M4.2·1')).toBe(true);

      // Toggling again should remove from selection
      const deToggled = manager.toggleTask('M4.2·1');
      expect(deToggled).toBe(true);
      expect(manager.getSelectedTaskIds().has('M4.2·1')).toBe(false);
    });

    it('supports selectAllAvailable and deselectAll', () => {
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
        stagedTaskIds: ['M1.1·1'], // 1 of 4 is staged -> 3 available
      });

      const selectedCount = manager.selectAllAvailable();
      expect(selectedCount).toBe(3);
      expect(manager.getSelectedTaskIds().size).toBe(3);
      expect(manager.getSelectedTaskIds().has('M1.1·1')).toBe(false);
      expect(manager.getSelectedTaskIds().has('M1.1·2')).toBe(true);
      expect(manager.getSelectedTaskIds().has('M4.2·1')).toBe(true);
      expect(manager.getSelectedTaskIds().has('M4.2·2')).toBe(true);

      manager.deselectAll();
      expect(manager.getSelectedTaskIds().size).toBe(0);
    });

    it('stages selected tasks and fires onStageTasks and onClose callbacks', () => {
      const onStageTasks = vi.fn();
      const onClose = vi.fn();
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
        onStageTasks,
        onClose,
      });

      manager.toggleTask('M4.2·1');
      manager.toggleTask('M4.2·2');

      const staged = manager.stageSelected();
      expect(staged).toHaveLength(2);
      expect(staged[0].id).toBe('M4.2·1');
      expect(staged[1].id).toBe('M4.2·2');

      expect(onStageTasks).toHaveBeenCalledTimes(1);
      expect(onStageTasks).toHaveBeenCalledWith(staged);
      expect(onClose).toHaveBeenCalledTimes(1);

      // Selection is cleared and tasks are marked staged
      expect(manager.getSelectedTaskIds().size).toBe(0);
      expect(manager.getStagedTaskIds().has('M4.2·1')).toBe(true);
      expect(manager.getStagedTaskIds().has('M4.2·2')).toBe(true);
    });

    it('invokes onClose when close() is called', () => {
      const onClose = vi.fn();
      const manager = new CatalogStagingManager({ onClose });
      manager.close();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('notifies listeners registered with onChange', () => {
      const manager = new CatalogStagingManager({ milestones: customMilestones });
      const listener = vi.fn();
      const unsubscribe = manager.onChange(listener);

      manager.setSearchQuery('test');
      expect(listener).toHaveBeenCalledTimes(1);

      manager.toggleTask('M1.1·1');
      expect(listener).toHaveBeenCalledTimes(2);

      unsubscribe();
      manager.setSearchQuery('another');
      expect(listener).toHaveBeenCalledTimes(2); // No new invocation after unsubscribe
    });

    it('updateOptions updates manager configuration and notifies subscribers', () => {
      const manager = new CatalogStagingManager({ milestones: [] });
      const listener = vi.fn();
      manager.onChange(listener);

      manager.updateOptions({
        milestones: customMilestones,
        stagedTaskIds: ['M1.1·2'],
      });

      expect(manager.getMilestones()).toHaveLength(2);
      expect(manager.getStagedTaskIds().has('M1.1·2')).toBe(true);
      expect(listener).toHaveBeenCalled();
    });
  });

  describe('CatalogStagingDrawer Component & Manager Integration', () => {
    it('renders filtered view directly reflecting backing manager state', () => {
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
      });
      manager.setSearchQuery('Database manager');

      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          manager,
        }),
      );

      expect(html).toContain('Database manager SQLite initialization');
      expect(html).toContain('M1.1·1');
      // Schema migration should be filtered out
      expect(html).not.toContain('Schema migration runner initial tables');
      expect(html).toContain('value="Database manager"');
    });

    it('renders selected tasks with checked state and selection tally reflecting backing manager', () => {
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
      });
      manager.toggleTask('M4.2·1');

      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          manager,
        }),
      );

      expect(html).toContain('drawer-task-item--selected');
      expect(html).toContain('data-testid="selection-tally"');
      expect(html).toContain('selected</span>');
      expect(html).toContain('data-testid="stage-selected-btn"');
      expect(html).toContain('checked=""');
    });

    it('renders staged badge and disabled checkbox reflecting backing manager staged tasks', () => {
      const manager = new CatalogStagingManager({
        milestones: customMilestones,
        stagedTaskIds: ['M4.2·1'],
      });

      const html = renderToString(
        React.createElement(CatalogStagingDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          manager,
        }),
      );

      expect(html).toContain('data-testid="staged-badge-M4.2·1"');
      expect(html).toContain('Staged');
      expect(html).toContain('disabled=""');
    });
  });
});
