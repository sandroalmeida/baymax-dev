import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonServer } from '../src/server/index.js';

describe('persistent project queue', () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  const report = (id: string, title: string, status: string) =>
    `<html><body><div class="eyebrow">Issue · Task</div><h1>${title}</h1><div class="meta-row"><span><b>ID</b> — #${id}</span><span><b>Status</b> <span class="badge">${status}</span></span></div></body></html>`;

  it('persists per-project order and assignments and reads task status from disk', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-queue-'));
    const dbPath = path.join(directory, 'baymax.db');
    const makeRepository = async (name: string) => {
      const root = path.join(directory!, name);
      const tasks = path.join(root, 'docs', 'tasks');
      await fs.mkdir(tasks, { recursive: true });
      execFileSync('git', ['init', '-q', root]);
      await fs.writeFile(path.join(tasks, 'index.html'), `<html>${name} catalog</html>`);
      await fs.writeFile(path.join(tasks, 'task-one.html'), report('M1·1', `${name} one`, 'Ready'));
      await fs.writeFile(path.join(tasks, 'task-two.html'), report('M1·2', `${name} two`, 'Open'));
      await fs.writeFile(
        path.join(tasks, 'task-three.html'),
        report('M1·3', `${name} three`, 'Ready'),
      );
      return { root, tasks };
    };
    const first = await makeRepository('first');
    const second = await makeRepository('second');
    const daemon = createDaemonServer({ dbPath, port: 0 });
    await daemon.start();
    let firstId: string;
    let secondId: string;
    let finalIds: string[];
    let alternatePipelineId: string;
    try {
      expect((await daemon.app.inject({ method: 'GET', url: '/api/queue' })).statusCode).toBe(404);
      const register = async (root: string) =>
        daemon.app.inject({ method: 'POST', url: '/api/projects', payload: { path: root } });
      firstId = (await register(first.root)).json().data.id as string;
      secondId = (await register(second.root)).json().data.id as string;
      const pipelines = (await daemon.app.inject({ method: 'GET', url: '/api/pipelines' })).json()
        .data as Array<{ id: string; isDefault: boolean }>;
      alternatePipelineId = pipelines.find((pipeline) => !pipeline.isDefault)!.id;
      const stage = async (projectId: string, tasks: Array<{ id: string; href: string }>) =>
        daemon.app.inject({
          method: 'POST',
          url: '/api/queue/stage',
          payload: {
            projectId,
            tasks: tasks.map((task) => ({ ...task, milestoneId: 'm1', milestoneTitle: 'M1' })),
          },
        });
      const staged = await stage(firstId, [
        { id: 'M1·1', href: 'task-one.html' },
        { id: 'M1·2', href: 'task-two.html' },
      ]);
      expect(staged.statusCode).toBe(201);
      const items = staged.json().data.items as Array<{
        queueId: string;
        title: string;
        status: string;
        assignedPipeline: string;
      }>;
      expect(items.map((item) => item.title)).toEqual(['first one', 'first two']);
      expect(items.map((item) => item.status)).toEqual(['Ready', 'Open']);
      expect(items[0].assignedPipeline).toBe(pipelines.find((pipeline) => pipeline.isDefault)!.id);

      const duplicate = await stage(firstId, [{ id: 'M1·1', href: 'task-one.html' }]);
      expect(duplicate.statusCode).toBe(409);
      const partlyDuplicate = await stage(firstId, [
        { id: 'M1·3', href: 'task-three.html' },
        { id: 'M1·1', href: 'task-one.html' },
      ]);
      expect(partlyDuplicate.statusCode).toBe(409);
      const aliasedDuplicate = await stage(firstId, [
        { id: 'M1·3', href: 'task-three.html' },
        { id: 'M1·3', href: './task-three.html' },
      ]);
      expect(aliasedDuplicate.statusCode).toBe(400);
      expect((await stage(firstId, [{ id: 'M1·1', href: './task-one.html' }])).statusCode).toBe(
        409,
      );
      expect(
        (await daemon.app.inject({ method: 'GET', url: `/api/queue?projectId=${firstId}` })).json()
          .data.items,
      ).toHaveLength(2);
      expect(
        (await stage('unknown-project', [{ id: 'M1·1', href: 'task-one.html' }])).statusCode,
      ).toBe(404);
      expect(
        (
          await daemon.app.inject({
            method: 'POST',
            url: '/api/queue/stage',
            payload: {
              projectId: firstId,
              tasks: [
                {
                  id: 'M1·1',
                  href: 'task-one.html',
                  milestoneId: 'm1',
                  milestoneTitle: 'M1',
                  pipelineId: 'unknown-pipeline',
                },
              ],
            },
          })
        ).statusCode,
      ).toBe(400);
      expect((await stage(firstId, [{ id: 'M1·1', href: '../outside.html' }])).statusCode).toBe(
        400,
      );

      const invalidReorder = await daemon.app.inject({
        method: 'PUT',
        url: '/api/queue/reorder',
        payload: { projectId: firstId, queueIds: [items[0].queueId, items[0].queueId] },
      });
      expect(invalidReorder.statusCode).toBe(400);
      const omitted = await daemon.app.inject({
        method: 'PUT',
        url: '/api/queue/reorder',
        payload: { projectId: firstId, queueIds: [items[0].queueId] },
      });
      expect(omitted.statusCode).toBe(400);
      const reordered = await daemon.app.inject({
        method: 'PUT',
        url: '/api/queue/reorder',
        payload: { projectId: firstId, queueIds: [items[1].queueId, items[0].queueId] },
      });
      expect(reordered.statusCode).toBe(200);
      finalIds = reordered.json().data.items.map((item: { queueId: string }) => item.queueId);

      const assigned = await daemon.app.inject({
        method: 'PUT',
        url: `/api/queue/${items[0].queueId}/pipeline`,
        payload: { projectId: firstId, pipelineId: alternatePipelineId },
      });
      expect(assigned.statusCode).toBe(200);
      expect(assigned.json().data.items[1].assignedPipeline).toBe(alternatePipelineId);
      const unknownAssignment = await daemon.app.inject({
        method: 'PUT',
        url: `/api/queue/${items[0].queueId}/pipeline`,
        payload: { projectId: firstId, pipelineId: 'unknown-pipeline' },
      });
      expect(unknownAssignment.statusCode).toBe(400);

      const other = await stage(secondId, [{ id: 'M1·1', href: 'task-one.html' }]);
      expect(other.statusCode).toBe(201);
      expect(other.json().data.items).toHaveLength(1);
      await fs.writeFile(
        path.join(first.tasks, 'task-two.html'),
        report('M1·2', 'first two', 'QA'),
      );
      const current = await daemon.app.inject({
        method: 'GET',
        url: `/api/queue?projectId=${firstId}`,
      });
      expect(current.json().data.items.map((item: { queueId: string }) => item.queueId)).toEqual(
        finalIds,
      );
      expect(current.json().data.items[0].status).toBe('QA');
      expect(current.json().data.items[1].assignedPipeline).toBe(alternatePipelineId);
    } finally {
      await daemon.stop();
    }

    const restarted = createDaemonServer({ dbPath, port: 0 });
    await restarted.start();
    try {
      const restored = await restarted.app.inject({
        method: 'GET',
        url: `/api/queue?projectId=${firstId}`,
      });
      expect(restored.statusCode).toBe(200);
      expect(restored.json().data.items.map((item: { queueId: string }) => item.queueId)).toEqual(
        finalIds,
      );
      expect(restored.json().data.items[0].status).toBe('QA');
      expect(restored.json().data.items[1].assignedPipeline).toBe(alternatePipelineId);
      const separate = await restarted.app.inject({
        method: 'GET',
        url: `/api/queue?projectId=${secondId}`,
      });
      expect(separate.json().data.items).toHaveLength(1);
      const removed = await restarted.app.inject({
        method: 'DELETE',
        url: `/api/queue/${finalIds[0]}?projectId=${firstId}`,
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().data.items).toHaveLength(1);
      expect(removed.json().data.items[0].order).toBe(1);
      const cleared = await restarted.app.inject({
        method: 'DELETE',
        url: `/api/queue?projectId=${firstId}`,
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().data.items).toEqual([]);
      expect(
        (
          await restarted.app.inject({ method: 'GET', url: `/api/queue?projectId=${firstId}` })
        ).json().data.items,
      ).toEqual([]);
      expect(
        (
          await restarted.app.inject({ method: 'GET', url: `/api/queue?projectId=${secondId}` })
        ).json().data.items,
      ).toHaveLength(1);
    } finally {
      await restarted.stop();
    }
  });
});
