import type { Database as SqliteDatabase } from 'better-sqlite3';

export const migration003 = {
  id: 3,
  name: '003_cost_ledger',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rate_cards (
        model TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        display_name TEXT NOT NULL,
        input_rate_per_million REAL NOT NULL DEFAULT 0.0,
        output_rate_per_million REAL NOT NULL DEFAULT 0.0,
        cache_read_rate_per_million REAL NOT NULL DEFAULT 0.0,
        cache_write_rate_per_million REAL NOT NULL DEFAULT 0.0,
        is_homelab INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_rate_cards_provider ON rate_cards(provider);
      CREATE INDEX IF NOT EXISTS idx_rate_cards_homelab ON rate_cards(is_homelab);

      CREATE TABLE IF NOT EXISTS cost_ledger (
        id TEXT PRIMARY KEY,
        task_file TEXT NOT NULL,
        milestone TEXT,
        project_id TEXT REFERENCES projects(id),
        phase TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_tokens INTEGER DEFAULT 0,
        api_cost_usd REAL DEFAULT 0.0,
        sub_split_usd REAL DEFAULT 0.0,
        total_cost_usd REAL DEFAULT 0.0,
        recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_cost_ledger_task ON cost_ledger(task_file);
      CREATE INDEX IF NOT EXISTS idx_cost_ledger_project ON cost_ledger(project_id);
      CREATE INDEX IF NOT EXISTS idx_cost_ledger_milestone ON cost_ledger(milestone);
      CREATE INDEX IF NOT EXISTS idx_cost_ledger_model ON cost_ledger(model);
      CREATE INDEX IF NOT EXISTS idx_cost_ledger_phase ON cost_ledger(phase);
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      DROP TABLE IF EXISTS cost_ledger;
      DROP TABLE IF EXISTS rate_cards;
    `);
  },
};
