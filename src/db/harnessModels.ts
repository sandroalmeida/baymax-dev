import type { Database as SqliteDatabase } from 'better-sqlite3';

export type HarnessModelSource = 'discovered' | 'registered';
export type ModelVerificationStatus = 'unverified' | 'verified' | 'failed';

export interface HarnessModelRecord {
  harness: string;
  model: string;
  displayName?: string;
  source: HarnessModelSource;
  /** Effort levels this model accepts, when its harness reports them per model. */
  efforts?: string[];
  verificationStatus: ModelVerificationStatus;
  verificationError?: string;
  verifiedAt?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** A discovered model its source no longer reports; kept because pipelines may still use it. */
  stale: boolean;
}

export interface DiscoveredModel {
  model: string;
  displayName?: string;
  efforts?: string[];
}

interface HarnessModelRow {
  harness: string;
  model: string;
  display_name: string | null;
  source: HarnessModelSource;
  efforts: string | null;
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
   * answer never marks anything stale. Registered models are never marked stale.
   */
  recordDiscovery(harness: string, models: DiscoveredModel[], complete: boolean): void {
    const upsert = this.db.prepare(
      `INSERT INTO harness_models (harness, model, display_name, source, efforts)
       VALUES (@harness, @model, @displayName, 'discovered', @efforts)
       ON CONFLICT(harness, model) DO UPDATE SET
         display_name = COALESCE(excluded.display_name, harness_models.display_name),
         efforts = COALESCE(excluded.efforts, harness_models.efforts),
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
        });
      }
      if (!complete) return;
      const reported = new Set(models.map((entry) => entry.model));
      const markStale = this.db.prepare(
        'UPDATE harness_models SET stale = 1 WHERE harness = ? AND model = ?',
      );
      for (const row of this.list(harness)) {
        if (row.source === 'discovered' && !reported.has(row.model))
          markStale.run(harness, row.model);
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
    const used = ['refine', 'implement', 'review', 'rework']
      .map(
        (stage) =>
          `SELECT TRIM(${stage}_harness) AS harness, TRIM(${stage}_model) AS model FROM pipelines`,
      )
      .join(' UNION ');
    this.db.exec(`
      INSERT OR IGNORE INTO harness_models (harness, model, source)
      SELECT harness, model, 'registered' FROM (${used})
      WHERE harness <> '' AND model <> '';
    `);
  }

  recordVerification(harness: string, model: string, passed: boolean, error?: string): void {
    this.db
      .prepare(
        `UPDATE harness_models SET verification_status = ?, verification_error = ?,
           verified_at = CURRENT_TIMESTAMP
         WHERE harness = ? AND model = ?`,
      )
      .run(passed ? 'verified' : 'failed', passed ? null : (error ?? null), harness, model);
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
