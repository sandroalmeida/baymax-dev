import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseManager,
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  PipelineStore,
  QueueStore,
  seedDefaultPipelines,
  type DatabaseManager,
} from '../src/db/index.js';
import { buildApp } from '../src/server/index.js';

describe('archive a pipeline and clear its waiting queue items (M7.3·2)', () => {
  let dbManager: DatabaseManager;
  let app: ReturnType<typeof buildApp>;
  let pipelines: PipelineStore;
  let queue: QueueStore;
  let defaultId: string;
  let targetId: string;
  let otherId: string;

  const task = (id: string, pipelineId: string) => ({
    href: `docs/tasks/${id}.html`,
    id,
    title: `Task ${id}`,
    milestoneId: 'm1',
    milestoneTitle: 'M1',
    type: 'task',
    pipelineId,
  });
  const ids = (projectId: string) =>
    queue.list(projectId).map((item) => [item.id, item.order, item.assignedPipeline]);

  beforeEach(async () => {
    dbManager = createDatabaseManager({ dbPath: ':memory:' });
    const db = dbManager.getDatabase();
    new MigrationRunner(db, DEFAULT_MIGRATIONS).runPendingMigrations();
    seedDefaultPipelines(db);
    pipelines = new PipelineStore(db);
    queue = new QueueStore(db);
    defaultId = pipelines.getDefaultPipeline()!.id;
    targetId = pipelines.clonePipeline(defaultId, 'Target').id;
    otherId = pipelines.clonePipeline(defaultId, 'Other').id;
    const insertProject = db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)');
    insertProject.run('p1', 'Project One', '/repo/one');
    insertProject.run('p2', 'Project Two', '/repo/two');
    queue.stage('p1', [task('A1', targetId), task('A2', otherId), task('A3', targetId)]);
    queue.stage('p2', [task('B1', targetId), task('B2', defaultId)]);
    // A1 has started: it runs on its own copy and is not "waiting".
    const [a1] = queue.list('p1');
    queue.snapshotPipeline(a1!.queueId, pipelines.getPipeline(targetId)!);
    app = buildApp({ db: dbManager, logger: false });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    dbManager.close();
  });

  const archive = (id: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: `/api/pipelines/${id}/archive`, payload });

  it('previews the waiting tasks by project, leaving out started ones', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/pipelines/${targetId}/archive-preview`,
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.isDefault).toBe(false);
    expect(
      data.projects.map((project: { projectName: string; tasks: { id: string }[] }) => [
        project.projectName,
        project.tasks.map((t) => t.id),
      ]),
    ).toEqual([
      ['Project One', ['A3']],
      ['Project Two', ['B1']],
    ]);
    expect(
      (await app.inject({ method: 'GET', url: '/api/pipelines/nope/archive-preview' })).statusCode,
    ).toBe(404);
  });

  it('archives and removes exactly the waiting items in every project', async () => {
    const res = await archive(targetId);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.removedTasks).toBe(2);
    expect(res.json().data.pipeline.archivedAt).toEqual(expect.any(String));

    expect(ids('p1')).toEqual([
      ['A1', 1, targetId],
      ['A2', 2, otherId],
    ]);
    expect(ids('p2')).toEqual([['B2', 1, defaultId]]);
    expect((await archive(targetId)).statusCode).toBe(400);
    expect((await archive('nope')).statusCode).toBe(404);
  });

  it('requires another active pipeline as the new default when archiving the default', async () => {
    const before = { p1: ids('p1'), p2: ids('p2') };
    pipelines.archivePipeline(otherId);
    for (const payload of [
      {},
      { newDefaultId: defaultId },
      { newDefaultId: otherId },
      { newDefaultId: 'nope' },
    ]) {
      const res = await archive(defaultId, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(pipelines.getDefaultPipeline()!.id).toBe(defaultId);
    expect({ p1: ids('p1'), p2: ids('p2') }).toEqual(before);

    const res = await archive(defaultId, { newDefaultId: targetId });
    expect(res.statusCode).toBe(200);
    expect(pipelines.getDefaultPipeline()!.id).toBe(targetId);
    expect(ids('p2')).toEqual([['B1', 1, targetId]]);

    // Staging takes `getDefaultPipeline()` for a task without a pipeline (queue route).
    expect(pipelines.getPipeline(defaultId)).toMatchObject({ isDefault: false });
    expect(pipelines.getPipeline(defaultId)!.archivedAt).toEqual(expect.any(String));
  });

  it('is all-or-nothing: a failing archive step changes neither the default nor the queues', async () => {
    const before = { p1: ids('p1'), p2: ids('p2') };
    vi.spyOn(PipelineStore.prototype, 'archivePipeline').mockImplementation(() => {
      throw new Error('disk full');
    });
    const res = await archive(defaultId, { newDefaultId: targetId });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('disk full');
    expect(pipelines.getDefaultPipeline()!.id).toBe(defaultId);
    expect({ p1: ids('p1'), p2: ids('p2') }).toEqual(before);
    expect(pipelines.getPipeline(defaultId)!.archivedAt).toBeUndefined();
  });
});
