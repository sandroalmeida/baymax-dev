import type { Database as SqliteDatabase } from 'better-sqlite3';

/**
 * The skill each pipeline stage runs, and the skill an execution was started with. Every pipeline
 * that exists gets its phase's built-in skill, which is what it ran before the column existed. An
 * execution from before has neither key nor version.
 */
export const migration020 = {
  id: 20,
  name: '020_stage_skills',
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE pipelines ADD COLUMN refine_skill TEXT NOT NULL DEFAULT 'refine-report';
      ALTER TABLE pipelines ADD COLUMN implement_skill TEXT NOT NULL DEFAULT 'implement-report';
      ALTER TABLE pipelines ADD COLUMN review_skill TEXT NOT NULL DEFAULT 'review-report';
      ALTER TABLE pipelines ADD COLUMN rework_skill TEXT NOT NULL DEFAULT 'address-report-review';
      ALTER TABLE executions ADD COLUMN skill_key TEXT;
      ALTER TABLE executions ADD COLUMN skill_version INTEGER;
    `);
  },
  down(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE executions DROP COLUMN skill_version;
      ALTER TABLE executions DROP COLUMN skill_key;
      ALTER TABLE pipelines DROP COLUMN rework_skill;
      ALTER TABLE pipelines DROP COLUMN review_skill;
      ALTER TABLE pipelines DROP COLUMN implement_skill;
      ALTER TABLE pipelines DROP COLUMN refine_skill;
    `);
  },
};
