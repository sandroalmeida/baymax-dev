import type { Database as SqliteDatabase } from 'better-sqlite3';

export const migration004 = {
  id: 4,
  name: '004_subscriptions',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS developer_subscriptions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        monthly_fee_cents INTEGER NOT NULL DEFAULT 2000,
        currency TEXT NOT NULL DEFAULT 'USD',
        harnesses TEXT NOT NULL DEFAULT '[]',
        renewal_day INTEGER NOT NULL DEFAULT 1,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_developer_subscriptions_active ON developer_subscriptions(is_active);
      CREATE INDEX IF NOT EXISTS idx_developer_subscriptions_name ON developer_subscriptions(name);

      CREATE VIEW IF NOT EXISTS user_subscriptions AS
        SELECT
          id,
          name,
          monthly_fee_cents,
          currency,
          harnesses,
          renewal_day,
          is_active,
          created_at,
          updated_at
        FROM developer_subscriptions;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      DROP VIEW IF EXISTS user_subscriptions;
      DROP TABLE IF EXISTS developer_subscriptions;
    `);
  },
};
