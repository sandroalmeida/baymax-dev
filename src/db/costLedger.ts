import crypto from 'node:crypto';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import type { CostLedgerRecord, CostLedgerRow, CreateCostLedgerInput } from './types.js';

export function mapCostLedgerRow(row: CostLedgerRow): CostLedgerRecord {
  return {
    id: row.id,
    taskFile: row.task_file,
    milestone: row.milestone,
    projectId: row.project_id,
    phase: row.phase,
    harness: row.harness,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheTokens: row.cache_tokens,
    apiCostUsd: row.api_cost_usd,
    subSplitUsd: row.sub_split_usd,
    totalCostUsd: row.total_cost_usd,
    recordedAt: row.recorded_at,
    isEstimated: row.is_estimated === null ? null : row.is_estimated === 1,
  };
}

export interface CostLedgerFilter {
  taskFile?: string;
  projectId?: string;
  milestone?: string;
  phase?: string;
  harness?: string;
  model?: string;
}

export interface CostLedgerSummary {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheTokens: number;
  totalTokens: number;
  totalApiCostUsd: number;
  totalSubSplitUsd: number;
  totalCostUsd: number;
  count: number;
}

export class CostLedgerStore {
  constructor(private db: SqliteDatabase) {}

  insert(input: CreateCostLedgerInput): CostLedgerRecord {
    const id = input.id ?? crypto.randomUUID();
    // An ID names one execution: writing it again (a retried write, a replay) keeps the first row.
    if (input.id) {
      const existing = this.getById(input.id);
      if (existing) return existing;
    }
    const inputTokens = input.inputTokens ?? 0;
    const outputTokens = input.outputTokens ?? 0;
    const cacheTokens = input.cacheTokens ?? 0;
    const apiCostUsd = input.apiCostUsd ?? 0.0;
    const subSplitUsd = input.subSplitUsd ?? 0.0;
    const totalCostUsd = input.totalCostUsd ?? apiCostUsd + subSplitUsd;

    let validProjectId: string | null = input.projectId ?? null;
    if (validProjectId) {
      const exists = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(validProjectId);
      if (!exists) {
        validProjectId = null;
      }
    }

    const stmt = this.db.prepare(`
      INSERT INTO cost_ledger (
        id, task_file, milestone, project_id, phase, harness, model,
        input_tokens, output_tokens, cache_tokens,
        api_cost_usd, sub_split_usd, total_cost_usd, is_estimated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      input.taskFile,
      input.milestone ?? null,
      validProjectId,
      input.phase,
      input.harness,
      input.model,
      inputTokens,
      outputTokens,
      cacheTokens,
      apiCostUsd,
      subSplitUsd,
      totalCostUsd,
      input.isEstimated === undefined || input.isEstimated === null
        ? null
        : input.isEstimated
          ? 1
          : 0,
    );

    const row = this.db.prepare('SELECT * FROM cost_ledger WHERE id = ?').get(id) as CostLedgerRow;
    return mapCostLedgerRow(row);
  }

  getById(id: string): CostLedgerRecord | null {
    const row = this.db.prepare('SELECT * FROM cost_ledger WHERE id = ?').get(id) as
      CostLedgerRow | undefined;
    return row ? mapCostLedgerRow(row) : null;
  }

  getByTaskFile(taskFile: string): CostLedgerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cost_ledger WHERE task_file = ? ORDER BY recorded_at ASC')
      .all(taskFile) as CostLedgerRow[];
    return rows.map(mapCostLedgerRow);
  }

  getByProject(projectId: string): CostLedgerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cost_ledger WHERE project_id = ? ORDER BY recorded_at ASC')
      .all(projectId) as CostLedgerRow[];
    return rows.map(mapCostLedgerRow);
  }

  getByMilestone(milestone: string): CostLedgerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cost_ledger WHERE milestone = ? ORDER BY recorded_at ASC')
      .all(milestone) as CostLedgerRow[];
    return rows.map(mapCostLedgerRow);
  }

  getAll(): CostLedgerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cost_ledger ORDER BY recorded_at ASC')
      .all() as CostLedgerRow[];
    return rows.map(mapCostLedgerRow);
  }

  getSummary(filter?: CostLedgerFilter): CostLedgerSummary {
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

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `
      SELECT
        COALESCE(SUM(input_tokens), 0) as total_input_tokens,
        COALESCE(SUM(output_tokens), 0) as total_output_tokens,
        COALESCE(SUM(cache_tokens), 0) as total_cache_tokens,
        COALESCE(SUM(api_cost_usd), 0.0) as total_api_cost_usd,
        COALESCE(SUM(sub_split_usd), 0.0) as total_sub_split_usd,
        COALESCE(SUM(total_cost_usd), 0.0) as total_cost_usd,
        COUNT(*) as count
      FROM cost_ledger
      ${whereClause}
    `;

    const row = this.db.prepare(query).get(...params) as {
      total_input_tokens: number;
      total_output_tokens: number;
      total_cache_tokens: number;
      total_api_cost_usd: number;
      total_sub_split_usd: number;
      total_cost_usd: number;
      count: number;
    };

    return {
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      totalCacheTokens: row.total_cache_tokens,
      totalTokens: row.total_input_tokens + row.total_output_tokens,
      totalApiCostUsd: Number(row.total_api_cost_usd.toFixed(6)),
      totalSubSplitUsd: Number(row.total_sub_split_usd.toFixed(6)),
      totalCostUsd: Number(row.total_cost_usd.toFixed(6)),
      count: row.count,
    };
  }
}
