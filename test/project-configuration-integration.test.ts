import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessModelStore } from '../src/db/index.js';
import { createDaemonServer } from '../src/server/index.js';

describe('project configuration on a fresh daemon', () => {
  let temporaryDirectory: string | undefined;

  afterEach(async () => {
    if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });

  it('registers repositories independently of the daemon checkout and restores the active choice', async () => {
    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-project-config-'));
    const databasePath = path.join(temporaryDirectory, 'baymax.db');
    const makeRepository = async (name: string) => {
      const repository = path.join(temporaryDirectory!, name);
      await fs.mkdir(repository, { recursive: true });
      execFileSync('git', ['init', '-q', repository]);
      await fs.mkdir(path.join(repository, 'docs', 'tasks'), { recursive: true });
      await fs.writeFile(
        path.join(repository, 'docs', 'tasks', 'index.html'),
        `<html><head><title>${name} catalog</title></head><body><h1>${name} catalog</h1><section class="ms" id="m1"><h2>M1</h2><div class="group"><h3 id="m1.1">M1.1</h3><a class="task" href="task-example.html"><span class="tid">M1.1·1</span><span class="ttitle">${name} task</span></a></div></section></body></html>`,
      );
      await fs.writeFile(
        path.join(repository, 'docs', 'tasks', 'task-example.html'),
        `<html><body><div class="eyebrow">Issue · Task</div><h1>${name} task</h1><div class="meta-row"><span><b>ID</b> — #M1.1·1</span><span><b>Status</b> <span class="badge">Open</span></span></div></body></html>`,
      );
      return repository;
    };
    const firstPath = await makeRepository('first');
    const secondPath = await makeRepository('second');

    const daemon = createDaemonServer({ dbPath: databasePath, port: 0 });
    await daemon.start();
    let pipelineId = '';
    let pipelineCount: number;
    let firstId: string;
    let secondId: string;
    try {
      const emptyProjects = await daemon.app.inject({ method: 'GET', url: '/api/projects' });
      expect(emptyProjects.statusCode).toBe(200);
      expect(emptyProjects.json().data.projects).toEqual([]);
      expect((await daemon.app.inject({ method: 'GET', url: '/api/pipelines' })).statusCode).toBe(
        200,
      );
      pipelineCount = (await daemon.app.inject({ method: 'GET', url: '/api/pipelines' })).json()
        .data.length;
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/costs/summary' })).statusCode,
      ).toBe(200);
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/docs/tasks/index.html' })).statusCode,
      ).toBe(404);
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/projects/active/catalogs' }))
          .statusCode,
      ).toBe(404);
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/tasks/task-example' })).statusCode,
      ).toBe(404);

      const first = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: firstPath },
      });
      expect(first.statusCode).toBe(201);
      firstId = first.json().data.id as string;
      expect(first.json().data.isActive).toBe(true);
      expect(first.json().data.path).toBe(await fs.realpath(firstPath));
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/docs/tasks/index.html' })).body,
      ).toContain('first catalog');
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/tasks/task-example' })).json().data
          .title,
      ).toBe('first task');
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/docs/tasks/task-example.html' })).body,
      ).toContain('first task');

      const second = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: secondPath, name: 'Second repository' },
      });
      expect(second.statusCode).toBe(201);
      secondId = second.json().data.id as string;
      expect(second.json().data.isActive).toBe(false);

      const activation = await daemon.app.inject({
        method: 'POST',
        url: `/api/projects/${secondId}/activate`,
      });
      expect(activation.statusCode).toBe(200);
      expect(activation.json().data.isActive).toBe(true);
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/docs/tasks/index.html' })).body,
      ).toContain('second catalog');
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/tasks/task-example' })).json().data
          .title,
      ).toBe('second task');
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/docs/tasks/task-example.html' })).body,
      ).toContain('second task');
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/projects/active/catalogs' })).json()
          .data.project.path,
      ).toBe(await fs.realpath(secondPath));

      const catalog = new HarnessModelStore(daemon.db.getDatabase());
      for (const stage of ['refine', 'implement', 'review', 'rework']) {
        catalog.ensureRegistered('codex', `model-${stage}`);
      }
      const customPipeline = await daemon.app.inject({
        method: 'POST',
        url: '/api/pipelines',
        payload: {
          name: 'My saved pipeline',
          refine: { skill: 'refine-report', harness: 'codex', model: 'model-refine' },
          implement: { skill: 'implement-report', harness: 'codex', model: 'model-implement' },
          review: { skill: 'review-report', harness: 'codex', model: 'model-review' },
          rework: { skill: 'address-report-review', harness: 'codex', model: 'model-rework' },
        },
      });
      expect(customPipeline.statusCode).toBe(201);
      pipelineId = customPipeline.json().data.id as string;
    } finally {
      await daemon.stop();
    }

    const restarted = createDaemonServer({ dbPath: databasePath, port: 0 });
    await restarted.start();
    try {
      const projects = await restarted.app.inject({ method: 'GET', url: '/api/projects' });
      expect(projects.statusCode).toBe(200);
      expect(projects.json().data.projects).toHaveLength(2);
      expect(projects.json().data.activeProjectId).toBe(secondId);
      expect(
        new Set(projects.json().data.projects.map((project: { id: string }) => project.id)),
      ).toEqual(new Set([firstId, secondId]));
      expect(
        (await restarted.app.inject({ method: 'GET', url: '/docs/tasks/index.html' })).body,
      ).toContain('second catalog');
      expect(
        (await restarted.app.inject({ method: 'GET', url: '/api/tasks/task-example' })).json().data
          .title,
      ).toBe('second task');
      const pipelines = (
        await restarted.app.inject({ method: 'GET', url: '/api/pipelines' })
      ).json().data;
      expect(pipelines).toHaveLength(pipelineCount + 1);
      expect(
        pipelines.find((pipeline: { id: string }) => pipeline.id === pipelineId),
      ).toMatchObject({
        name: 'My saved pipeline',
        implement: { model: 'model-implement' },
      });

      await fs.rm(path.join(firstPath, 'docs', 'tasks', 'index.html'));
      const unavailable = await restarted.app.inject({
        method: 'POST',
        url: `/api/projects/${firstId}/activate`,
      });
      expect(unavailable.statusCode).toBe(409);
      expect(
        (await restarted.app.inject({ method: 'GET', url: '/api/projects' })).json().data
          .activeProjectId,
      ).toBe(secondId);
      expect(
        (await restarted.app.inject({ method: 'GET', url: '/api/tasks/task-example' })).json().data
          .title,
      ).toBe('second task');
    } finally {
      await restarted.stop();
    }
  });

  it('rejects relative paths and repositories without a task catalog', async () => {
    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-project-config-'));
    const activeRepository = path.join(temporaryDirectory, 'active');
    await fs.mkdir(path.join(activeRepository, 'docs', 'tasks'), { recursive: true });
    execFileSync('git', ['init', '-q', activeRepository]);
    await fs.writeFile(
      path.join(activeRepository, 'docs', 'tasks', 'index.html'),
      '<html>active catalog</html>',
    );
    await fs.writeFile(
      path.join(activeRepository, 'docs', 'tasks', 'task-example.html'),
      '<html><h1>active task</h1></html>',
    );
    const repository = path.join(temporaryDirectory, 'incomplete');
    await fs.mkdir(repository, { recursive: true });
    execFileSync('git', ['init', '-q', repository]);
    const daemon = createDaemonServer({ dbPath: ':memory:', port: 0 });
    await daemon.start();
    try {
      const active = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: activeRepository },
      });
      expect(active.statusCode).toBe(201);
      const activeId = active.json().data.id as string;
      const relative = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: './incomplete' },
      });
      expect(relative.statusCode).toBe(400);
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/projects' })).json().data
          .activeProjectId,
      ).toBe(activeId);
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/tasks/task-example' })).json().data
          .title,
      ).toBe('active task');
      const missingCatalog = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: repository },
      });
      expect(missingCatalog.statusCode).toBe(400);
      expect(missingCatalog.json().error.message).toContain('Task catalog not found');
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/projects' })).json().data
          .activeProjectId,
      ).toBe(activeId);
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/api/tasks/task-example' })).json().data
          .title,
      ).toBe('active task');
    } finally {
      await daemon.stop();
    }
  });
});
