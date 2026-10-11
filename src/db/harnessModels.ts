import { claudeModelKey } from '../types/claudeConnection.js';
import { PipelineStore } from './pipelines.js';
import type { Database as SqliteDatabase } from 'better-sqlite3';

export type HarnessModelSource = 'discovered' | 'registered';
export type ModelVerificationStatus = 'unverified' | 'verified' | 'failed';

export interface ModelCapabilities {
  resolvedModel?: string;
  upgradeTarget?: string;
  hidden?: boolean;
  subscriptionBinding?: { revision: string; accountFingerprint: string };
  claudeRoute?: { connectionId: string; apiModel: string; revision: string; workspaceId?: string };
  lifecycle?: string;
  retiredAt?: string;
  retiresAt?: string;
  deprecatedAt?: string;
  nativeCapabilities?: Record<string, unknown>;
  provider: string;
  localRoute?: { serverId: string; endpointUrl: string; apiModel: string };
  family?: string;
  releaseDate?: string;
  toolCall?: boolean;
  contextLimit?: number;
  outputLimit?: number;
  /** Base prices per million tokens; the original provider may also have tiered pricing. */
  prices?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

export interface HarnessModelRecord {
  harness: string;
  model: string;
  displayName?: string;
  source: HarnessModelSource;
  /** Effort levels this model accepts, when its harness reports them per model. */
  efforts?: string[];
  capabilities?: ModelCapabilities;
  /** Null means the CLI default, and is meaningful only with a verification result. */
  verifiedEffort?: string | null;
  verificationStatus: ModelVerificationStatus;
  verificationError?: string;
  verifiedAt?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** A model its authoritative source no longer reports; retained for saved pipelines/history. */
  stale: boolean;
}

export interface DiscoveredModel {
  model: string;
  displayName?: string;
  efforts?: string[];
  capabilities?: ModelCapabilities;
}

interface HarnessModelRow {
  harness: string;
  model: string;
  display_name: string | null;
  source: HarnessModelSource;
  efforts: string | null;
  capabilities: string | null;
  verified_effort: string | null;
  verification_status: ModelVerificationStatus;
  verification_error: string | null;
  verified_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  stale: number;
}

function mapRow(row: HarnessModelRow): HarnessModelRecord {
  return {
    harness: row.harness,
    model: row.model,
    ...(row.display_name ? { displayName: row.display_name } : {}),
    source: row.source,
    ...(row.efforts ? { efforts: JSON.parse(row.efforts) as string[] } : {}),
    ...(row.capabilities
      ? { capabilities: JSON.parse(row.capabilities) as ModelCapabilities }
      : {}),
    ...(row.verification_status === 'unverified' ? {} : { verifiedEffort: row.verified_effort }),
    verificationStatus: row.verification_status,
    ...(row.verification_error ? { verificationError: row.verification_error } : {}),
    ...(row.verified_at ? { verifiedAt: row.verified_at } : {}),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    stale: Boolean(row.stale),
  };
}

const HARNESS_EFFORTS_KEY = 'model_catalog.harness_efforts';

/** The global model catalog, per harness. */
export class HarnessModelStore {
  constructor(private readonly db: SqliteDatabase) {}

  list(harness?: string): HarnessModelRecord[] {
    const rows = (
      harness
        ? this.db
            .prepare('SELECT * FROM harness_models WHERE harness = ? ORDER BY model')
            .all(harness)
        : this.db.prepare('SELECT * FROM harness_models ORDER BY harness, model').all()
    ) as HarnessModelRow[];
    return rows.map(mapRow);
  }

  get(harness: string, model: string): HarnessModelRecord | null {
    const row = this.db
      .prepare('SELECT * FROM harness_models WHERE harness = ? AND model = ?')
      .get(harness, model) as HarnessModelRow | undefined;
    return row ? mapRow(row) : null;
  }

  /**
   * Records what a source reported for a harness. When the source answered completely
   * (`complete`), discovered models it no longer reports are marked stale; a partial or failed
   * answer never marks anything stale. OpenCode's exhaustive provider listing also marks
   * missing registered provider/model IDs stale, retaining their registration and test history.
   * A scoped home-lab server listing owns registered IDs in that scope too.
   * Other registered models, including bare local OpenCode IDs, keep their existing policy.
   */
  recordDiscovery(
    harness: string,
    models: DiscoveredModel[],
    complete: boolean,
    modelPrefix?: string,
    subscriptionOnly = false,
  ): void {
    const metadataChanged = `excluded.capabilities IS NOT NULL AND
      (excluded.capabilities IS NOT harness_models.capabilities OR excluded.efforts IS NOT harness_models.efforts)`;
    const upsert = this.db.prepare(
      `INSERT INTO harness_models (harness, model, display_name, source, efforts, capabilities)
       VALUES (@harness, @model, @displayName, 'discovered', @efforts, @capabilities)
       ON CONFLICT(harness, model) DO UPDATE SET
         display_name = COALESCE(excluded.display_name, harness_models.display_name),
         efforts = CASE WHEN excluded.capabilities IS NOT NULL THEN excluded.efforts ELSE COALESCE(excluded.efforts, harness_models.efforts) END,
         verification_status = CASE WHEN ${metadataChanged}
           THEN 'unverified' ELSE harness_models.verification_status END,
         verification_error = CASE WHEN ${metadataChanged} THEN NULL ELSE harness_models.verification_error END,
         verified_at = CASE WHEN ${metadataChanged} THEN NULL ELSE harness_models.verified_at END,
         verified_effort = CASE WHEN ${metadataChanged} THEN NULL ELSE harness_models.verified_effort END,
         capabilities = COALESCE(excluded.capabilities, harness_models.capabilities),
         last_seen_at = CURRENT_TIMESTAMP,
         stale = 0`,
    );
    this.db.transaction(() => {
      for (const entry of models) {
        upsert.run({
          harness,
          model: entry.model,
          displayName: entry.displayName ?? null,
          efforts: entry.efforts ? JSON.stringify(entry.efforts) : null,
          capabilities: entry.capabilities ? JSON.stringify(entry.capabilities) : null,
        });
      }
      if (!complete) return;
      const reported = new Set(models.map((entry) => entry.model));
      const markStale = this.db.prepare(
        'UPDATE harness_models SET stale = 1 WHERE harness = ? AND model = ?',
      );
      for (const row of this.list(harness)) {
        if (subscriptionOnly && (row.capabilities?.claudeRoute || row.model.startsWith('claude:')))
          continue;
        if (modelPrefix && !row.model.startsWith(modelPrefix)) continue;
        const authoritative =
          row.source === 'discovered' ||
          (harness === 'homelab' && modelPrefix !== undefined) ||
          (harness === 'claude' && modelPrefix !== undefined) ||
          (harness === 'opencode' && /^[a-z0-9][a-z0-9._-]*\/[^\s]+$/i.test(row.model));
        if (authoritative && !reported.has(row.model)) markStale.run(harness, row.model);
      }
    })();
  }

  /** Adds a model the user names; an existing row (discovered or registered) is kept. */
  register(harness: string, model: string): HarnessModelRecord {
    this.ensureRegistered(harness, model);
    return this.get(harness, model)!;
  }

  /** Makes sure a model a pipeline names is in the catalog, as registered and unverified. */
  ensureRegistered(harness: string, model: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO harness_models (harness, model, source) VALUES (?, ?, 'registered')`,
      )
      .run(harness, model);
  }

  /** Registers every model any pipeline stage names (archived pipelines included). */
  registerPipelineModels(): void {
    for (const pipeline of new PipelineStore(this.db).listPipelines({ includeArchived: true })) {
      for (const phase of ['refine', 'implement', 'review', 'rework'] as const) {
        const stage = pipeline[phase];
        const harness = stage.harness.trim();
        const model = stage.model.trim();
        if (!harness || !model) continue;
        const connection = String(stage.parameters?.connection ?? 'subscription');
        const claude = ['claude', 'claude-code'].includes(harness.toLowerCase());
        this.ensureRegistered(
          claude && connection !== 'subscription' ? 'claude' : harness,
          claude ? claudeModelKey(connection, model) : model,
        );
      }
    }
  }

  recordVerification(
    harness: string,
    model: string,
    passed: boolean,
    error?: string,
    effort?: string,
  ): void {
    this.db
      .prepare(
        `UPDATE harness_models SET verification_status = ?, verification_error = ?,
           verified_at = CURRENT_TIMESTAMP, verified_effort = ?
         WHERE harness = ? AND model = ?`,
      )
      .run(
        passed ? 'verified' : 'failed',
        passed ? null : (error ?? null),
        effort ?? null,
        harness,
        model,
      );
  }

  /** Effort levels each harness accepts regardless of model (e.g. from its `--help`). */
  harnessEfforts(): Record<string, string[]> {
    const row = this.db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .get(HARNESS_EFFORTS_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Record<string, string[]>) : {};
  }

  setHarnessEfforts(harness: string, efforts: string[]): void {
    const next = { ...this.harnessEfforts(), [harness]: efforts };
    this.db
      .prepare(
        `INSERT INTO app_config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      )
      .run(HARNESS_EFFORTS_KEY, JSON.stringify(next));
  }
}
