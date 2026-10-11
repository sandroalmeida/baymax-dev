import { createDatabaseManager } from '../db/connection.js';
import { CostLedgerStore } from '../db/costLedger.js';
import { RateCardStore } from '../db/rateCards.js';
import type { CostLedgerRecord, RateCardRecord } from '../db/types.js';
import type {
  CostCalculationResult,
  ParsedTokenUsage,
  RecordExecutionCostOptions,
  TaskCostUpdatedPayload,
} from './types.js';

/**
 * Rounds a USD cost to 6 decimal places ($0.000001 precision).
 */
export function roundCost(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0.0;
  return Number(value.toFixed(6));
}

/**
 * Calculates direct execution expenditure against an active rate card.
 * If home-lab model or rateCard has isHomelab=true, cost is strictly $0.00.
 */
export function calculateExecutionCost(
  tokens: ParsedTokenUsage,
  rateCard?: RateCardRecord | null,
  subSplitUsd: number = 0.0,
): CostCalculationResult {
  const isHomelab = Boolean(
    rateCard?.isHomelab ||
    (rateCard && rateCard.inputRatePerMillion === 0 && rateCard.outputRatePerMillion === 0) ||
    (tokens.harness === 'opencode' &&
      (rateCard?.model.includes('gemma') || rateCard?.model.includes('qwen'))),
  );

  if (isHomelab) {
    return {
      inputCostUsd: 0.0,
      outputCostUsd: 0.0,
      cacheReadCostUsd: 0.0,
      cacheWriteCostUsd: 0.0,
      apiCostUsd: 0.0,
      subSplitUsd: roundCost(subSplitUsd),
      totalCostUsd: roundCost(subSplitUsd),
      isEstimated: tokens.isEstimated,
      isHomelab: true,
      rateCardModel: rateCard?.model ?? 'homelab',
    };
  }

  const inputRate = rateCard?.inputRatePerMillion ?? 0.0;
  const outputRate = rateCard?.outputRatePerMillion ?? 0.0;
  const cacheReadRate = rateCard?.cacheReadRatePerMillion ?? 0.0;
  const cacheWriteRate = rateCard?.cacheWriteRatePerMillion ?? 0.0;

  const inputCostUsd = roundCost((tokens.inputTokens * inputRate) / 1_000_000);
  const outputCostUsd = roundCost((tokens.outputTokens * outputRate) / 1_000_000);
  const cacheReadCostUsd = roundCost((tokens.cacheReadTokens * cacheReadRate) / 1_000_000);
  const cacheWriteCostUsd = roundCost((tokens.cacheWriteTokens * cacheWriteRate) / 1_000_000);

  const apiCostUsd = roundCost(inputCostUsd + outputCostUsd + cacheReadCostUsd + cacheWriteCostUsd);
  const totalCostUsd = roundCost(apiCostUsd + subSplitUsd);

  return {
    inputCostUsd,
    outputCostUsd,
    cacheReadCostUsd,
    cacheWriteCostUsd,
    apiCostUsd,
    subSplitUsd: roundCost(subSplitUsd),
    totalCostUsd,
    isEstimated: tokens.isEstimated,
    isHomelab: false,
    rateCardModel: rateCard?.model ?? 'unknown',
  };
}

/**
 * Calculates execution cost and writes an audit entry into SQLite cost_ledger table.
 * Emits task:cost_updated telemetry over WebSocket multiplexer if available.
 */
export function recordExecutionCost(options: RecordExecutionCostOptions): {
  record: CostLedgerRecord;
  /** This call's pricing; null when the execution was already recorded (read `record` instead). */
  calculation: CostCalculationResult | null;
  /** False when this execution was already recorded; nothing new is written or broadcast. */
  created: boolean;
} {
  const db = options.db ?? createDatabaseManager().getDatabase();
  const rateCardStore = new RateCardStore(db);
  const costLedgerStore = new CostLedgerStore(db);

  // An execution already recorded keeps its stored row; nothing is priced, written or broadcast.
  const existing = options.executionId ? costLedgerStore.getById(options.executionId) : null;
  if (existing) return { record: existing, calculation: null, created: false };

  const rateCard = rateCardStore.getRateCard(options.model);
  const calculation = calculateExecutionCost(options.tokens, rateCard, options.subSplitUsd);
  if (options.billingMode === 'subscription') {
    calculation.inputCostUsd = 0;
    calculation.outputCostUsd = 0;
    calculation.cacheReadCostUsd = 0;
    calculation.cacheWriteCostUsd = 0;
    calculation.apiCostUsd = 0;
    calculation.totalCostUsd = calculation.subSplitUsd;
  } else if (options.billingMode === 'api' && options.reportedApiCostUsd !== undefined) {
    calculation.apiCostUsd = roundCost(options.reportedApiCostUsd);
    calculation.totalCostUsd = roundCost(calculation.apiCostUsd + calculation.subSplitUsd);
    calculation.isEstimated = true;
  }

  if (options.billingMode === 'api') calculation.isEstimated = true;

  const cacheTokens =
    (options.tokens.cacheReadTokens ?? 0) + (options.tokens.cacheWriteTokens ?? 0);

  const record = costLedgerStore.insert({
    id: options.executionId,
    taskFile: options.taskFile,
    milestone: options.milestone ?? null,
    projectId: options.projectId ?? null,
    phase: options.phase,
    harness: options.harness,
    model: options.model,
    inputTokens: options.tokens.inputTokens,
    outputTokens: options.tokens.outputTokens,
    cacheTokens,
    apiCostUsd: calculation.apiCostUsd,
    subSplitUsd: calculation.subSplitUsd,
    totalCostUsd: calculation.totalCostUsd,
    isEstimated: calculation.isEstimated,
  });

  const payload: TaskCostUpdatedPayload = {
    taskFile: record.taskFile,
    milestone: record.milestone,
    projectId: record.projectId,
    phase: record.phase,
    harness: record.harness,
    model: record.model,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheTokens: record.cacheTokens,
    apiCostUsd: record.apiCostUsd,
    subSplitUsd: record.subSplitUsd,
    totalCostUsd: record.totalCostUsd,
    recordedAt: record.recordedAt,
    isEstimated: record.isEstimated,
  };

  // Broadcast WebSocket frame if multiplexer provided
  if (options.multiplexer) {
    try {
      options.multiplexer.broadcast<TaskCostUpdatedPayload>({
        type: 'task:cost_updated' as any, // eslint-disable-line @typescript-eslint/no-explicit-any
        timestamp: new Date().toISOString(),
        taskId: options.taskFile,
        data: payload,
      });
    } catch {
      // Non-blocking broadcast error
    }
  }

  // Also call emitEvent if provided
  if (options.emitEvent) {
    try {
      options.emitEvent('task:cost_updated', payload);
    } catch {
      // Non-blocking event error
    }
  }

  return { record, calculation, created: true };
}
