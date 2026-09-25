import React, { useState, useEffect, useMemo, useCallback } from 'react';
import type {
  CombinedCostSummaryResponse,
  CombinedCostTotals,
  MilestoneCostRollup,
  TaskCostRollup,
} from '../types/cost.js';
import type { TerminalFrame } from '../types/websocket.js';
import type { UseTerminalSocketResult, TerminalSocketManager } from '../hooks/useTerminalSocket.js';
import {
  CostToggle,
  type CostViewMode,
  getStoredCostViewMode,
  setStoredCostViewMode,
} from './CostToggle.js';

export interface CostBreakdownViewProps {
  projectId?: string;
  initialData?: CombinedCostSummaryResponse | null;
  autoFetch?: boolean;
  fetchFn?: typeof fetch;
  apiEndpoint?: string;
  socket?: UseTerminalSocketResult;
  manager?: TerminalSocketManager;
  onRefresh?: () => Promise<void> | void;
  className?: string;
  initialMode?: CostViewMode;
  onModeChange?: (mode: CostViewMode) => void;
}

export const EMPTY_COST_TOTALS: CombinedCostTotals = {
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCacheTokens: 0,
  totalTokens: 0,
  totalApiCostUsd: 0,
  totalSubSplitUsd: 0,
  totalCostUsd: 0,
  totalTasks: 0,
  totalMilestones: 0,
  averageCostPerTaskUsd: 0,
};

export const EMPTY_COST_SUMMARY: CombinedCostSummaryResponse = {
  totals: EMPTY_COST_TOTALS,
  milestones: [],
  tasks: [],
};

export function formatCurrencyUsd(amount: number | null | undefined): string {
  if (amount == null || Number.isNaN(amount)) return '$0.00';
  if (amount > 0 && amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return `$${amount.toFixed(2)}`;
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens == null || Number.isNaN(tokens)) return '0';
  return Number(tokens).toLocaleString('en-US');
}

export function isTaskHighCost(taskCostUsd: number, averageCostUsd: number): boolean {
  if (taskCostUsd <= 0) return false;
  if (averageCostUsd > 0 && taskCostUsd >= averageCostUsd * 1.5) {
    return true;
  }
  return taskCostUsd >= 5.0;
}

export interface MilestonePhaseProportions {
  refineCost: number;
  implementCost: number;
  reviewCost: number;
  reworkCost: number;
  phaseTotal: number;
  refinePct: number;
  implementPct: number;
  reviewPct: number;
  reworkPct: number;
}

export function calculateMilestonePhaseProportions(
  tasks: TaskCostRollup[],
): MilestonePhaseProportions {
  const refineCost = tasks.reduce((sum, t) => sum + (t.phases?.refineCostUsd || 0), 0);
  const implementCost = tasks.reduce((sum, t) => sum + (t.phases?.implementCostUsd || 0), 0);
  const reviewCost = tasks.reduce((sum, t) => sum + (t.phases?.reviewCostUsd || 0), 0);
  const reworkCost = tasks.reduce((sum, t) => sum + (t.phases?.reworkCostUsd || 0), 0);
  const phaseTotal = refineCost + implementCost + reviewCost + reworkCost;

  if (phaseTotal <= 0) {
    return {
      refineCost: 0,
      implementCost: 0,
      reviewCost: 0,
      reworkCost: 0,
      phaseTotal: 0,
      refinePct: 0,
      implementPct: 0,
      reviewPct: 0,
      reworkPct: 0,
    };
  }

  return {
    refineCost,
    implementCost,
    reviewCost,
    reworkCost,
    phaseTotal,
    refinePct: (refineCost / phaseTotal) * 100,
    implementPct: (implementCost / phaseTotal) * 100,
    reviewPct: (reviewCost / phaseTotal) * 100,
    reworkPct: (reworkCost / phaseTotal) * 100,
  };
}

export function CostBreakdownView({
  projectId,
  initialData = null,
  autoFetch = true,
  fetchFn,
  apiEndpoint = '/api/costs/summary',
  socket,
  manager,
  onRefresh,
  className = '',
  initialMode,
  onModeChange,
}: CostBreakdownViewProps): React.JSX.Element {
  const [data, setData] = useState<CombinedCostSummaryResponse>(initialData ?? EMPTY_COST_SUMMARY);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedMilestone, setSelectedMilestone] = useState<string>('all');
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [viewMode, setViewMode] = useState<CostViewMode>(
    initialMode ?? getStoredCostViewMode('amortized'),
  );

  const handleModeChange = useCallback(
    (newMode: CostViewMode) => {
      setViewMode(newMode);
      setStoredCostViewMode(newMode);
      if (onModeChange) {
        onModeChange(newMode);
      }
    },
    [onModeChange],
  );

  const fetchData = useCallback(async () => {
    if (fetchFn === undefined && typeof fetch === 'undefined') {
      return;
    }
    const doFetch = fetchFn || fetch;
    setIsRefreshing(true);
    try {
      let targetUrl = apiEndpoint;
      if (projectId) {
        const separator = targetUrl.includes('?') ? '&' : '?';
        targetUrl = `${targetUrl}${separator}projectId=${encodeURIComponent(projectId)}`;
      }
      const response = await doFetch(targetUrl);
      if (!response.ok) {
        throw new Error(`Failed to fetch cost summary: HTTP ${response.status}`);
      }
      const json = await response.json();
      const payload: CombinedCostSummaryResponse = json.data ?? json;
      setData(payload);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRefreshing(false);
    }
  }, [apiEndpoint, projectId, fetchFn]);

  // Initial auto-fetch if no initialData
  useEffect(() => {
    if (autoFetch && !initialData) {
      void fetchData();
    }
  }, [autoFetch, initialData, fetchData]);

  // Manual refresh handler
  const handleRefresh = async () => {
    if (onRefresh) {
      await onRefresh();
    }
    await fetchData();
  };

  // WebSocket event subscriptions (task:cost_updated, task:stage_complete)
  useEffect(() => {
    const targetManager = manager || socket?.manager;
    if (!targetManager) return;

    const unsubscribe = targetManager.onFrame((frame: TerminalFrame) => {
      if (frame.type === 'task:cost_updated' || frame.type === 'task:stage_complete') {
        void fetchData();
      }
    });

    return () => {
      unsubscribe();
    };
  }, [manager, socket, fetchData]);

  const totals = data?.totals ?? EMPTY_COST_TOTALS;
  const milestones = data?.milestones ?? [];
  const tasks = data?.tasks ?? [];

  const isEmpty = tasks.length === 0 && milestones.length === 0;

  // Unique milestone options for the filter dropdown
  const milestoneOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of milestones) {
      if (m.milestone) set.add(m.milestone);
    }
    for (const t of tasks) {
      if (t.milestone) set.add(t.milestone);
    }
    return Array.from(set).sort();
  }, [milestones, tasks]);

  // Filtered tasks based on search and selected milestone
  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      const query = searchQuery.trim().toLowerCase();
      const matchesSearch = !query || t.taskFile.toLowerCase().includes(query);
      const matchesMilestone =
        selectedMilestone === 'all' ||
        (t.milestone && t.milestone.toLowerCase() === selectedMilestone.toLowerCase());
      return matchesSearch && matchesMilestone;
    });
  }, [tasks, searchQuery, selectedMilestone]);

  return (
    <section
      className={`baymax-view baymax-view--costs ${className}`.trim()}
      id="view-costs"
      role="tabpanel"
      aria-labelledby="tab-costs"
      data-testid="view-costs"
    >
      <div className="baymax-hero">
        <div className="cost-hero-content">
          <div>
            <h2>Cost Attribution Ledger</h2>
            <p>
              Real-time token analytics, invocation expenditures, and model telemetry
              {projectId ? (
                <>
                  {' '}
                  for project <strong>{projectId}</strong>
                </>
              ) : null}
              .
            </p>
          </div>
          <div className="cost-hero-actions">
            <CostToggle mode={viewMode} onChange={handleModeChange} />
            <button
              type="button"
              onClick={() => void handleRefresh()}
              data-testid="refresh-costs-btn"
              className="queue-btn queue-btn--secondary"
              disabled={isRefreshing}
            >
              {isRefreshing ? (
                <>
                  <span className="spinner-inline" /> Refreshing...
                </>
              ) : (
                'Refresh Metrics'
              )}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="cost-error-banner" data-testid="cost-error-banner">
          <strong>Error loading cost metrics:</strong> {error}
        </div>
      )}

      {/* Top-level Metrics Cards */}
      <div className="cockpit-grid cost-metrics-grid" data-testid="cost-metrics-summary">
        {/* Total Spend */}
        <div className="cockpit-card cost-metric-card" data-testid="costs-summary-card">
          <div className="cost-card-header">
            <h3>{viewMode === 'direct' ? 'Direct API Spend' : 'Total Spend'}</h3>
            <span
              className={`status-pill ${viewMode === 'direct' ? 'status-pill--idle' : 'status-pill--ready'}`}
              data-testid="metric-total-pill"
            >
              {viewMode === 'direct' ? 'Direct Only' : 'Aggregated'}
            </span>
          </div>
          <div className="cost-metric-value" data-testid="metric-total-spend">
            {formatCurrencyUsd(
              viewMode === 'direct' ? totals.totalApiCostUsd : totals.totalCostUsd,
            )}
          </div>
          <p className="cost-metric-subtext">
            {`${formatTokens(totals.totalTokens)} tokens across ${totals.totalTasks} recorded tasks.`}
          </p>
        </div>

        {/* Direct API Token Spend */}
        <div className="cockpit-card cost-metric-card" data-testid="metric-api-card">
          <div className="cost-card-header">
            <h3>Direct API Spend</h3>
            <span className="status-pill status-pill--idle">Tokens</span>
          </div>
          <div className="cost-metric-value" data-testid="metric-api-spend">
            {formatCurrencyUsd(totals.totalApiCostUsd)}
          </div>
          <p className="cost-metric-subtext">
            {`${formatTokens(totals.totalInputTokens)} in / ${formatTokens(totals.totalOutputTokens)} out / ${formatTokens(totals.totalCacheTokens)} cache.`}
          </p>
        </div>

        {/* Subsidized Amortization */}
        <div className="cockpit-card cost-metric-card" data-testid="metric-sub-card">
          <div className="cost-card-header">
            <h3>Subsidized Amortization</h3>
            <span className="status-pill status-pill--idle">Subscription</span>
          </div>
          <div className="cost-metric-value" data-testid="metric-subscription-amortization">
            {formatCurrencyUsd(totals.totalSubSplitUsd)}
          </div>
          <p className="cost-metric-subtext">Fixed monthly developer seat allocation.</p>
        </div>

        {/* Average Cost Per Task */}
        <div className="cockpit-card cost-metric-card" data-testid="metric-avg-card">
          <div className="cost-card-header">
            <h3>Avg Cost / Task</h3>
            <span className="status-pill status-pill--idle">Efficiency</span>
          </div>
          <div className="cost-metric-value" data-testid="metric-avg-task-cost">
            {formatCurrencyUsd(
              viewMode === 'direct'
                ? totals.totalTasks > 0
                  ? totals.totalApiCostUsd / totals.totalTasks
                  : 0
                : totals.averageCostPerTaskUsd,
            )}
          </div>
          <p className="cost-metric-subtext">
            {`Mean across ${totals.totalTasks} tasks in ${totals.totalMilestones} milestones.`}
          </p>
        </div>
      </div>

      {/* Zero State Presentation */}
      {isEmpty ? (
        <div className="cockpit-card cost-empty-card" data-testid="costs-empty-state">
          <div className="cost-empty-icon">&#128202;</div>
          <h3>No Cost Records Recorded Yet</h3>
          <p>
            No execution expenditures or subscription splits have been recorded for this project
            ledger. As autonomous agents execute tasks through the pipeline, detailed spend
            telemetry and phase breakdowns will appear here.
          </p>
        </div>
      ) : (
        <>
          {/* Milestone Roll-up Cards Section */}
          <div className="cost-section" data-testid="section-milestones">
            <div className="cost-section-header">
              <h3>Milestone Roll-ups</h3>
              <span className="status-pill status-pill--ready">
                {milestones.length} Milestone{milestones.length === 1 ? '' : 's'}
              </span>
            </div>

            <div className="cost-milestones-grid">
              {milestones.map((m: MilestoneCostRollup) => {
                const phaseProps = calculateMilestonePhaseProportions(m.tasks || []);
                return (
                  <div
                    key={m.milestone}
                    className="cockpit-card cost-milestone-card"
                    data-testid={`milestone-card-${m.milestone}`}
                  >
                    <div className="cost-milestone-header">
                      <div>
                        <h4 className="cost-milestone-title">{m.milestone}</h4>
                        <span className="cost-milestone-badge">
                          {`${m.taskCount} task${m.taskCount === 1 ? '' : 's'}`}
                        </span>
                      </div>
                      <div className="cost-milestone-totals">
                        <span
                          className="cost-milestone-total"
                          data-testid={`milestone-total-${m.milestone}`}
                        >
                          {formatCurrencyUsd(viewMode === 'direct' ? m.apiCostUsd : m.totalCostUsd)}
                        </span>
                        <span className="cost-milestone-avg">
                          {`${formatCurrencyUsd(
                            viewMode === 'direct'
                              ? m.taskCount > 0
                                ? m.apiCostUsd / m.taskCount
                                : 0
                              : m.averageCostPerTaskUsd,
                          )} / task`}
                        </span>
                      </div>
                    </div>

                    {/* Segmented Phase Progress Bar */}
                    <div className="cost-progress-wrapper">
                      <div className="cost-progress-label-row">
                        <span>Phase Expenditure Proportions</span>
                        <span>
                          {phaseProps.phaseTotal > 0
                            ? formatCurrencyUsd(phaseProps.phaseTotal)
                            : '$0.00'}
                        </span>
                      </div>
                      <div
                        className="cost-progress-bar-container"
                        data-testid={`milestone-progress-bar-${m.milestone}`}
                        role="progressbar"
                        aria-label={`Phase breakdown for milestone ${m.milestone}`}
                      >
                        {phaseProps.refinePct > 0 && (
                          <div
                            className="cost-progress-bar-segment cost-progress--refine"
                            style={{ width: `${phaseProps.refinePct.toFixed(1)}%` }}
                            data-testid="segment-refine"
                            title={`Refine: ${formatCurrencyUsd(phaseProps.refineCost)} (${phaseProps.refinePct.toFixed(1)}%)`}
                          />
                        )}
                        {phaseProps.implementPct > 0 && (
                          <div
                            className="cost-progress-bar-segment cost-progress--implement"
                            style={{ width: `${phaseProps.implementPct.toFixed(1)}%` }}
                            data-testid="segment-implement"
                            title={`Implement: ${formatCurrencyUsd(phaseProps.implementCost)} (${phaseProps.implementPct.toFixed(1)}%)`}
                          />
                        )}
                        {phaseProps.reviewPct > 0 && (
                          <div
                            className="cost-progress-bar-segment cost-progress--review"
                            style={{ width: `${phaseProps.reviewPct.toFixed(1)}%` }}
                            data-testid="segment-review"
                            title={`Review: ${formatCurrencyUsd(phaseProps.reviewCost)} (${phaseProps.reviewPct.toFixed(1)}%)`}
                          />
                        )}
                        {phaseProps.reworkPct > 0 && (
                          <div
                            className="cost-progress-bar-segment cost-progress--rework"
                            style={{ width: `${phaseProps.reworkPct.toFixed(1)}%` }}
                            data-testid="segment-rework"
                            title={`Rework: ${formatCurrencyUsd(phaseProps.reworkCost)} (${phaseProps.reworkPct.toFixed(1)}%)`}
                          />
                        )}
                        {phaseProps.phaseTotal === 0 && (
                          <div
                            className="cost-progress-bar-segment cost-progress--empty"
                            style={{ width: '100%' }}
                            title="No phase data recorded"
                          />
                        )}
                      </div>

                      {/* Phase Legend */}
                      <div className="cost-progress-legend">
                        <span className="cost-legend-item">
                          <span className="cost-legend-dot cost-dot--refine" /> Refine:{' '}
                          <strong>{formatCurrencyUsd(phaseProps.refineCost)}</strong> (
                          {phaseProps.refinePct.toFixed(0)}%)
                        </span>
                        <span className="cost-legend-item">
                          <span className="cost-legend-dot cost-dot--implement" /> Implement:{' '}
                          <strong>{formatCurrencyUsd(phaseProps.implementCost)}</strong> (
                          {phaseProps.implementPct.toFixed(0)}%)
                        </span>
                        <span className="cost-legend-item">
                          <span className="cost-legend-dot cost-dot--review" /> Review:{' '}
                          <strong>{formatCurrencyUsd(phaseProps.reviewCost)}</strong> (
                          {phaseProps.reviewPct.toFixed(0)}%)
                        </span>
                        {phaseProps.reworkCost > 0 && (
                          <span className="cost-legend-item">
                            <span className="cost-legend-dot cost-dot--rework" /> Rework:{' '}
                            <strong>{formatCurrencyUsd(phaseProps.reworkCost)}</strong> (
                            {phaseProps.reworkPct.toFixed(0)}%)
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Task Breakdown Table Section */}
          <div className="cost-section" data-testid="section-task-breakdown">
            <div className="cost-section-header">
              <h3>Task Expenditure Breakdown</h3>
              <span className="status-pill status-pill--idle">
                {`${filteredTasks.length} of ${tasks.length} Tasks`}
              </span>
            </div>

            {/* Filter and Search Controls */}
            <div className="cost-table-filter-bar">
              <div className="cost-search-box">
                <input
                  type="text"
                  className="cost-search-input"
                  placeholder="Search by task filename..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  data-testid="task-search-input"
                />
              </div>

              <div className="cost-filter-group">
                <label htmlFor="milestone-filter" className="cost-filter-label">
                  Milestone:
                </label>
                <select
                  id="milestone-filter"
                  className="cost-select"
                  value={selectedMilestone}
                  onChange={(e) => setSelectedMilestone(e.target.value)}
                  data-testid="milestone-filter-select"
                >
                  <option value="all">All Milestones</option>
                  {milestoneOptions.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>

                {(searchQuery || selectedMilestone !== 'all') && (
                  <button
                    type="button"
                    className="queue-btn queue-btn--secondary cost-btn-sm"
                    onClick={() => {
                      setSearchQuery('');
                      setSelectedMilestone('all');
                    }}
                    data-testid="reset-filters-btn"
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>

            {/* Table */}
            <div className="cost-table-container">
              <table className="cost-table" data-testid="tasks-cost-table">
                <thead>
                  <tr>
                    <th>Task Report</th>
                    <th>Milestone</th>
                    <th className="cost-th-num">Refine</th>
                    <th className="cost-th-num">Implement</th>
                    <th className="cost-th-num">Review</th>
                    <th className="cost-th-num">Direct API</th>
                    <th className="cost-th-num">Sub Split</th>
                    <th className="cost-th-num">
                      {viewMode === 'direct' ? 'Direct Total' : 'Total Cost'}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTasks.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="cost-table-empty" data-testid="no-tasks-found">
                        No matching tasks found for the current search/filter.
                      </td>
                    </tr>
                  ) : (
                    filteredTasks.map((t: TaskCostRollup) => {
                      const displayCost = viewMode === 'direct' ? t.apiCostUsd : t.totalCostUsd;
                      const avgCost =
                        viewMode === 'direct'
                          ? totals.totalTasks > 0
                            ? totals.totalApiCostUsd / totals.totalTasks
                            : 0
                          : totals.averageCostPerTaskUsd;
                      const highCost = isTaskHighCost(displayCost, avgCost);
                      return (
                        <tr
                          key={t.taskFile}
                          className={`cost-table-row ${highCost ? 'cost-table-row--high-cost' : ''}`}
                          data-testid={`task-row-${t.taskFile}`}
                        >
                          <td className="cost-cell-task">
                            <span className="cost-task-name" title={t.taskFile}>
                              {t.taskFile}
                            </span>
                            {highCost && (
                              <span
                                className="badge badge--warn cost-high-cost-pill"
                                data-testid="high-cost-badge"
                              >
                                High Cost
                              </span>
                            )}
                          </td>
                          <td>
                            <span className="cost-milestone-tag">
                              {t.milestone || 'unassigned'}
                            </span>
                          </td>
                          <td className="cost-cell-num">
                            {formatCurrencyUsd(t.phases?.refineCostUsd)}
                          </td>
                          <td className="cost-cell-num">
                            {formatCurrencyUsd(t.phases?.implementCostUsd)}
                          </td>
                          <td className="cost-cell-num">
                            {formatCurrencyUsd(t.phases?.reviewCostUsd)}
                          </td>
                          <td className="cost-cell-num">{formatCurrencyUsd(t.apiCostUsd)}</td>
                          <td className="cost-cell-num">{formatCurrencyUsd(t.subSplitUsd)}</td>
                          <td className="cost-cell-num cost-cell-total">
                            <strong data-testid={`task-total-cost-${t.taskFile}`}>
                              {formatCurrencyUsd(displayCost)}
                            </strong>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
