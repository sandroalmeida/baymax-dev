import crypto from 'node:crypto';
import type { Database as SqliteDatabase } from 'better-sqlite3';

export interface QueueItemRecord {
  queueId: string;
  projectId: string;
  href: string;
  id: string;
  title: string;
  milestoneId: string;
  milestoneTitle: string;
  type: string;
  order: number;
  assignedPipeline: string;
  createdAt: string;
}

export interface StageQueueItemInput {
  href: string;
  id: string;
  title: string;
  milestoneId: string;
  milestoneTitle: string;
  type: string;
  pipelineId: string;
}

interface QueueItemRow {
  id: string;
  project_id: string;
  task_file: string;
  task_id: string;
  title: string;
  milestone_id: string;
  milestone_title: string;
  task_type: string;
  priority_order: number;
  pipeline_id: string;
  created_at: string;
}

function mapRow(row: QueueItemRow): QueueItemRecord {
  return {
    queueId: row.id,
    projectId: row.project_id,
    href: row.task_file,
    id: row.task_id,
    title: row.title,
    milestoneId: row.milestone_id,
    milestoneTitle: row.milestone_title,
    type: row.task_type,
    order: row.priority_order,
    assignedPipeline: row.pipeline_id,
    createdAt: row.created_at,
  };
}

export class QueueStore {
  constructor(private readonly db: SqliteDatabase) {}

  list(projectId: string): QueueItemRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM queue_items WHERE project_id = ? ORDER BY priority_order, id')
      .all(projectId) as QueueItemRow[];
    return rows.map(mapRow);
  }

  stage(projectId: string, inputs: StageQueueItemInput[]): QueueItemRecord[] {
    if (!this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) {
      throw new Error(`Unknown project ID: ${projectId}`);
    }
    if (inputs.length === 0) throw new Error('At least one task is required');
    if (new Set(inputs.map((item) => item.href)).size !== inputs.length) {
      throw new Error('Duplicate task file in stage request');
    }
    for (const input of inputs) {
      this.assertActivePipeline(input.pipelineId);
    }

    this.db.transaction(() => {
      let nextOrder = this.list(projectId).length + 1;
      const insert = this.db.prepare(`
        INSERT INTO queue_items (
          id, project_id, task_file, task_id, title, milestone_id,
          milestone_title, task_type, priority_order, pipeline_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const input of inputs) {
        insert.run(
          crypto.randomUUID(),
          projectId,
          input.href,
          input.id,
          input.title,
          input.milestoneId,
          input.milestoneTitle,
          input.type,
          nextOrder++,
          input.pipelineId,
        );
      }
    })();
    return this.list(projectId);
  }

  remove(projectId: string, queueId: string): QueueItemRecord[] {
    this.db.transaction(() => {
      const deleted = this.db
        .prepare('DELETE FROM queue_items WHERE project_id = ? AND id = ?')
        .run(projectId, queueId);
      if (deleted.changes === 0) throw new Error(`Unknown queue item ID: ${queueId}`);
      this.reindex(projectId);
    })();
    return this.list(projectId);
  }

  clear(projectId: string): QueueItemRecord[] {
    if (!this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) {
      throw new Error(`Unknown project ID: ${projectId}`);
    }
    this.db.prepare('DELETE FROM queue_items WHERE project_id = ?').run(projectId);
    return [];
  }

  reorder(projectId: string, queueIds: string[]): QueueItemRecord[] {
    this.db.transaction(() => {
      const existing = this.list(projectId);
      const known = new Set(existing.map((item) => item.queueId));
      if (
        queueIds.length !== existing.length ||
        new Set(queueIds).size !== queueIds.length ||
        queueIds.some((id) => !known.has(id))
      ) {
        throw new Error('Reorder must contain each queued item exactly once');
      }
      const update = this.db.prepare('UPDATE queue_items SET priority_order = ? WHERE id = ?');
      queueIds.forEach((id, index) => update.run(index + 1, id));
    })();
    return this.list(projectId);
  }

  assignPipeline(projectId: string, queueId: string, pipelineId: string): QueueItemRecord[] {
    this.assertActivePipeline(pipelineId);
    const updated = this.db
      .prepare('UPDATE queue_items SET pipeline_id = ? WHERE project_id = ? AND id = ?')
      .run(pipelineId, projectId, queueId);
    if (updated.changes === 0) throw new Error(`Unknown queue item ID: ${queueId}`);
    return this.list(projectId);
  }

  /** Only an existing, non-archived pipeline can be assigned to a queued task. */
  private assertActivePipeline(pipelineId: string): void {
    const row = this.db
      .prepare('SELECT archived_at FROM pipelines WHERE id = ?')
      .get(pipelineId) as { archived_at: string | null } | undefined;
    if (!row) throw new Error(`Unknown pipeline ID: ${pipelineId}`);
    if (row.archived_at) throw new Error(`Pipeline ${pipelineId} is archived`);
  }

  private reindex(projectId: string): void {
    const update = this.db.prepare('UPDATE queue_items SET priority_order = ? WHERE id = ?');
    this.list(projectId).forEach((item, index) => update.run(index + 1, item.queueId));
  }
}
