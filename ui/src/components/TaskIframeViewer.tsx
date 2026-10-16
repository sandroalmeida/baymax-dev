import React, { useState, useEffect, useRef, useCallback } from 'react';
import { displayTaskId } from '../taskId.js';
import type { CatalogDrawerTask } from './CatalogStagingDrawer.js';
import type { QueuedTaskItem } from './QueueTable.js';

export interface TaskIframeViewerTarget {
  id?: string;
  title?: string;
  status?: string;
  type?: string;
  href?: string;
  milestoneId?: string;
  milestoneTitle?: string;
  [key: string]: unknown;
}

export interface TaskIframeViewerProps {
  task?: TaskIframeViewerTarget | CatalogDrawerTask | QueuedTaskItem | null;
  taskHref?: string;
  taskId?: string;
  taskTitle?: string;
  taskStatus?: string;
  baseUrl?: string;
  /** The project the document belongs to; its URL names it so a selection change can't redirect it. */
  projectId?: string;
  reloadKey?: string | number;
  onReload?: () => void;
  onClose?: () => void;
  onOpenReviewHistory?: () => void;
  className?: string;
  initialExpanded?: boolean;
}

/**
 * Resolves a task document href into a fully-qualified or normalized Fastify static doc endpoint path:
 * /projects/<projectId>/docs/tasks/... when the project is named, /docs/tasks/... (the active project) otherwise.
 */
export function resolveTaskDocUrl(href?: string, baseUrl: string = '', projectId?: string): string {
  if (!href) return '';
  const trimmed = href.trim();
  if (!trimmed) return '';

  // Return verbatim if already fully qualified with scheme
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  const root = baseUrl.replace(/\/+$/, '');
  const base = projectId ? `${root}/projects/${encodeURIComponent(projectId)}` : root;

  // Normalize path
  if (trimmed.startsWith('/docs/')) {
    return `${base}${trimmed}`;
  }
  if (trimmed.startsWith('docs/')) {
    return `${base}/${trimmed}`;
  }
  if (trimmed.startsWith('/tasks/')) {
    return `${base}/docs${trimmed}`;
  }
  if (trimmed.startsWith('tasks/')) {
    return `${base}/docs/${trimmed}`;
  }

  // Strip leading slashes
  const cleanPath = trimmed.replace(/^\/+/, '');
  return `${base}/docs/tasks/${cleanPath}`;
}

/**
 * Formats status string into appropriate CSS modifier class.
 */
function getStatusPillClass(status?: string): string {
  switch (status?.toLowerCase()) {
    case 'ready':
      return 'status-pill--ready';
    case 'running':
    case 'in progress':
      return 'status-pill--running';
    case 'paused':
      return 'status-pill--paused';
    case 'halted':
      return 'status-pill--danger';
    case 'done':
    case 'completed':
      return 'status-pill--ready';
    case 'qa':
    case 'in review':
    case 'open':
    case 'proposed':
    default:
      return 'status-pill--idle';
  }
}

/**
 * TaskIframeViewer renders an isolated, sandboxed preview of any Window Tide HTML task document
 * served directly from disk via the local Fastify static documentation endpoint.
 */
export function TaskIframeViewer({
  task,
  taskHref,
  taskId,
  taskTitle,
  taskStatus,
  baseUrl = '',
  projectId,
  reloadKey,
  onReload,
  onClose,
  onOpenReviewHistory,
  className = '',
  initialExpanded = false,
}: TaskIframeViewerProps): React.JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isExpanded, setIsExpanded] = useState<boolean>(initialExpanded);
  const [reloadCounter, setReloadCounter] = useState<number>(0);

  const effectiveHref = task?.href || taskHref || '';
  const effectiveId = task?.id || taskId || '';
  const effectiveTitle = task?.title || taskTitle || '';
  const effectiveStatus = task?.status || taskStatus || '';

  const rawDocUrl = resolveTaskDocUrl(effectiveHref, baseUrl, projectId);

  // Compute final iframe src with cache-busting timestamp/counter when reloaded
  const computedSrc = rawDocUrl
    ? reloadCounter > 0 || reloadKey !== undefined
      ? `${rawDocUrl}${rawDocUrl.includes('?') ? '&' : '?'}_r=${reloadCounter}_${reloadKey ?? 0}`
      : rawDocUrl
    : '';

  // Trigger loading spinner whenever target task or reloadKey changes
  useEffect(() => {
    if (computedSrc) {
      setIsLoading(true);
    }
  }, [computedSrc, reloadKey]);

  const handleManualReload = useCallback(() => {
    setReloadCounter((prev) => prev + 1);
    setIsLoading(true);
    onReload?.();
  }, [onReload]);

  const handleToggleExpand = useCallback(() => {
    setIsExpanded((prev) => !prev);
  }, []);

  const handleIframeLoad = useCallback(() => {
    setIsLoading(false);
  }, []);

  const statusPillModifier = getStatusPillClass(effectiveStatus);

  return (
    <section
      className={`task-iframe-viewer ${isExpanded ? 'task-iframe-viewer--expanded' : ''} ${className}`.trim()}
      role="region"
      aria-label="Task document preview viewer"
      data-testid="task-iframe-viewer"
    >
      {/* Viewer Header Toolbar */}
      <div className="task-iframe-toolbar" data-testid="task-iframe-toolbar">
        <div className="task-iframe-toolbar-info">
          {effectiveId ? (
            <span className="task-iframe-id-pill" data-testid="task-iframe-id">
              {displayTaskId(effectiveId)}
            </span>
          ) : (
            <span className="task-iframe-id-pill task-iframe-id-pill--empty">Task Document</span>
          )}

          <h3 className="task-iframe-title" data-testid="task-iframe-title" title={effectiveTitle}>
            {effectiveTitle ||
              (effectiveHref ? effectiveHref.split('/').pop() : 'Document Preview')}
          </h3>

          {effectiveStatus && (
            <span
              className={`status-pill ${statusPillModifier} task-iframe-status`}
              data-testid="task-iframe-status"
            >
              {effectiveStatus}
            </span>
          )}
        </div>

        <div className="task-iframe-toolbar-actions">
          {rawDocUrl && (
            <>
              <button
                type="button"
                className="baymax-btn baymax-btn--sm baymax-btn--secondary task-iframe-btn"
                onClick={handleManualReload}
                data-testid="task-iframe-reload-btn"
                title="Refresh iframe content from disk"
                aria-label="Reload task document"
              >
                ↻ Reload
              </button>

              <a
                href={rawDocUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="baymax-btn baymax-btn--sm baymax-btn--secondary task-iframe-link"
                data-testid="task-iframe-external-link"
                title="Open document in a separate browser tab"
              >
                ↗ Open in Tab
              </a>
            </>
          )}

          {onOpenReviewHistory && (
            <button
              type="button"
              className="baymax-btn baymax-btn--sm baymax-btn--secondary task-iframe-btn"
              onClick={onOpenReviewHistory}
              data-testid="task-iframe-history-btn"
              title="Inspect past review rounds and audit trail"
              aria-label="Open review history"
            >
              📋 Review History
            </button>
          )}

          <button
            type="button"
            className="baymax-btn baymax-btn--sm baymax-btn--secondary task-iframe-btn"
            onClick={handleToggleExpand}
            data-testid="task-iframe-expand-btn"
            title={isExpanded ? 'Collapse viewer height' : 'Expand viewer height'}
            aria-label={isExpanded ? 'Collapse viewer' : 'Expand viewer'}
          >
            {isExpanded ? '⤡ Collapse' : '⤢ Expand'}
          </button>

          {onClose && (
            <button
              type="button"
              className="task-iframe-close-btn"
              onClick={onClose}
              data-testid="task-iframe-close-btn"
              aria-label="Close document preview"
              title="Close viewer"
            >
              &times;
            </button>
          )}
        </div>
      </div>

      {/* Viewer Body: Sandbox Iframe or Empty Fallback */}
      <div className="task-iframe-viewport" data-testid="task-iframe-viewport">
        {computedSrc ? (
          <>
            {isLoading && (
              <div className="task-iframe-loading-overlay" data-testid="task-iframe-loading">
                <div className="task-iframe-spinner" aria-hidden="true" />
                <span>Loading task document from disk...</span>
              </div>
            )}

            <iframe
              ref={iframeRef}
              src={computedSrc}
              sandbox="allow-scripts allow-forms"
              className="task-iframe-element"
              title={`Task Document Preview - ${displayTaskId(effectiveId) || 'Window Tide'}`}
              aria-label="Task document preview iframe"
              data-testid="task-iframe-element"
              onLoad={handleIframeLoad}
            />
          </>
        ) : (
          <div className="task-iframe-empty-state" data-testid="task-iframe-empty-state">
            <span className="task-iframe-empty-icon" aria-hidden="true">
              📄
            </span>
            <h4>No Task Selected</h4>
            <p>
              Select any task from the execution queue or catalog staging drawer to inspect its live
              Window Tide HTML spec from disk.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

export default TaskIframeViewer;
