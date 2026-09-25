import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
        `<html><head><title>${name} catalog</title></head><body><h1>${name} catalog</h1></body></html>`,
      );
      return repository;
    };
    const firstPath = await makeRepository('first');
    const secondPath = await makeRepository('second');

    const daemon = createDaemonServer({ dbPath: databasePath, port: 0 });
    await daemon.start();
    let pipelineId = '';
    let pipelineCount: number;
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

      const first = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: firstPath },
      });
      expect(first.statusCode).toBe(201);
      expect(first.json().data.isActive).toBe(true);
      expect(first.json().data.path).toBe(await fs.realpath(firstPath));
      expect(
        (await daemon.app.inject({ method: 'GET', url: '/docs/tasks/index.html' })).body,
      ).toContain('first catalog');

      const second = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: secondPath, name: 'Second repository' },
      });
      expect(second.statusCode).toBe(201);
      const secondId = second.json().data.id as string;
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
        (await daemon.app.inject({ method: 'GET', url: '/api/projects/active/catalogs' })).json()
          .data.project.path,
      ).toBe(await fs.realpath(secondPath));

      const customPipeline = await daemon.app.inject({
        method: 'POST',
        url: '/api/pipelines',
        payload: {
          name: 'My saved pipeline',
          refine: { harness: 'codex', model: 'model-refine' },
          implement: { harness: 'codex', model: 'model-implement' },
          review: { harness: 'codex', model: 'model-review' },
          rework: { harness: 'codex', model: 'model-rework' },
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
      expect(
        (await restarted.app.inject({ method: 'GET', url: '/docs/tasks/index.html' })).body,
      ).toContain('second catalog');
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
    } finally {
      await restarted.stop();
    }
  });

  it('rejects relative paths and repositories without a task catalog', async () => {
    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-project-config-'));
    const repository = path.join(temporaryDirectory, 'incomplete');
    await fs.mkdir(repository, { recursive: true });
    execFileSync('git', ['init', '-q', repository]);
    const daemon = createDaemonServer({ dbPath: ':memory:', port: 0 });
    await daemon.start();
    try {
      const relative = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: './incomplete' },
      });
      expect(relative.statusCode).toBe(400);
      const missingCatalog = await daemon.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { path: repository },
      });
      expect(missingCatalog.statusCode).toBe(400);
      expect(missingCatalog.json().error.message).toContain('Task catalog not found');
    } finally {
      await daemon.stop();
    }
  });
});
