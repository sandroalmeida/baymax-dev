import React, { useState, useEffect, useMemo } from 'react';
import { displayTaskId } from '../taskId.js';
import type { CatalogDrawerTask } from './CatalogStagingDrawer.js';
import { resolveTaskDocUrl } from './TaskIframeViewer.js';

export interface QueuedTaskItem extends CatalogDrawerTask {
  queueId?: string;
  assignedPipeline?: string;
  /** The pipeline copy the task runs on once started (`GET /api/queue`). */
  pipelineSnapshot?: { maxReviewRounds?: number };
  order?: number;
  locked?: boolean;
}

export interface PipelineOption {
  id: string;
  name: string;
  description?: string;
}

export interface QueueTableManagerOptions {
  items?: QueuedTaskItem[];
  pipelines?: PipelineOption[];
  onReorder?: (items: QueuedTaskItem[]) => void;
  onPipelineChange?: (taskId: string, pipelineId: string) => void;
  onRemoveTask?: (taskId: string) => void;
}

export class QueueTableManager {
  private items: QueuedTaskItem[];
  private pipelines: PipelineOption[];
  private onReorder?: (items: QueuedTaskItem[]) => void;
  private onPipelineChange?: (taskId: string, pipelineId: string) => void;
  private onRemoveTask?: (taskId: string) => void;
  private listeners = new Set<() => void>();

  constructor(options: QueueTableManagerOptions = {}) {
    this.items = [...(options.items || [])].map((item, index) => ({
      ...item,
      order: index + 1,
      assignedPipeline: item.assignedPipeline,
    }));
    this.pipelines = options.pipelines ?? [];
    this.onReorder = options.onReorder;
    this.onPipelineChange = options.onPipelineChange;
    this.onRemoveTask = options.onRemoveTask;
  }

  getItems(): QueuedTaskItem[] {
    return [...this.items];
  }

  getItemCount(): number {
    return this.items.length;
  }

  getPipelines(): PipelineOption[] {
    return [...this.pipelines];
  }

  updateOptions(options: Partial<QueueTableManagerOptions>): void {
    let changed = false;
    if (options.items !== undefined) {
      this.items = [...options.items].map((item, index) => ({
        ...item,
        order: index + 1,
        assignedPipeline:
          item.assignedPipeline || this.items.find((i) => i.id === item.id)?.assignedPipeline,
      }));
      changed = true;
    }
    if (options.pipelines !== undefined) {
      this.pipelines = options.pipelines;
      changed = true;
    }
    if (options.onReorder !== undefined) this.onReorder = options.onReorder;
    if (options.onPipelineChange !== undefined) this.onPipelineChange = options.onPipelineChange;
    if (options.onRemoveTask !== undefined) this.onRemoveTask = options.onRemoveTask;
    if (changed) this.notify();
  }

  moveUp(index: number): boolean {
    if (index <= 0 || index >= this.items.length) return false;
    if (this.items[index]?.locked || this.items[index - 1]?.locked) return false;
    const next = [...this.items];
    const current = next[index];
    const prev = next[index - 1];
    if (!current || !prev) return false;
    next[index] = prev;
    next[index - 1] = current;
    this.reindexAndSet(next);
    return true;
  }

  moveDown(index: number): boolean {
    if (index < 0 || index >= this.items.length - 1) return false;
    if (this.items[index]?.locked || this.items[index + 1]?.locked) return false;
    const next = [...this.items];
    const current = next[index];
    const succ = next[index + 1];
    if (!current || !succ) return false;
    next[index] = succ;
    next[index + 1] = current;
    this.reindexAndSet(next);
    return true;
  }

  reorder(fromIndex: number, toIndex: number): boolean {
    if (fromIndex === toIndex) return false;
    if (fromIndex < 0 || fromIndex >= this.items.length) return false;
    if (toIndex < 0 || toIndex >= this.items.length) return false;
    if (this.items[fromIndex]?.locked || this.items[toIndex]?.locked) return false;

    const next = [...this.items];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return false;
    next.splice(toIndex, 0, moved);
    this.reindexAndSet(next);
    return true;
  }

  setPipeline(taskId: string, pipelineId: string): boolean {
    const item = this.items.find((i) => i.id === taskId);
    if (!item) return false;
    item.assignedPipeline = pipelineId;
    this.onPipelineChange?.(taskId, pipelineId);
    this.notify();
    return true;
  }

  removeTask(taskId: string): boolean {
    const initialLen = this.items.length;
    const next = this.items.filter((i) => i.id !== taskId);
    if (next.length === initialLen) return false;
    this.reindexAndSet(next);
    this.onRemoveTask?.(taskId);
    return true;
  }

  private reindexAndSet(items: QueuedTaskItem[]): void {
    this.items = items.map((item, index) => ({
      ...item,
      order: index + 1,
    }));
    this.onReorder?.(this.items);
    this.notify();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }
}

export interface QueueTableProps {
  items?: QueuedTaskItem[];
  pipelines?: PipelineOption[];
  onReorder?: (items: QueuedTaskItem[]) => void;
  onPipelineChange?: (taskId: string, pipelineId: string) => void;
  onRemoveTask?: (taskId: string) => void;
  onOpenCatalogDrawer?: () => void;
  /** Opens the task's run details; the row offers no such button without it. */
  onOpenRunDetails?: (task: QueuedTaskItem) => void;
  /** The project the queue belongs to; each task's document link names it. */
  projectId?: string;
  loading?: boolean;
  className?: string;
  manager?: QueueTableManager;
}

export function QueueTable({
  items = [],
  pipelines = [],
  onReorder,
  onPipelineChange,
  onRemoveTask,
  onOpenCatalogDrawer,
  onOpenRunDetails,
  projectId,
  loading = false,
  className = '',
  manager: externalManager,
}: QueueTableProps): React.JSX.Element {
  const internalManager = useMemo(() => {
    return new QueueTableManager({
      items,
      pipelines,
      onReorder,
      onPipelineChange,
      onRemoveTask,
    });
  }, []);

  const activeManager = externalManager || internalManager;

  useEffect(() => {
    if (!externalManager) {
      internalManager.updateOptions({
        items,
        pipelines,
        onReorder,
        onPipelineChange,
        onRemoveTask,
      });
    }
  }, [
    externalManager,
    internalManager,
    items,
    pipelines,
    onReorder,
    onPipelineChange,
    onRemoveTask,
  ]);

  const [, setTick] = useState(0);
  useEffect(() => {
    return activeManager.onChange(() => {
      setTick((t) => t + 1);
    });
  }, [activeManager]);

  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const queueItems = activeManager.getItems();
  const pipelineOptions = activeManager.getPipelines();

  const getStatusBadgeClass = (status: string): string => {
    switch (status.toLowerCase()) {
      case 'done':
      case 'ready':
        return 'badge--good';
      case 'in progress':
      case 'in review':
      case 'qa':
        return 'badge--warn';
      default:
        return 'badge--dark';
    }
  };

  const handleDragStart = (e: React.DragEvent<HTMLTableRowElement>, index: number) => {
    if (queueItems[index]?.locked) {
      e.preventDefault();
      return;
    }
    setDraggedIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  };

  const handleDragOver = (e: React.DragEvent<HTMLTableRowElement>, index: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverIndex !== index) {
      setDragOverIndex(index);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLTableRowElement>, targetIndex: number) => {
    e.preventDefault();
    if (draggedIndex !== null && draggedIndex !== targetIndex) {
      activeManager.reorder(draggedIndex, targetIndex);
    }
    setDraggedIndex(null);
    setDragOverIndex(null);
  };

  const handleDragEnd = () => {
    setDraggedIndex(null);
    setDragOverIndex(null);
  };

  if (loading) {
    return (
      <div className={`queue-table-container ${className}`} data-testid="queue-table-loading">
        <div className="queue-state-msg">
          <p>Loading execution queue...</p>
        </div>
      </div>
    );
  }

  if (queueItems.length === 0) {
    return (
      <div
        className={`queue-table-container queue-table-empty ${className}`}
        data-testid="queue-empty-state"
      >
        <div className="queue-empty-card">
          <div className="queue-empty-icon">📋</div>
          <h3 className="queue-empty-title">Execution Queue is Empty</h3>
          <p className="queue-empty-desc">
            No tasks are staged for autonomous execution. Explore discovered milestone catalogs and
            stage tasks to build your execution plan.
          </p>
          {onOpenCatalogDrawer && (
            <button
              type="button"
              className="baymax-btn baymax-btn--primary"
              data-testid="empty-stage-tasks-btn"
              onClick={onOpenCatalogDrawer}
            >
              Stage Tasks from Catalog
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`queue-table-container ${className}`} data-testid="queue-table-container">
      <div className="queue-table-wrapper">
        <table className="queue-table" data-testid="queue-table">
          <thead>
            <tr>
              <th style={{ width: '60px' }}>#</th>
              <th>Task</th>
              <th>Milestone / Scope</th>
              <th style={{ width: '120px' }}>Status on Disk</th>
              <th style={{ width: '220px' }}>Assigned Pipeline</th>
              <th style={{ width: '130px', textAlign: 'right' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {queueItems.map((task, index) => {
              const taskLabel = displayTaskId(task.id);
              const isFirst = index === 0;
              const isLast = index === queueItems.length - 1;
              const isDragging = draggedIndex === index;
              const isDragOver = dragOverIndex === index;

              return (
                <tr
                  key={task.id}
                  className={`queue-row ${isDragging ? 'queue-row--dragging' : ''} ${
                    isDragOver ? 'queue-row--drag-over' : ''
                  } ${task.locked ? 'queue-row--locked' : ''}`}
                  data-testid={`queue-row-${task.id}`}
                  data-order={task.order ?? index + 1}
                  draggable={!task.locked}
                  onDragStart={(e) => handleDragStart(e, index)}
                  onDragOver={(e) => handleDragOver(e, index)}
                  onDrop={(e) => handleDrop(e, index)}
                  onDragEnd={handleDragEnd}
                >
                  <td className="queue-cell-order">
                    <div className="queue-order-wrapper">
                      <span
                        className="queue-drag-handle"
                        data-testid={`drag-handle-${task.id}`}
                        title={task.locked ? 'Task is locked' : 'Drag to reorder'}
                        aria-grabbed={isDragging}
                      >
                        ⋮⋮
                      </span>
                      <span className="queue-order-num" data-testid={`queue-order-${task.id}`}>
                        {task.order ?? index + 1}
                      </span>
                    </div>
                  </td>

                  <td className="queue-cell-task">
                    <div className="queue-task-title-group">
                      <span className="queue-task-id">{taskLabel}</span>
                      {task.href ? (
                        <a
                          href={resolveTaskDocUrl(task.href, '', projectId)}
                          className="queue-task-title-link"
                          target="_blank"
                          rel="noreferrer"
                        >
                          {task.title}
                        </a>
                      ) : (
                        <span className="queue-task-title">{task.title}</span>
                      )}
                      {task.type && (
                        <span className="badge badge--type queue-task-type-badge">{task.type}</span>
                      )}
                    </div>
                  </td>

                  <td className="queue-cell-milestone">
                    <span className="badge badge--slate queue-milestone-badge">
                      {task.milestoneTitle || task.milestoneId || 'General'}
                    </span>
                  </td>

                  <td className="queue-cell-status">
                    <span className={`badge ${getStatusBadgeClass(task.status)}`}>
                      {task.status}
                    </span>
                  </td>

                  <td className="queue-cell-pipeline">
                    <select
                      className="queue-pipeline-select"
                      data-testid={`pipeline-select-${task.id}`}
                      value={task.assignedPipeline ?? ''}
                      onChange={(e) => activeManager.setPipeline(task.id, e.target.value)}
                      disabled={task.locked}
                      aria-label={`Assigned pipeline for ${taskLabel}`}
                    >
                      {/* An assignment with no saved preset stays visible instead of silently changing. */}
                      {!pipelineOptions.some((opt) => opt.id === task.assignedPipeline) && (
                        <option value={task.assignedPipeline ?? ''} disabled>
                          {task.assignedPipeline ?? 'No pipeline'}
                        </option>
                      )}
                      {pipelineOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.name}
                        </option>
                      ))}
                    </select>
                  </td>

                  <td className="queue-cell-actions">
                    <div className="queue-actions-group">
                      {onOpenRunDetails && (
                        <button
                          type="button"
                          className="baymax-btn baymax-btn--sm queue-btn-runs"
                          data-testid={`open-runs-btn-${task.id}`}
                          onClick={() => onOpenRunDetails(task)}
                          title="Show this task's runs"
                          aria-label={`Show runs of ${taskLabel}`}
                        >
                          Runs
                        </button>
                      )}
                      <button
                        type="button"
                        className="baymax-btn baymax-btn--sm baymax-btn--icon queue-btn-move"
                        data-testid={`move-up-btn-${task.id}`}
                        disabled={isFirst || task.locked}
                        onClick={() => activeManager.moveUp(index)}
                        title="Move Up"
                        aria-label={`Move ${taskLabel} up`}
                      >
                        ▲
                      </button>
                      <button
                        type="button"
                        className="baymax-btn baymax-btn--sm baymax-btn--icon queue-btn-move"
                        data-testid={`move-down-btn-${task.id}`}
                        disabled={isLast || task.locked}
                        onClick={() => activeManager.moveDown(index)}
                        title="Move Down"
                        aria-label={`Move ${taskLabel} down`}
                      >
                        ▼
                      </button>
                      <button
                        type="button"
                        className="baymax-btn baymax-btn--sm baymax-btn--icon baymax-btn--danger queue-btn-remove"
                        data-testid={`remove-task-btn-${task.id}`}
                        disabled={task.locked}
                        onClick={() => activeManager.removeTask(task.id)}
                        title="Remove from queue"
                        aria-label={`Remove ${taskLabel} from queue`}
                      >
                        ✕
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default QueueTable;
