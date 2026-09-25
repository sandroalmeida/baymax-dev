import type { Database as SqliteDatabase } from 'better-sqlite3';
import type {
  CreateDeveloperSubscriptionInput,
  DeveloperSubscriptionRecord,
  DeveloperSubscriptionRow,
  UpdateDeveloperSubscriptionInput,
} from './types.js';

export function mapDeveloperSubscriptionRow(
  row: DeveloperSubscriptionRow,
): DeveloperSubscriptionRecord {
  let harnesses: string[] = [];
  try {
    const parsed = JSON.parse(row.harnesses);
    if (Array.isArray(parsed)) {
      harnesses = parsed.map(String);
    }
  } catch {
    harnesses = [];
  }

  return {
    id: row.id,
    name: row.name,
    monthlyFeeCents: row.monthly_fee_cents,
    currency: row.currency,
    harnesses,
    renewalDay: row.renewal_day,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SubscriptionStore {
  constructor(private db: SqliteDatabase) {}

  getById(id: string): DeveloperSubscriptionRecord | null {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM developer_subscriptions WHERE id = ?').get(id) as
      DeveloperSubscriptionRow | undefined;
    return row ? mapDeveloperSubscriptionRow(row) : null;
  }

  getAll(): DeveloperSubscriptionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM developer_subscriptions ORDER BY is_active DESC, name ASC')
      .all() as DeveloperSubscriptionRow[];
    return rows.map(mapDeveloperSubscriptionRow);
  }

  getActive(): DeveloperSubscriptionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM developer_subscriptions WHERE is_active = 1 ORDER BY name ASC')
      .all() as DeveloperSubscriptionRow[];
    return rows.map(mapDeveloperSubscriptionRow);
  }

  create(input: CreateDeveloperSubscriptionInput): DeveloperSubscriptionRecord {
    if (!input.id || typeof input.id !== 'string') {
      throw new Error('Subscription id is required and must be a non-empty string');
    }
    if (!input.name || typeof input.name !== 'string') {
      throw new Error('Subscription name is required and must be a non-empty string');
    }

    const feeCents = Math.max(0, Math.round(input.monthlyFeeCents ?? 0));
    const currency = input.currency ?? 'USD';
    const harnessesJson = JSON.stringify(input.harnesses ?? []);
    const renewalDay = Math.max(1, Math.min(31, Math.round(input.renewalDay ?? 1)));
    const isActive = input.isActive !== false ? 1 : 0;

    const stmt = this.db.prepare(`
      INSERT INTO developer_subscriptions (
        id,
        name,
        monthly_fee_cents,
        currency,
        harnesses,
        renewal_day,
        is_active,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `);

    stmt.run(input.id, input.name, feeCents, currency, harnessesJson, renewalDay, isActive);

    const created = this.getById(input.id);
    if (!created) {
      throw new Error(`Failed to retrieve newly created subscription with id: ${input.id}`);
    }
    return created;
  }

  update(id: string, input: UpdateDeveloperSubscriptionInput): DeveloperSubscriptionRecord | null {
    if (!id) return null;
    const existing = this.getById(id);
    if (!existing) return null;

    const updates: string[] = [];
    const params: unknown[] = [];

    if (input.name !== undefined) {
      updates.push('name = ?');
      params.push(input.name);
    }

    if (input.monthlyFeeCents !== undefined) {
      updates.push('monthly_fee_cents = ?');
      params.push(Math.max(0, Math.round(input.monthlyFeeCents)));
    }

    if (input.currency !== undefined) {
      updates.push('currency = ?');
      params.push(input.currency);
    }

    if (input.harnesses !== undefined) {
      updates.push('harnesses = ?');
      params.push(JSON.stringify(input.harnesses));
    }

    if (input.renewalDay !== undefined) {
      updates.push('renewal_day = ?');
      params.push(Math.max(1, Math.min(31, Math.round(input.renewalDay))));
    }

    if (input.isActive !== undefined) {
      updates.push('is_active = ?');
      params.push(input.isActive ? 1 : 0);
    }

    if (updates.length === 0) {
      return existing;
    }

    updates.push('updated_at = CURRENT_TIMESTAMP');
    params.push(id);

    const query = `UPDATE developer_subscriptions SET ${updates.join(', ')} WHERE id = ?`;
    this.db.prepare(query).run(...params);

    return this.getById(id);
  }

  setActive(id: string, isActive: boolean): DeveloperSubscriptionRecord | null {
    return this.update(id, { isActive });
  }

  delete(id: string): boolean {
    if (!id) return false;
    const result = this.db.prepare('DELETE FROM developer_subscriptions WHERE id = ?').run(id);
    return result.changes > 0;
  }

  upsert(input: CreateDeveloperSubscriptionInput): DeveloperSubscriptionRecord {
    const existing = this.getById(input.id);
    if (existing) {
      const updated = this.update(input.id, {
        name: input.name,
        monthlyFeeCents: input.monthlyFeeCents,
        currency: input.currency,
        harnesses: input.harnesses,
        renewalDay: input.renewalDay,
        isActive: input.isActive,
      });
      return updated!;
    }
    return this.create(input);
  }
}
