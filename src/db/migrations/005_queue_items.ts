import type { Database as SqliteDatabase } from 'better-sqlite3';

export const migration005 = {
  id: 5,
  name: '005_queue_items',
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS queue_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_file TEXT NOT NULL,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL,
        milestone_id TEXT NOT NULL,
        milestone_title TEXT NOT NULL,
        task_type TEXT NOT NULL DEFAULT 'task',
        priority_order INTEGER NOT NULL,
        pipeline_id TEXT NOT NULL REFERENCES pipelines(id),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(project_id, task_file)
      );

      CREATE INDEX IF NOT EXISTS idx_queue_items_project_order
        ON queue_items(project_id, priority_order);
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec('DROP TABLE IF EXISTS queue_items');
  },
};
