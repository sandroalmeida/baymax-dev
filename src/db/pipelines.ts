import crypto from 'node:crypto';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { PHASE_BUILTIN_SKILL, SKILL_PHASES } from '../types/phaseSkills.js';
import { browserEndpointProblem, sandboxProblem } from '../types/sandbox.js';
import { agyEffortProblem } from '../types/agy.js';
import type {
  CreatePipelineInput,
  PipelineRecord,
  PipelineRow,
  PipelineStageConfig,
  PipelineStageUpdate,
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
  if (
    config.parameters?.connection !== undefined &&
    (!['claude', 'claude-code'].includes(config.harness.toLowerCase()) ||
      typeof config.parameters.connection !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(config.parameters.connection))
  )
    throw new Error(`Pipeline stage "${stageName}" requires a valid Claude connection ID`);
  // Checked on the stage as it will be saved, so a harness change cannot keep the old harness's mode.
  const problem = sandboxProblem(config.harness, config.sandbox);
  if (problem) throw new Error(`Pipeline stage "${stageName}": ${problem}`);
  if (config.browserEndpoint) {
    const reason = browserEndpointProblem(stageName, config.harness, config.sandbox);
    if (reason) throw new Error(`Pipeline stage "${stageName}": ${reason}`);
  }
  if (config.harness.toLowerCase() === 'agy') {
    const effortProblem = agyEffortProblem(config.effort);
    if (effortProblem) throw new Error(`Pipeline stage "${stageName}": ${effortProblem}`);
  }
  if (config.skill !== undefined && (typeof config.skill !== 'string' || !config.skill.trim())) {
    throw new Error(`Pipeline stage "${stageName}" requires a skill`);
  }
}

const STAGE_NAMES = ['refine', 'implement', 'review', 'rework'] as const;

/** A stage after an edit: the given fields replace the saved ones, and a null sandbox clears it. */
function mergeStage(
  existing: PipelineStageConfig,
  update?: PipelineStageUpdate,
): PipelineStageConfig {
  const { sandbox, effort, ...rest } = update ?? {};
  const merged: PipelineStageConfig = { ...existing, ...rest };
  if (effort === null) delete merged.effort;
  else if (effort !== undefined) merged.effort = effort;
  if (sandbox === null) delete merged.sandbox;
  else if (sandbox !== undefined) merged.sandbox = sandbox;
  if (!merged.browserEndpoint) delete merged.browserEndpoint;
  return merged;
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
    ...(row.refine_sandbox ? { sandbox: row.refine_sandbox } : {}),
    skill: row.refine_skill || PHASE_BUILTIN_SKILL.refine,
    ...(overrides?.refine ? { parameters: overrides.refine } : {}),
  };

  const implement: PipelineStageConfig = {
    harness: row.implement_harness,
    model: row.implement_model,
    ...(row.implement_effort ? { effort: row.implement_effort } : {}),
    ...(row.implement_sandbox ? { sandbox: row.implement_sandbox } : {}),
    skill: row.implement_skill || PHASE_BUILTIN_SKILL.implement,
    ...(overrides?.implement ? { parameters: overrides.implement } : {}),
  };

  const review: PipelineStageConfig = {
    harness: row.review_harness,
    model: row.review_model,
    ...(row.review_effort ? { effort: row.review_effort } : {}),
    ...(row.review_sandbox ? { sandbox: row.review_sandbox } : {}),
    ...(row.review_browser_endpoint ? { browserEndpoint: true } : {}),
    skill: row.review_skill || PHASE_BUILTIN_SKILL.review,
    ...(overrides?.review ? { parameters: overrides.review } : {}),
  };

  const rework: PipelineStageConfig = {
    harness: row.rework_harness,
    model: row.rework_model,
    ...(row.rework_effort ? { effort: row.rework_effort } : {}),
    ...(row.rework_sandbox ? { sandbox: row.rework_sandbox } : {}),
    skill: row.rework_skill || PHASE_BUILTIN_SKILL.rework,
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

    for (const phase of STAGE_NAMES)
      validateStageConfig(phase, { ...input[phase], parameters: stageOverrides[phase] });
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
        this.writeStageSandboxes(id, input);
        this.writeReviewBrowserEndpoint(id, input);
        this.writeStageSkills(id, input);
      });
      transaction();
    } else {
      // The row and its sandbox columns are saved together or not at all.
      this.db.transaction(() => {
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
        this.writeStageSandboxes(id, input);
        this.writeReviewBrowserEndpoint(id, input);
        this.writeStageSkills(id, input);
      })();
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

    const mergedRefine = mergeStage(existing.refine, input.refine);
    const mergedImplement = mergeStage(existing.implement, input.implement);
    const mergedReview = mergeStage(existing.review, input.review);
    const mergedRework = mergeStage(existing.rework, input.rework);

    validateStageConfig('refine', mergedRefine);
    validateStageConfig('implement', mergedImplement);
    validateStageConfig('review', mergedReview);
    validateStageConfig('rework', mergedRework);
    const merged = {
      refine: mergedRefine,
      implement: mergedImplement,
      review: mergedReview,
      rework: mergedRework,
    };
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

    for (const phase of STAGE_NAMES)
      validateStageConfig(phase, { ...merged[phase], parameters: mergedOverrides[phase] });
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
        this.writeStageSandboxes(id, merged, existing);
        this.writeReviewBrowserEndpoint(id, merged, existing);
        this.writeStageSkills(id, merged, existing);
      });
      transaction();
    } else {
      // The row and its sandbox columns are saved together or not at all.
      this.db.transaction(() => {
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
        this.writeStageSandboxes(id, merged, existing);
        this.writeReviewBrowserEndpoint(id, merged, existing);
        this.writeStageSkills(id, merged, existing);
      })();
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

  /**
   * Writes each stage's sandbox. Nothing is written when no stage sets one (on create) or none
   * changed (on update), so a pipeline with no sandbox touches no column added by migration 014.
   */
  private writeStageSandboxes(
    id: string,
    stages: Record<(typeof STAGE_NAMES)[number], PipelineStageConfig>,
    previous?: Record<(typeof STAGE_NAMES)[number], PipelineStageConfig>,
  ): void {
    const changed = STAGE_NAMES.some(
      (name) => (stages[name].sandbox ?? null) !== (previous?.[name].sandbox ?? null),
    );
    if (!changed) return;
    this.db
      .prepare(
        `UPDATE pipelines SET refine_sandbox = ?, implement_sandbox = ?, review_sandbox = ?,
           rework_sandbox = ? WHERE id = ?`,
      )
      .run(...STAGE_NAMES.map((name) => stages[name].sandbox ?? null), id);
  }

  /**
   * Writes the review stage's browser endpoint. Nothing is written when it is off (on create) or
   * did not change (on update), so a pipeline that never uses it touches no column of migration 034.
   */
  private writeReviewBrowserEndpoint(
    id: string,
    stages: Pick<PipelineRecord, 'review'>,
    previous?: Pick<PipelineRecord, 'review'>,
  ): void {
    const enabled = stages.review.browserEndpoint === true;
    if (enabled === (previous?.review.browserEndpoint === true)) return;
    this.db
      .prepare('UPDATE pipelines SET review_browser_endpoint = ? WHERE id = ?')
      .run(enabled ? 1 : 0, id);
  }

  /**
   * Writes each stage's skill. A stage that names none runs its phase's built-in, which is the
   * column's default, so nothing is written when every stage runs its built-in (on create) or no
   * skill changed (on update).
   */
  private writeStageSkills(
    id: string,
    stages: Record<(typeof STAGE_NAMES)[number], PipelineStageConfig>,
    previous?: Record<(typeof STAGE_NAMES)[number], PipelineStageConfig>,
  ): void {
    const skill = (name: (typeof STAGE_NAMES)[number], stage: PipelineStageConfig) =>
      stage.skill?.trim() || PHASE_BUILTIN_SKILL[name];
    const changed = SKILL_PHASES.some(
      (name) =>
        skill(name, stages[name]) !==
        (previous ? skill(name, previous[name]) : PHASE_BUILTIN_SKILL[name]),
    );
    if (!changed) return;
    this.db
      .prepare(
        `UPDATE pipelines SET refine_skill = ?, implement_skill = ?, review_skill = ?,
           rework_skill = ? WHERE id = ?`,
      )
      .run(...SKILL_PHASES.map((name) => skill(name, stages[name])), id);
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
