import type { Database as SqliteDatabase } from 'better-sqlite3';
import { CostLedgerStore, mapCostLedgerRow } from '../db/costLedger.js';
import type { CostLedgerRecord, CostLedgerRow } from '../db/types.js';
import { roundCost } from './ledger.js';
import type {
  CombinedCostSummaryResponse,
  CombinedCostTotals,
  CostSummaryFilter,
  MilestoneCostRollup,
  ProjectCostRollup,
  TaskCostRollup,
} from './types.js';

export class CombinedCostAggregator {
  private store: CostLedgerStore;

  constructor(private db: SqliteDatabase) {
    this.store = new CostLedgerStore(db);
  }

  /**
   * Fetches cost ledger records matching the given filter.
   */
  getFilteredRecords(filter?: CostSummaryFilter): CostLedgerRecord[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter?.taskFile) {
      conditions.push('task_file = ?');
      params.push(filter.taskFile);
    }
    if (filter?.projectId) {
      conditions.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter?.milestone) {
      conditions.push('milestone = ?');
      params.push(filter.milestone);
    }
    if (filter?.phase) {
      conditions.push('phase = ?');
      params.push(filter.phase);
    }
    if (filter?.harness) {
      conditions.push('harness = ?');
      params.push(filter.harness);
    }
    if (filter?.model) {
      conditions.push('model = ?');
      params.push(filter.model);
    }
    if (filter?.startDate) {
      conditions.push('recorded_at >= ?');
      params.push(filter.startDate);
    }
    if (filter?.endDate) {
      conditions.push('recorded_at <= ?');
      params.push(filter.endDate);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `SELECT * FROM cost_ledger ${whereClause} ORDER BY recorded_at ASC`;

    const rows = this.db.prepare(query).all(...params) as CostLedgerRow[];
    return rows.map(mapCostLedgerRow);
  }

  /**
   * Aggregates cost records into per-task rollups including phase breakdowns.
   */
  aggregateTaskCosts(filter?: CostSummaryFilter): TaskCostRollup[] {
    const records = this.getFilteredRecords(filter);
    if (records.length === 0) return [];

    const taskMap = new Map<string, CostLedgerRecord[]>();
    for (const rec of records) {
      const existing = taskMap.get(rec.taskFile);
      if (existing) {
        existing.push(rec);
      } else {
        taskMap.set(rec.taskFile, [rec]);
      }
    }

    const rollups: TaskCostRollup[] = [];

    for (const [taskFile, taskRecords] of taskMap.entries()) {
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheTokens = 0;
      let apiCostUsd = 0.0;
      let subSplitUsd = 0.0;
      let refineCostUsd = 0.0;
      let implementCostUsd = 0.0;
      let reviewCostUsd = 0.0;
      let reworkCostUsd = 0.0;
      let otherCostUsd = 0.0;

      const first = taskRecords[0];
      const milestone = first?.milestone ?? null;
      const projectId = first?.projectId ?? null;

      for (const rec of taskRecords) {
        inputTokens += rec.inputTokens ?? 0;
        outputTokens += rec.outputTokens ?? 0;
        cacheTokens += rec.cacheTokens ?? 0;
        apiCostUsd = roundCost(apiCostUsd + (rec.apiCostUsd ?? 0.0));
        subSplitUsd = roundCost(subSplitUsd + (rec.subSplitUsd ?? 0.0));

        const itemTotal =
          rec.totalCostUsd ?? roundCost((rec.apiCostUsd ?? 0.0) + (rec.subSplitUsd ?? 0.0));
        const phase = (rec.phase || '').toLowerCase();
        if (phase === 'refine' || phase === 'refinement') {
          refineCostUsd = roundCost(refineCostUsd + itemTotal);
        } else if (phase === 'implement' || phase === 'implementation') {
          implementCostUsd = roundCost(implementCostUsd + itemTotal);
        } else if (phase === 'review') {
          reviewCostUsd = roundCost(reviewCostUsd + itemTotal);
        } else if (phase === 'rework') {
          reworkCostUsd = roundCost(reworkCostUsd + itemTotal);
        } else {
          otherCostUsd = roundCost(otherCostUsd + itemTotal);
        }
      }

      const totalCostUsd = roundCost(apiCostUsd + subSplitUsd);

      rollups.push({
        taskFile,
        milestone,
        projectId,
        inputTokens,
        outputTokens,
        cacheTokens,
        totalTokens: inputTokens + outputTokens,
        apiCostUsd,
        subSplitUsd,
        totalCostUsd,
        phases: {
          refineCostUsd,
          implementCostUsd,
          reviewCostUsd,
          reworkCostUsd,
          otherCostUsd,
        },
        recordCount: taskRecords.length,
      });
    }

    return rollups;
  }

  /**
   * Aggregates task rollups into milestone rollups.
   */
  aggregateMilestoneCosts(filter?: CostSummaryFilter): MilestoneCostRollup[] {
    const taskRollups = this.aggregateTaskCosts(filter);
    if (taskRollups.length === 0) return [];

    const milestoneMap = new Map<string, TaskCostRollup[]>();
    for (const task of taskRollups) {
      const key = task.milestone || 'unassigned';
      const existing = milestoneMap.get(key);
      if (existing) {
        existing.push(task);
      } else {
        milestoneMap.set(key, [task]);
      }
    }

    const rollups: MilestoneCostRollup[] = [];

    for (const [milestone, tasks] of milestoneMap.entries()) {
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheTokens = 0;
      let apiCostUsd = 0.0;
      let subSplitUsd = 0.0;
      let totalCostUsd = 0.0;
      const projectId = tasks[0]?.projectId ?? null;

      for (const t of tasks) {
        inputTokens += t.inputTokens;
        outputTokens += t.outputTokens;
        cacheTokens += t.cacheTokens;
        apiCostUsd = roundCost(apiCostUsd + t.apiCostUsd);
        subSplitUsd = roundCost(subSplitUsd + t.subSplitUsd);
        totalCostUsd = roundCost(totalCostUsd + t.totalCostUsd);
      }

      const taskCount = tasks.length;
      const averageCostPerTaskUsd = taskCount > 0 ? roundCost(totalCostUsd / taskCount) : 0.0;

      rollups.push({
        milestone,
        projectId,
        inputTokens,
        outputTokens,
        cacheTokens,
        totalTokens: inputTokens + outputTokens,
        apiCostUsd,
        subSplitUsd,
        totalCostUsd,
        taskCount,
        averageCostPerTaskUsd,
        tasks,
      });
    }

    return rollups;
  }

  /**
   * Aggregates milestone rollups into project rollups.
   */
  aggregateProjectCosts(filter?: CostSummaryFilter): ProjectCostRollup[] {
    const milestoneRollups = this.aggregateMilestoneCosts(filter);
    if (milestoneRollups.length === 0) return [];

    const projectMap = new Map<string, MilestoneCostRollup[]>();
    for (const ms of milestoneRollups) {
      const key = ms.projectId || 'default';
      const existing = projectMap.get(key);
      if (existing) {
        existing.push(ms);
      } else {
        projectMap.set(key, [ms]);
      }
    }

    const rollups: ProjectCostRollup[] = [];

    for (const [projectId, milestones] of projectMap.entries()) {
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheTokens = 0;
      let apiCostUsd = 0.0;
      let subSplitUsd = 0.0;
      let totalCostUsd = 0.0;
      let taskCount = 0;

      for (const ms of milestones) {
        inputTokens += ms.inputTokens;
        outputTokens += ms.outputTokens;
        cacheTokens += ms.cacheTokens;
        apiCostUsd = roundCost(apiCostUsd + ms.apiCostUsd);
        subSplitUsd = roundCost(subSplitUsd + ms.subSplitUsd);
        totalCostUsd = roundCost(totalCostUsd + ms.totalCostUsd);
        taskCount += ms.taskCount;
      }

      const averageCostPerTaskUsd = taskCount > 0 ? roundCost(totalCostUsd / taskCount) : 0.0;

      rollups.push({
        projectId,
        inputTokens,
        outputTokens,
        cacheTokens,
        totalTokens: inputTokens + outputTokens,
        apiCostUsd,
        subSplitUsd,
        totalCostUsd,
        taskCount,
        milestoneCount: milestones.length,
        averageCostPerTaskUsd,
        milestones,
      });
    }

    return rollups;
  }

  /**
   * Produces the full combined cost summary response.
   */
  getCombinedSummary(filter?: CostSummaryFilter): CombinedCostSummaryResponse {
    const tasks = this.aggregateTaskCosts(filter);
    const milestones = this.aggregateMilestoneCosts(filter);

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheTokens = 0;
    let totalApiCostUsd = 0.0;
    let totalSubSplitUsd = 0.0;
    let totalCostUsd = 0.0;

    for (const t of tasks) {
      totalInputTokens += t.inputTokens;
      totalOutputTokens += t.outputTokens;
      totalCacheTokens += t.cacheTokens;
      totalApiCostUsd = roundCost(totalApiCostUsd + t.apiCostUsd);
      totalSubSplitUsd = roundCost(totalSubSplitUsd + t.subSplitUsd);
      totalCostUsd = roundCost(totalCostUsd + t.totalCostUsd);
    }

    const totalTasks = tasks.length;
    const averageCostPerTaskUsd = totalTasks > 0 ? roundCost(totalCostUsd / totalTasks) : 0.0;

    const totals: CombinedCostTotals = {
      totalInputTokens,
      totalOutputTokens,
      totalCacheTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      totalApiCostUsd,
      totalSubSplitUsd,
      totalCostUsd,
      totalTasks,
      totalMilestones: milestones.length,
      averageCostPerTaskUsd,
    };

    return {
      filter,
      totals,
      milestones,
      tasks,
    };
  }
}
