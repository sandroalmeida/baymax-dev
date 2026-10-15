import React, { useState, useEffect, useMemo } from 'react';
import { displayTaskId } from '../taskId.js';

export interface CatalogDrawerTask {
  id: string;
  title: string;
  status: string;
  type?: string;
  href?: string;
  milestoneId: string;
  milestoneTitle: string;
  groupId?: string;
  groupTitle?: string;
}

/** A discovery problem reported with the catalog (mirrors CatalogDiscoveryIssue on the daemon). */
export interface CatalogDrawerIssue {
  kind: string;
  files: string[];
  id?: string;
  message: string;
}

export interface CatalogDrawerMilestone {
  id: string;
  title: string;
  deps?: string;
  tasks: CatalogDrawerTask[];
}

export interface CatalogStagingDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  projectId?: string;
  milestones?: CatalogDrawerMilestone[];
  stagedTaskIds?: string[] | Set<string>;
  onStageTasks?: (tasks: CatalogDrawerTask[]) => void;
  title?: string;
  loading?: boolean;
  /** Why the catalog could not be loaded; shown instead of an empty list. */
  error?: string | null;
  /** Reports discovery skipped or found sharing an ID; shown as a notice above the list. */
  issues?: CatalogDrawerIssue[];
  className?: string;
  manager?: CatalogStagingManager;
}

function getStatusBadgeClass(status: string): string {
  switch (status.toLowerCase()) {
    case 'done':
    case 'ready':
      return 'badge--good';
    case 'in progress':
      return 'badge--warn';
    case 'in review':
    case 'qa':
      return 'badge--slate';
    case 'open':
    case 'proposed':
    default:
      return 'badge--dark';
  }
}

export interface CatalogStagingManagerOptions {
  milestones?: CatalogDrawerMilestone[];
  stagedTaskIds?: string[] | Set<string>;
  onStageTasks?: (tasks: CatalogDrawerTask[]) => void;
  onClose?: () => void;
}

function isDoneStatus(status: string): boolean {
  return status.trim().toLowerCase() === 'done';
}

export class CatalogStagingManager {
  private milestones: CatalogDrawerMilestone[];
  private stagedSet: Set<string>;
  private searchQuery = '';
  private selectedIds = new Set<string>();
  private onStageTasks?: (tasks: CatalogDrawerTask[]) => void;
  private onClose?: () => void;
  private listeners = new Set<() => void>();

  constructor(options: CatalogStagingManagerOptions = {}) {
    this.milestones = options.milestones ?? [];
    this.stagedSet =
      options.stagedTaskIds instanceof Set
        ? new Set(options.stagedTaskIds)
        : new Set(options.stagedTaskIds || []);
    this.onStageTasks = options.onStageTasks;
    this.onClose = options.onClose;
  }

  updateOptions(options: Partial<CatalogStagingManagerOptions>): void {
    let changed = false;
    if (options.milestones !== undefined && options.milestones !== this.milestones) {
      this.milestones = options.milestones;
      changed = true;
    }
    if (options.stagedTaskIds !== undefined) {
      this.stagedSet =
        options.stagedTaskIds instanceof Set
          ? new Set(options.stagedTaskIds)
          : new Set(options.stagedTaskIds || []);
      changed = true;
    }
    if (options.onStageTasks !== undefined) {
      this.onStageTasks = options.onStageTasks;
    }
    if (options.onClose !== undefined) {
      this.onClose = options.onClose;
    }
    if (changed) {
      this.notify();
    }
  }

  getSearchQuery(): string {
    return this.searchQuery;
  }

  setSearchQuery(query: string): void {
    this.searchQuery = query;
    this.notify();
  }

  getSelectedTaskIds(): Set<string> {
    return new Set(this.selectedIds);
  }

  getStagedTaskIds(): Set<string> {
    return new Set(this.stagedSet);
  }

  getMilestones(): CatalogDrawerMilestone[] {
    return this.milestones;
  }

  /** Milestones without Done tasks: a Done report is never refined, implemented or drained again. */
  getStageableMilestones(): CatalogDrawerMilestone[] {
    return this.milestones
      .map((m) => ({ ...m, tasks: m.tasks.filter((t) => !isDoneStatus(t.status)) }))
      .filter((m) => m.tasks.length > 0);
  }

  getFilteredMilestones(): CatalogDrawerMilestone[] {
    const q = displayTaskId(this.searchQuery).trim().toLowerCase();
    const stageable = this.getStageableMilestones();
    if (!q) return stageable;
    return stageable
      .map((m) => {
        const matching = m.tasks.filter(
          (t) =>
            displayTaskId(t.id).toLowerCase().includes(q) ||
            t.title.toLowerCase().includes(q) ||
            m.title.toLowerCase().includes(q) ||
            (t.type && t.type.toLowerCase().includes(q)) ||
            (t.status && t.status.toLowerCase().includes(q)),
        );
        return { ...m, tasks: matching };
      })
      .filter((m) => m.tasks.length > 0);
  }

  getAvailableFilteredTasks(): CatalogDrawerTask[] {
    const res: CatalogDrawerTask[] = [];
    for (const m of this.getFilteredMilestones()) {
      for (const t of m.tasks) {
        if (!this.stagedSet.has(t.id)) {
          res.push(t);
        }
      }
    }
    return res;
  }

  toggleTask(taskId: string): boolean {
    if (this.stagedSet.has(taskId)) return false;
    if (this.selectedIds.has(taskId)) {
      this.selectedIds.delete(taskId);
    } else {
      this.selectedIds.add(taskId);
    }
    this.notify();
    return true;
  }

  selectAllAvailable(): number {
    const available = this.getAvailableFilteredTasks();
    for (const t of available) {
      this.selectedIds.add(t.id);
    }
    this.notify();
    return this.selectedIds.size;
  }

  deselectAll(): void {
    this.selectedIds.clear();
    this.notify();
  }

  stageSelected(): CatalogDrawerTask[] {
    if (this.selectedIds.size === 0) return [];
    const tasksToStage: CatalogDrawerTask[] = [];
    for (const m of this.milestones) {
      for (const t of m.tasks) {
        if (this.selectedIds.has(t.id)) {
          tasksToStage.push(t);
          this.stagedSet.add(t.id);
        }
      }
    }
    this.selectedIds.clear();
    this.onStageTasks?.(tasksToStage);
    this.onClose?.();
    this.notify();
    return tasksToStage;
  }

  close(): void {
    this.onClose?.();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }
}

export function CatalogStagingDrawer({
  isOpen,
  onClose,
  projectId = '',
  milestones = [],
  stagedTaskIds,
  onStageTasks,
  title = 'Stage Tasks into Execution Queue',
  loading = false,
  error = null,
  issues = [],
  className = '',
  manager: externalManager,
}: CatalogStagingDrawerProps): React.JSX.Element | null {
  // Use provided external manager or instantiate internal manager
  const internalManager = useMemo(() => {
    return new CatalogStagingManager({
      milestones,
      stagedTaskIds,
      onStageTasks,
      onClose,
    });
  }, []);

  const activeManager = externalManager || internalManager;

  // Keep internal manager options in sync with incoming props
  useEffect(() => {
    if (!externalManager) {
      internalManager.updateOptions({
        milestones,
        stagedTaskIds,
        onStageTasks,
        onClose,
      });
    }
  }, [externalManager, internalManager, milestones, stagedTaskIds, onStageTasks, onClose]);

  // Subscribe to manager state mutations
  const [, setTick] = useState(0);
  useEffect(() => {
    return activeManager.onChange(() => {
      setTick((t) => t + 1);
    });
  }, [activeManager]);

  // Handle ESC key to close drawer
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        activeManager.close();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, activeManager]);

  // Reset local state when opened
  useEffect(() => {
    if (isOpen) {
      activeManager.deselectAll();
      activeManager.setSearchQuery('');
    }
  }, [isOpen, activeManager]);

  if (!isOpen) {
    return null;
  }

  const searchQuery = activeManager.getSearchQuery();
  const selectedTaskIds = activeManager.getSelectedTaskIds();
  const stagedSet = activeManager.getStagedTaskIds();
  const filteredMilestones = activeManager.getFilteredMilestones();
  const catalogIsEmpty = activeManager.getMilestones().every((m) => m.tasks.length === 0);
  const nothingToStage = activeManager.getStageableMilestones().length === 0;
  const availableFilteredTasks = activeManager.getAvailableFilteredTasks();
  const selectedCount = selectedTaskIds.size;
  const totalAvailableCount = availableFilteredTasks.length;

  const handleToggleTask = (taskId: string) => {
    activeManager.toggleTask(taskId);
  };

  const handleSelectAll = () => {
    activeManager.selectAllAvailable();
  };

  const handleDeselectAll = () => {
    activeManager.deselectAll();
  };

  const handleStageSelected = () => {
    activeManager.stageSelected();
  };

  const handleClose = () => {
    activeManager.close();
  };

  const setSearchQuery = (query: string) => {
    activeManager.setSearchQuery(query);
  };

  return (
    <div
      className={`drawer-root ${className}`}
      data-testid="catalog-staging-drawer-root"
      role="presentation"
    >
      {/* Backdrop overlay */}
      <div
        className="drawer-backdrop"
        data-testid="drawer-backdrop"
        onClick={handleClose}
        aria-hidden="true"
      />

      {/* Slide-over panel */}
      <aside
        className="drawer-panel"
        data-testid="catalog-staging-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Catalog Staging Drawer"
      >
        {/* Header */}
        <header className="drawer-header">
          <div className="drawer-header-content">
            <span className="drawer-eyebrow">Task Catalog Discovery • {projectId}</span>
            <h2 className="drawer-title" data-testid="drawer-title">
              {title}
            </h2>
          </div>
          <button
            type="button"
            className="drawer-close-btn"
            data-testid="drawer-close-btn"
            onClick={handleClose}
            aria-label="Close drawer"
          >
            ✕
          </button>
        </header>

        {/* Search & Filter Bar */}
        <div className="drawer-toolbar">
          <div className="drawer-search-wrapper">
            <input
              type="text"
              className="drawer-search-input"
              data-testid="drawer-search-input"
              placeholder="Search tasks by title, ID, or milestone..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search catalog tasks"
            />
            {searchQuery && (
              <button
                type="button"
                className="drawer-search-clear"
                data-testid="drawer-search-clear-btn"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
              >
                ✕
              </button>
            )}
          </div>

          <div className="drawer-bulk-row">
            <div className="drawer-bulk-controls">
              <button
                type="button"
                className="baymax-btn baymax-btn--sm"
                data-testid="select-all-btn"
                onClick={handleSelectAll}
                disabled={totalAvailableCount === 0}
              >
                Select All ({totalAvailableCount})
              </button>
              <button
                type="button"
                className="baymax-btn baymax-btn--sm baymax-btn--secondary"
                data-testid="deselect-all-btn"
                onClick={handleDeselectAll}
                disabled={selectedCount === 0}
              >
                Deselect
              </button>
            </div>
            <span className="drawer-selection-tally" data-testid="selection-tally">
              {selectedCount} selected
            </span>
          </div>
        </div>

        {/* Scrollable Catalog Task List */}
        <div className="drawer-body" data-testid="drawer-body">
          {!loading && !error && issues.length > 0 && (
            <div
              className="drawer-catalog-issues"
              role="status"
              data-testid="drawer-catalog-issues"
            >
              <details>
                <summary>
                  {`${issues.length} catalog ${issues.length === 1 ? 'issue' : 'issues'}: ` +
                    'some reports were skipped or share an ID'}
                </summary>
                <ul>
                  {issues.map((issue, index) => (
                    <li key={index}>{issue.message}</li>
                  ))}
                </ul>
              </details>
            </div>
          )}
          {loading ? (
            <div className="drawer-state-msg" data-testid="drawer-loading">
              <p>Loading catalog tasks...</p>
            </div>
          ) : error ? (
            <div className="drawer-state-msg" role="alert" data-testid="drawer-error">
              <p>Catalog unavailable: {error}</p>
            </div>
          ) : catalogIsEmpty ? (
            <div className="drawer-state-msg" data-testid="drawer-empty-catalog">
              <p>
                No task files found. Baymax lists <code>task-*</code>, <code>bug-*</code> and{' '}
                <code>feature-*</code> HTML reports under <code>docs/tasks</code>.
              </p>
            </div>
          ) : nothingToStage ? (
            <div className="drawer-state-msg" data-testid="drawer-all-done">
              <p>Every task in this catalog is Done. There is nothing left to stage.</p>
            </div>
          ) : filteredMilestones.length === 0 ? (
            <div className="drawer-state-msg" data-testid="drawer-empty-msg">
              <p>No tasks match your search &ldquo;{searchQuery}&rdquo;</p>
              <button
                type="button"
                className="baymax-btn baymax-btn--sm"
                onClick={() => setSearchQuery('')}
              >
                Clear Search Filter
              </button>
            </div>
          ) : (
            <div className="drawer-groups-list">
              {filteredMilestones.map((milestone) => (
                <section
                  key={milestone.id}
                  className="drawer-milestone-section"
                  data-testid={`milestone-section-${milestone.id}`}
                >
                  <div className="drawer-milestone-header">
                    <h3 className="drawer-milestone-title">{milestone.title}</h3>
                    <span className="drawer-milestone-count">
                      {milestone.tasks.length} task{milestone.tasks.length === 1 ? '' : 's'}
                    </span>
                  </div>

                  <ul className="drawer-task-list">
                    {milestone.tasks.map((task) => {
                      const taskLabel = displayTaskId(task.id);
                      const isStaged = stagedSet.has(task.id);
                      const isSelected = selectedTaskIds.has(task.id);

                      return (
                        <li
                          key={task.id}
                          className={`drawer-task-item ${
                            isStaged ? 'drawer-task-item--staged' : ''
                          } ${isSelected ? 'drawer-task-item--selected' : ''}`}
                          data-testid={`drawer-task-item-${task.id}`}
                        >
                          <label className="drawer-task-label">
                            <input
                              type="checkbox"
                              className="drawer-task-checkbox"
                              data-testid={`task-checkbox-${task.id}`}
                              checked={isSelected}
                              disabled={isStaged}
                              onChange={() => handleToggleTask(task.id)}
                              aria-label={`Select ${taskLabel} ${task.title}`}
                            />
                            <div className="drawer-task-content">
                              <div className="drawer-task-row-top">
                                <span className="drawer-task-id">{taskLabel}</span>
                                <span className="drawer-task-title">{task.title}</span>
                              </div>
                              <div className="drawer-task-meta">
                                {task.type && (
                                  <span className="badge badge--type">{task.type}</span>
                                )}
                                <span className={`badge ${getStatusBadgeClass(task.status)}`}>
                                  {task.status}
                                </span>
                                {isStaged && (
                                  <span
                                    className="badge badge--slate drawer-staged-indicator"
                                    data-testid={`staged-badge-${task.id}`}
                                  >
                                    Staged
                                  </span>
                                )}
                              </div>
                            </div>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>

        {/* Footer actions */}
        <footer className="drawer-footer">
          <button
            type="button"
            className="baymax-btn baymax-btn--secondary"
            data-testid="drawer-cancel-btn"
            onClick={handleClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="baymax-btn baymax-btn--primary"
            data-testid="stage-selected-btn"
            onClick={handleStageSelected}
            disabled={selectedCount === 0}
          >
            Add {selectedCount} Task{selectedCount === 1 ? '' : 's'} to Queue
          </button>
        </footer>
      </aside>
    </div>
  );
}

export default CatalogStagingDrawer;
