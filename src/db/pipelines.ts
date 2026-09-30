import crypto from 'node:crypto';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import type {
  CreatePipelineInput,
  PipelineRecord,
  PipelineRow,
  PipelineStageConfig,
  UpdatePipelineInput,
} from './types.js';

/** Review rounds a pipeline allows when none is given (the drain's historical limit). */
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

export function validateMaxReviewRounds(value: unknown): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('Pipeline maxReviewRounds must be an integer of at least 1');
  }
}

export function validateStageConfig(stageName: string, config: PipelineStageConfig): void {
  if (!config) {
    throw new Error(`Pipeline stage configuration for "${stageName}" is required`);
  }
  if (typeof config.harness !== 'string' || config.harness.trim().length === 0) {
    throw new Error(`Pipeline stage "${stageName}" requires a valid harness string`);
  }
  if (typeof config.model !== 'string' || config.model.trim().length === 0) {
    throw new Error(`Pipeline stage "${stageName}" requires a valid model string`);
  }
}

function parseStageOverrides(
  raw: string | null,
): Record<string, Record<string, unknown>> | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function mapRowToPipeline(row: PipelineRow): PipelineRecord {
  const overrides = parseStageOverrides(row.stage_overrides);

  const refine: PipelineStageConfig = {
    harness: row.refine_harness,
    model: row.refine_model,
    ...(row.refine_effort ? { effort: row.refine_effort } : {}),
    ...(overrides?.refine ? { parameters: overrides.refine } : {}),
  };

  const implement: PipelineStageConfig = {
    harness: row.implement_harness,
    model: row.implement_model,
    ...(row.implement_effort ? { effort: row.implement_effort } : {}),
    ...(overrides?.implement ? { parameters: overrides.implement } : {}),
  };

  const review: PipelineStageConfig = {
    harness: row.review_harness,
    model: row.review_model,
    ...(row.review_effort ? { effort: row.review_effort } : {}),
    ...(overrides?.review ? { parameters: overrides.review } : {}),
  };

  const rework: PipelineStageConfig = {
    harness: row.rework_harness,
    model: row.rework_model,
    ...(row.rework_effort ? { effort: row.rework_effort } : {}),
    ...(overrides?.rework ? { parameters: overrides.rework } : {}),
  };

  return {
    id: row.id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    refine,
    implement,
    review,
    rework,
    ...(overrides ? { stageOverrides: overrides } : {}),
    maxReviewRounds: row.max_review_rounds,
    isDefault: Boolean(row.is_default),
    isBuiltin: Boolean(row.is_builtin),
    ...(row.seed_key ? { seedKey: row.seed_key } : {}),
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PipelineStore {
  private db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  createPipeline(input: CreatePipelineInput): PipelineRecord {
    if (!input || typeof input.name !== 'string' || input.name.trim().length === 0) {
      throw new Error('Pipeline name is required and cannot be empty');
    }

    const trimmedName = input.name.trim();
    const existing = this.getPipelineByName(trimmedName);
    if (existing) {
      throw new Error(
        `Pipeline preset already exists with name: "${trimmedName}" (id: ${existing.id})`,
      );
    }

    validateStageConfig('refine', input.refine);
    validateStageConfig('implement', input.implement);
    validateStageConfig('review', input.review);
    validateStageConfig('rework', input.rework);
    const maxReviewRounds = input.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    validateMaxReviewRounds(maxReviewRounds);

    // Combine any top-level stageOverrides with individual stage parameters
    const stageOverrides: Record<string, Record<string, unknown>> = {
      ...(input.stageOverrides || {}),
    };
    if (input.refine.parameters) stageOverrides.refine = input.refine.parameters;
    if (input.implement.parameters) stageOverrides.implement = input.implement.parameters;
    if (input.review.parameters) stageOverrides.review = input.review.parameters;
    if (input.rework.parameters) stageOverrides.rework = input.rework.parameters;

    const hasOverrides = Object.keys(stageOverrides).length > 0;
    const stageOverridesJson = hasOverrides ? JSON.stringify(stageOverrides) : null;

    const id = crypto.randomUUID();
    const isDefault = Boolean(input.isDefault);
    const isBuiltin = Boolean(input.isBuiltin);
    // Only a built-in carries a seed identity; a user preset copied from a seed must not.
    const seedKey = isBuiltin ? (input.seedKey ?? null) : null;

    const insertStmt = this.db.prepare<
      [
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string | null,
        number,
        number,
        number,
        string | null,
      ]
    >(`
      INSERT INTO pipelines (
        id, name, description,
        refine_harness, refine_model, refine_effort,
        implement_harness, implement_model, implement_effort,
        review_harness, review_model, review_effort,
        rework_harness, rework_model, rework_effort,
        stage_overrides, is_default, is_builtin, max_review_rounds, seed_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    if (isDefault) {
      const transaction = this.db.transaction(() => {
        this.db.prepare('UPDATE pipelines SET is_default = 0').run();
        insertStmt.run(
          id,
          trimmedName,
          input.description ? input.description.trim() : null,
          input.refine.harness.trim(),
          input.refine.model.trim(),
          input.refine.effort || null,
          input.implement.harness.trim(),
          input.implement.model.trim(),
          input.implement.effort || null,
          input.review.harness.trim(),
          input.review.model.trim(),
          input.review.effort || null,
          input.rework.harness.trim(),
          input.rework.model.trim(),
          input.rework.effort || null,
          stageOverridesJson,
          1,
          isBuiltin ? 1 : 0,
          maxReviewRounds,
          seedKey,
        );
      });
      transaction();
    } else {
      insertStmt.run(
        id,
        trimmedName,
        input.description ? input.description.trim() : null,
        input.refine.harness.trim(),
        input.refine.model.trim(),
        input.refine.effort || null,
        input.implement.harness.trim(),
        input.implement.model.trim(),
        input.implement.effort || null,
        input.review.harness.trim(),
        input.review.model.trim(),
        input.review.effort || null,
        input.rework.harness.trim(),
        input.rework.model.trim(),
        input.rework.effort || null,
        stageOverridesJson,
        0,
        isBuiltin ? 1 : 0,
        maxReviewRounds,
        seedKey,
      );
    }

    const created = this.getPipeline(id);
    if (!created) {
      throw new Error(`Failed to retrieve newly created pipeline preset ${id}`);
    }
    return created;
  }

  getPipeline(id: string): PipelineRecord | null {
    const row = this.db
      .prepare<[string], PipelineRow>('SELECT * FROM pipelines WHERE id = ?')
      .get(id);
    return row ? mapRowToPipeline(row) : null;
  }

  getPipelineByName(name: string): PipelineRecord | null {
    const row = this.db
      .prepare<[string], PipelineRow>('SELECT * FROM pipelines WHERE name = ?')
      .get(name);
    return row ? mapRowToPipeline(row) : null;
  }

  getPipelineBySeedKey(seedKey: string): PipelineRecord | null {
    const row = this.db
      .prepare<[string], PipelineRow>('SELECT * FROM pipelines WHERE seed_key = ?')
      .get(seedKey);
    return row ? mapRowToPipeline(row) : null;
  }

  getDefaultPipeline(): PipelineRecord | null {
    const row = this.db
      .prepare<[], PipelineRow>('SELECT * FROM pipelines WHERE is_default = 1 LIMIT 1')
      .get();
    return row ? mapRowToPipeline(row) : null;
  }

  setDefaultPipeline(id: string): PipelineRecord {
    const existing = this.getPipeline(id);
    if (!existing) {
      throw new Error(`Cannot set default pipeline: preset not found with id "${id}"`);
    }
    if (existing.archivedAt) {
      throw new Error(`Cannot set archived pipeline "${existing.name}" as the default`);
    }

    const transaction = this.db.transaction(() => {
      this.db.prepare('UPDATE pipelines SET is_default = 0').run();
      this.db
        .prepare('UPDATE pipelines SET is_default = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(id);
    });
    transaction();

    const updated = this.getPipeline(id);
    if (!updated) {
      throw new Error(`Failed to fetch updated pipeline ${id}`);
    }
    return updated;
  }

  /** Lists active pipelines; archived ones only when `includeArchived` is set. */
  listPipelines(options?: { includeArchived?: boolean }): PipelineRecord[] {
    const where = options?.includeArchived ? '' : 'WHERE archived_at IS NULL ';
    const rows = this.db
      .prepare<[], PipelineRow>(
        `SELECT * FROM pipelines ${where}ORDER BY is_default DESC, is_builtin DESC, name ASC`,
      )
      .all();
    return rows.map(mapRowToPipeline);
  }

  updatePipeline(id: string, input: UpdatePipelineInput): PipelineRecord {
    const existing = this.getPipeline(id);
    if (!existing) {
      throw new Error(`Cannot update pipeline: preset not found with id "${id}"`);
    }

    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || input.name.trim().length === 0) {
        throw new Error('Pipeline name cannot be empty');
      }
      const trimmed = input.name.trim();
      const duplicate = this.getPipelineByName(trimmed);
      if (duplicate && duplicate.id !== id) {
        throw new Error(`Pipeline with name "${trimmed}" already exists (id: ${duplicate.id})`);
      }
    }

    const mergedRefine: PipelineStageConfig = {
      ...existing.refine,
      ...(input.refine || {}),
    };
    const mergedImplement: PipelineStageConfig = {
      ...existing.implement,
      ...(input.implement || {}),
    };
    const mergedReview: PipelineStageConfig = {
      ...existing.review,
      ...(input.review || {}),
    };
    const mergedRework: PipelineStageConfig = {
      ...existing.rework,
      ...(input.rework || {}),
    };

    validateStageConfig('refine', mergedRefine);
    validateStageConfig('implement', mergedImplement);
    validateStageConfig('review', mergedReview);
    validateStageConfig('rework', mergedRework);
    const maxReviewRounds = input.maxReviewRounds ?? existing.maxReviewRounds;
    validateMaxReviewRounds(maxReviewRounds);

    const mergedOverrides: Record<string, Record<string, unknown>> = {
      ...(existing.stageOverrides || {}),
      ...(input.stageOverrides || {}),
    };
    if (input.refine?.parameters) mergedOverrides.refine = input.refine.parameters;
    if (input.implement?.parameters) mergedOverrides.implement = input.implement.parameters;
    if (input.review?.parameters) mergedOverrides.review = input.review.parameters;
    if (input.rework?.parameters) mergedOverrides.rework = input.rework.parameters;

    const hasOverrides = Object.keys(mergedOverrides).length > 0;
    const stageOverridesJson = hasOverrides ? JSON.stringify(mergedOverrides) : null;

    const name = input.name !== undefined ? input.name.trim() : existing.name;
    const description =
      input.description !== undefined
        ? input.description
          ? input.description.trim()
          : null
        : existing.description || null;

    const isDefaultProvided = input.isDefault !== undefined;
    const newIsDefault = isDefaultProvided ? Boolean(input.isDefault) : existing.isDefault;
    if (newIsDefault && existing.archivedAt) {
      throw new Error(`Cannot set archived pipeline "${existing.name}" as the default`);
    }

    const updateStmt = this.db.prepare<
      [
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string | null,
        number,
        number,
        string,
      ]
    >(`
      UPDATE pipelines SET
        name = ?,
        description = ?,
        refine_harness = ?,
        refine_model = ?,
        refine_effort = ?,
        implement_harness = ?,
        implement_model = ?,
        implement_effort = ?,
        review_harness = ?,
        review_model = ?,
        review_effort = ?,
        rework_harness = ?,
        rework_model = ?,
        rework_effort = ?,
        stage_overrides = ?,
        is_default = ?,
        max_review_rounds = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);

    if (newIsDefault && !existing.isDefault) {
      const transaction = this.db.transaction(() => {
        this.db.prepare('UPDATE pipelines SET is_default = 0').run();
        updateStmt.run(
          name,
          description,
          mergedRefine.harness.trim(),
          mergedRefine.model.trim(),
          mergedRefine.effort || null,
          mergedImplement.harness.trim(),
          mergedImplement.model.trim(),
          mergedImplement.effort || null,
          mergedReview.harness.trim(),
          mergedReview.model.trim(),
          mergedReview.effort || null,
          mergedRework.harness.trim(),
          mergedRework.model.trim(),
          mergedRework.effort || null,
          stageOverridesJson,
          1,
          maxReviewRounds,
          id,
        );
      });
      transaction();
    } else {
      updateStmt.run(
        name,
        description,
        mergedRefine.harness.trim(),
        mergedRefine.model.trim(),
        mergedRefine.effort || null,
        mergedImplement.harness.trim(),
        mergedImplement.model.trim(),
        mergedImplement.effort || null,
        mergedReview.harness.trim(),
        mergedReview.model.trim(),
        mergedReview.effort || null,
        mergedRework.harness.trim(),
        mergedRework.model.trim(),
        mergedRework.effort || null,
        stageOverridesJson,
        newIsDefault ? 1 : 0,
        maxReviewRounds,
        id,
      );
    }

    const updated = this.getPipeline(id);
    if (!updated) {
      throw new Error(`Failed to retrieve updated pipeline preset ${id}`);
    }
    return updated;
  }

  /**
   * Archives a pipeline. There is no hard delete: queue items, runs and snapshots may still
   * reference it. The default must be moved to another pipeline first.
   */
  archivePipeline(id: string): PipelineRecord {
    const existing = this.getPipeline(id);
    if (!existing) {
      throw new Error(`Cannot archive pipeline: preset not found with id "${id}"`);
    }
    if (existing.isDefault) {
      throw new Error(
        `Cannot archive the default pipeline "${existing.name}"; set another default first`,
      );
    }
    if (!existing.archivedAt) {
      this.db
        .prepare(
          'UPDATE pipelines SET archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        )
        .run(id);
    }
    return this.getPipeline(id) as PipelineRecord;
  }

  unarchivePipeline(id: string): PipelineRecord {
    const existing = this.getPipeline(id);
    if (!existing) {
      throw new Error(`Cannot restore pipeline: preset not found with id "${id}"`);
    }
    if (existing.archivedAt) {
      this.db
        .prepare(
          'UPDATE pipelines SET archived_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        )
        .run(id);
    }
    return this.getPipeline(id) as PipelineRecord;
  }

  clonePipeline(id: string, newName?: string): PipelineRecord {
    const existing = this.getPipeline(id);
    if (!existing) {
      throw new Error(`Cannot clone pipeline: preset not found with id "${id}"`);
    }

    let targetName: string;
    if (newName && newName.trim().length > 0) {
      targetName = newName.trim();
    } else {
      let candidate = `${existing.name} (Copy)`;
      let counter = 2;
      while (this.getPipelineByName(candidate)) {
        candidate = `${existing.name} (Copy ${counter})`;
        counter++;
      }
      targetName = candidate;
    }

    return this.createPipeline({
      name: targetName,
      description: existing.description,
      refine: existing.refine,
      implement: existing.implement,
      review: existing.review,
      rework: existing.rework,
      stageOverrides: existing.stageOverrides,
      maxReviewRounds: existing.maxReviewRounds,
      isDefault: false,
      isBuiltin: false,
    });
  }
}
