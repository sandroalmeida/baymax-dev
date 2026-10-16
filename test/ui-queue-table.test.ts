import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  QueueTable,
  QueueTableManager,
  QueuedTaskItem,
  PipelineOption,
} from '../ui/src/components/QueueTable.js';
import { App } from '../ui/src/App.js';

describe('Queue Table Component & Manager (M4.2·2)', () => {
  const sampleItems: QueuedTaskItem[] = [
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
      status: 'Ready',
      type: 'feature',
      href: 'm4/m4.2-visual-execution-queue-staging-manager/feature-drag-and-drop-execution-queue-table.html',
      milestoneId: 'm4.2',
      milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
      assignedPipeline: 'high-throughput',
    },
    {
      id: 'M4.2·3',
      title: 'Queue control bar execution actions',
      status: 'Open',
      type: 'feature',
      href: 'm4/m4.2-visual-execution-queue-staging-manager/feature-queue-control-bar-execution-actions.html',
      milestoneId: 'm4.2',
      milestoneTitle: 'M4.2 — Visual execution queue & staging manager',
      assignedPipeline: 'economy-local',
    },
  ];

  const customPipelines: PipelineOption[] = [
    { id: 'triple-check', name: 'Triple-Check Pipeline' },
    { id: 'high-throughput', name: 'High Throughput Pipeline' },
    { id: 'custom-adversarial', name: 'Custom Adversarial Review' },
  ];

  describe('Component SSR & DOM Rendering', () => {
    it('renders empty state when queue items array is empty', () => {
      const onOpenCatalogDrawer = vi.fn();
      const html = renderToString(
        React.createElement(QueueTable, {
          items: [],
          onOpenCatalogDrawer,
        }),
      );

      expect(html).toContain('data-testid="queue-empty-state"');
      expect(html).toContain('Execution Queue is Empty');
      expect(html).toContain('data-testid="empty-stage-tasks-btn"');
      expect(html).toContain('Stage Tasks from Catalog');
    });

    it('renders loading state when loading prop is true', () => {
      const html = renderToString(
        React.createElement(QueueTable, {
          items: sampleItems,
          loading: true,
        }),
      );

      expect(html).toContain('data-testid="queue-table-loading"');
      expect(html).toContain('Loading execution queue...');
      expect(html).not.toContain('data-testid="queue-table"');
    });

    it('renders structured table with headers, task rows, and 1-indexed order numbers', () => {
      const html = renderToString(
        React.createElement(QueueTable, {
          items: sampleItems,
        }),
      );

      expect(html).toContain('data-testid="queue-table-container"');
      expect(html).toContain('>#</th>');
      expect(html).toContain('<th>Task</th>');
      expect(html).toContain('<th>Milestone / Scope</th>');
      expect(html).toContain('>Status on Disk</th>');
      expect(html).toContain('>Assigned Pipeline</th>');
      expect(html).toContain('>Actions</th>');

      // Verify each row rendered with ID and title
      for (const item of sampleItems) {
        expect(html).toContain(`data-testid="queue-row-${item.id}"`);
        expect(html).toContain(item.id);
        expect(html).toContain(item.title);
      }

      // Order numbers
      expect(html).toContain('data-testid="queue-order-M4.2·1"');
      expect(html).toContain('data-testid="queue-order-M4.2·2"');
      expect(html).toContain('data-testid="queue-order-M4.2·3"');
    });

    it('renders task status badges and milestone pills correctly', () => {
      const html = renderToString(
        React.createElement(QueueTable, {
          items: sampleItems,
        }),
      );

      // Status badges
      expect(html).toContain('badge--good'); // Done, Ready
      expect(html).toContain('badge--dark'); // Open

      // Type badges
      expect(html).toContain('badge--type');
      expect(html).toContain('feature');

      // Milestone pills
      expect(html).toContain('queue-milestone-badge');
      expect(html).toContain('M4.2 — Visual execution queue &amp; staging manager');
      expect(html).toContain('/docs/tasks/');
    });

    it('renders pipeline dropdown selector with configured options and selection', () => {
      const html = renderToString(
        React.createElement(QueueTable, {
          items: sampleItems,
          pipelines: customPipelines,
        }),
      );

      expect(html).toContain('data-testid="pipeline-select-M4.2·1"');
      expect(html).toContain('data-testid="pipeline-select-M4.2·2"');
      expect(html).toContain('Custom Adversarial Review');
      expect(html).toContain('value="triple-check"');
      expect(html).toContain('value="high-throughput"');
    });

    it('disables Move Up on the first row and Move Down on the last row', () => {
      const html = renderToString(
        React.createElement(QueueTable, {
          items: sampleItems,
        }),
      );

      // Row 1 (M4.2·1): Move Up disabled, Move Down enabled
      expect(html).toContain('data-testid="move-up-btn-M4.2·1" disabled=""');
      expect(html).not.toContain('data-testid="move-down-btn-M4.2·1" disabled=""');

      // Row 3 (M4.2·3): Move Up enabled, Move Down disabled
      expect(html).not.toContain('data-testid="move-up-btn-M4.2·3" disabled=""');
      expect(html).toContain('data-testid="move-down-btn-M4.2·3" disabled=""');
    });

    it('disables drag and reordering actions on locked task rows', () => {
      const lockedItems: QueuedTaskItem[] = [
        { ...sampleItems[0], locked: true },
        { ...sampleItems[1] },
      ];

      const html = renderToString(
        React.createElement(QueueTable, {
          items: lockedItems,
        }),
      );

      expect(html).toContain('queue-row--locked');
      // Draggable is false on locked row
      expect(html).toContain('data-testid="queue-row-M4.2·1"');
      expect(html).toMatch(
        /<button[^>]*data-testid="remove-task-btn-M4\.2·1"[^>]*disabled=""[^>]*>/,
      );
    });

    it('mutation verification: queue table root element presence', () => {
      const html = renderToString(
        React.createElement(QueueTable, {
          items: sampleItems,
        }),
      );

      expect(html).toContain('data-testid="queue-table"');
      expect(html).not.toContain('data-testid="mutated-queue-table"');
    });

    it('integrates seamlessly in App component with QueueTable rendered on queue tab', () => {
      const html = renderToString(
        React.createElement(App, {
          initialTab: 'queue',
        }),
      );

      expect(html).toContain('data-testid="view-queue"');
      expect(html).toContain('data-testid="queue-management-card"');
      // Empty state initially
      expect(html).toContain('data-testid="queue-empty-state"');
      expect(html).toContain('Execution Queue is Empty');
    });
  });

  describe('QueueTableManager State & Business Logic', () => {
    it('initializes with 1-indexed order and never invents a pipeline assignment', () => {
      const manager = new QueueTableManager({
        items: [
          {
            id: 'task-1',
            title: 'Task 1',
            status: 'Ready',
            milestoneId: 'm1',
            milestoneTitle: 'Milestone 1',
          },
          {
            id: 'task-2',
            title: 'Task 2',
            status: 'Open',
            milestoneId: 'm1',
            milestoneTitle: 'Milestone 1',
          },
        ],
      });

      const items = manager.getItems();
      expect(items).toHaveLength(2);
      expect(items[0].order).toBe(1);
      expect(items[0].assignedPipeline).toBeUndefined();
      expect(items[1].order).toBe(2);
      expect(items[1].assignedPipeline).toBeUndefined();
      expect(manager.getPipelines()).toEqual([]);
    });

    it('moveUp swaps task with preceding task and invokes onReorder callback', () => {
      const onReorder = vi.fn();
      const manager = new QueueTableManager({
        items: sampleItems,
        onReorder,
      });

      // Move row 1 (index 1, M4.2·2) up to row 0
      const moved = manager.moveUp(1);
      expect(moved).toBe(true);

      const items = manager.getItems();
      expect(items[0].id).toBe('M4.2·2');
      expect(items[0].order).toBe(1);
      expect(items[1].id).toBe('M4.2·1');
      expect(items[1].order).toBe(2);

      expect(onReorder).toHaveBeenCalledTimes(1);
      expect(onReorder).toHaveBeenCalledWith(items);

      // Boundary: moveUp on index 0 should return false and not reorder
      const boundaryMoved = manager.moveUp(0);
      expect(boundaryMoved).toBe(false);
      expect(onReorder).toHaveBeenCalledTimes(1);
    });

    it('moveDown swaps task with succeeding task and invokes onReorder callback', () => {
      const onReorder = vi.fn();
      const manager = new QueueTableManager({
        items: sampleItems,
        onReorder,
      });

      // Move row 0 (M4.2·1) down to row 1
      const moved = manager.moveDown(0);
      expect(moved).toBe(true);

      const items = manager.getItems();
      expect(items[0].id).toBe('M4.2·2');
      expect(items[0].order).toBe(1);
      expect(items[1].id).toBe('M4.2·1');
      expect(items[1].order).toBe(2);

      expect(onReorder).toHaveBeenCalledTimes(1);

      // Boundary: moveDown on last index should return false
      const boundaryMoved = manager.moveDown(2);
      expect(boundaryMoved).toBe(false);
      expect(onReorder).toHaveBeenCalledTimes(1);
    });

    it('reorder moves item across arbitrary positions and recalibrates order', () => {
      const onReorder = vi.fn();
      const manager = new QueueTableManager({
        items: sampleItems,
        onReorder,
      });

      // Move last item (index 2, M4.2·3) to top (index 0)
      const reordered = manager.reorder(2, 0);
      expect(reordered).toBe(true);

      const items = manager.getItems();
      expect(items[0].id).toBe('M4.2·3');
      expect(items[0].order).toBe(1);
      expect(items[1].id).toBe('M4.2·1');
      expect(items[1].order).toBe(2);
      expect(items[2].id).toBe('M4.2·2');
      expect(items[2].order).toBe(3);

      expect(onReorder).toHaveBeenCalledTimes(1);

      // Moving to same index returns false
      expect(manager.reorder(1, 1)).toBe(false);
      // Out of bounds returns false
      expect(manager.reorder(-1, 0)).toBe(false);
      expect(manager.reorder(0, 10)).toBe(false);
    });

    it('prevents reordering locked tasks', () => {
      const lockedItems: QueuedTaskItem[] = [
        { ...sampleItems[0], locked: true },
        { ...sampleItems[1] },
      ];
      const manager = new QueueTableManager({ items: lockedItems });

      expect(manager.moveUp(1)).toBe(false);
      expect(manager.moveDown(0)).toBe(false);
      expect(manager.reorder(0, 1)).toBe(false);
      expect(manager.reorder(1, 0)).toBe(false);
    });

    it('setPipeline updates assigned pipeline and fires onPipelineChange', () => {
      const onPipelineChange = vi.fn();
      const manager = new QueueTableManager({
        items: sampleItems,
        onPipelineChange,
      });

      const updated = manager.setPipeline('M4.2·1', 'custom-adversarial');
      expect(updated).toBe(true);

      const item = manager.getItems().find((i) => i.id === 'M4.2·1');
      expect(item?.assignedPipeline).toBe('custom-adversarial');

      expect(onPipelineChange).toHaveBeenCalledTimes(1);
      expect(onPipelineChange).toHaveBeenCalledWith('M4.2·1', 'custom-adversarial');

      // Non-existent task returns false
      expect(manager.setPipeline('unknown-task', 'custom')).toBe(false);
    });

    it('removeTask removes task, reindexes order, and fires onRemoveTask', () => {
      const onRemoveTask = vi.fn();
      const onReorder = vi.fn();
      const manager = new QueueTableManager({
        items: sampleItems,
        onRemoveTask,
        onReorder,
      });

      const removed = manager.removeTask('M4.2·2');
      expect(removed).toBe(true);

      const items = manager.getItems();
      expect(items).toHaveLength(2);
      expect(items[0].id).toBe('M4.2·1');
      expect(items[0].order).toBe(1);
      expect(items[1].id).toBe('M4.2·3');
      expect(items[1].order).toBe(2);

      expect(onRemoveTask).toHaveBeenCalledWith('M4.2·2');
      expect(onReorder).toHaveBeenCalledWith(items);

      // Removing non-existent task returns false
      expect(manager.removeTask('non-existent')).toBe(false);
    });

    it('notifies listeners on mutations and supports unsubscribe', () => {
      const manager = new QueueTableManager({ items: sampleItems });
      const listener = vi.fn();
      const unsubscribe = manager.onChange(listener);

      manager.moveDown(0);
      expect(listener).toHaveBeenCalledTimes(1);

      manager.setPipeline('M4.2·1', 'high-throughput');
      expect(listener).toHaveBeenCalledTimes(2);

      unsubscribe();
      manager.moveUp(1);
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it('updateOptions synchronizes state with new items and pipelines', () => {
      const manager = new QueueTableManager({ items: [] });
      const listener = vi.fn();
      manager.onChange(listener);

      manager.updateOptions({
        items: sampleItems,
        pipelines: customPipelines,
      });

      expect(manager.getItems()).toHaveLength(3);
      expect(manager.getPipelines()).toHaveLength(3);
      expect(listener).toHaveBeenCalled();
    });
  });

  describe('QueueTable Component & Manager Integration', () => {
    it('renders table rows reflecting backing manager state', () => {
      const manager = new QueueTableManager({ items: sampleItems });

      const html = renderToString(
        React.createElement(QueueTable, {
          manager,
        }),
      );

      expect(html).toContain('data-testid="queue-row-M4.2·1"');
      expect(html).toContain('data-testid="queue-row-M4.2·2"');
      expect(html).toContain('data-testid="queue-row-M4.2·3"');
    });

    it('renders updated order after manager mutation', () => {
      const manager = new QueueTableManager({ items: sampleItems });
      manager.moveDown(0); // M4.2·2 is now first, M4.2·1 is second

      const html = renderToString(
        React.createElement(QueueTable, {
          manager,
        }),
      );

      // Verify row order in rendered HTML: M4.2·2 appears before M4.2·1
      const pos2 = html.indexOf('data-testid="queue-row-M4.2·2"');
      const pos1 = html.indexOf('data-testid="queue-row-M4.2·1"');
      expect(pos2).toBeLessThan(pos1);
    });
  });

  describe('Document links that name their project (M10.2·1)', () => {
    it("links each task title to its project's document", () => {
      const html = renderToString(
        React.createElement(QueueTable, {
          items: [
            {
              id: 'M1.1·1',
              title: 'Spec',
              status: 'Ready',
              href: 'm1/task-spec.html',
              milestoneId: 'm1.1',
              milestoneTitle: 'M1.1',
            },
          ],
          projectId: 'p-7',
        }),
      );
      expect(html).toContain('href="/projects/p-7/docs/tasks/m1/task-spec.html"');
    });
  });
});
