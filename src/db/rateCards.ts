import type { Database as SqliteDatabase } from 'better-sqlite3';
import type { CreateRateCardInput, RateCardRecord, RateCardRow } from './types.js';

export function mapRateCardRow(row: RateCardRow): RateCardRecord {
  return {
    model: row.model,
    provider: row.provider,
    displayName: row.display_name,
    inputRatePerMillion: row.input_rate_per_million,
    outputRatePerMillion: row.output_rate_per_million,
    cacheReadRatePerMillion: row.cache_read_rate_per_million,
    cacheWriteRatePerMillion: row.cache_write_rate_per_million,
    isHomelab: Boolean(row.is_homelab),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class RateCardStore {
  constructor(private db: SqliteDatabase) {}

  getRateCard(model: string): RateCardRecord | null {
    if (!model) return null;

    // Exact match first
    const exact = this.db.prepare('SELECT * FROM rate_cards WHERE model = ?').get(model) as
      RateCardRow | undefined;
    if (exact) {
      return mapRateCardRow(exact);
    }

    // Case-insensitive fallback
    const caseInsensitive = this.db
      .prepare('SELECT * FROM rate_cards WHERE LOWER(model) = LOWER(?)')
      .get(model) as RateCardRow | undefined;
    if (caseInsensitive) {
      return mapRateCardRow(caseInsensitive);
    }

    // Prefix fallback (e.g. claude-3-5-sonnet -> claude-3-5-sonnet-20241022)
    const prefixMatch = this.db
      .prepare('SELECT * FROM rate_cards WHERE LOWER(model) LIKE LOWER(?) ORDER BY model ASC')
      .get(`${model}%`) as RateCardRow | undefined;
    if (prefixMatch) {
      return mapRateCardRow(prefixMatch);
    }

    return null;
  }

  getAllRateCards(): RateCardRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM rate_cards ORDER BY is_homelab ASC, provider ASC, model ASC')
      .all() as RateCardRow[];
    return rows.map(mapRateCardRow);
  }

  getHomeLabRateCards(): RateCardRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM rate_cards WHERE is_homelab = 1 ORDER BY model ASC')
      .all() as RateCardRow[];
    return rows.map(mapRateCardRow);
  }

  upsertRateCard(input: CreateRateCardInput): RateCardRecord {
    const isHomelabInt = input.isHomelab ? 1 : 0;
    const cacheRead = input.cacheReadRatePerMillion ?? 0.0;
    const cacheWrite = input.cacheWriteRatePerMillion ?? 0.0;

    const stmt = this.db.prepare(`
      INSERT INTO rate_cards (
        model,
        provider,
        display_name,
        input_rate_per_million,
        output_rate_per_million,
        cache_read_rate_per_million,
        cache_write_rate_per_million,
        is_homelab,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(model) DO UPDATE SET
        provider = excluded.provider,
        display_name = excluded.display_name,
        input_rate_per_million = excluded.input_rate_per_million,
        output_rate_per_million = excluded.output_rate_per_million,
        cache_read_rate_per_million = excluded.cache_read_rate_per_million,
        cache_write_rate_per_million = excluded.cache_write_rate_per_million,
        is_homelab = excluded.is_homelab,
        updated_at = CURRENT_TIMESTAMP
    `);

    stmt.run(
      input.model,
      input.provider,
      input.displayName,
      input.inputRatePerMillion,
      input.outputRatePerMillion,
      cacheRead,
      cacheWrite,
      isHomelabInt,
    );

    const record = this.getRateCard(input.model);
    if (!record) {
      throw new Error(`Failed to retrieve rate card for model: ${input.model}`);
    }
    return record;
  }

  deleteRateCard(model: string): boolean {
    const result = this.db.prepare('DELETE FROM rate_cards WHERE model = ?').run(model);
    return result.changes > 0;
  }

  count(): number {
    const result = this.db.prepare('SELECT COUNT(*) as count FROM rate_cards').get() as {
      count: number;
    };
    return result.count;
  }
}
