import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { parseTaskDocument } from '../../catalog/parser.js';
import { PipelineStore } from '../../db/pipelines.js';
import { ProjectStore } from '../../db/projects.js';
import { QueueStore, type QueueItemRecord, type StageQueueItemInput } from '../../db/queue.js';
import { resolveRepositoryTaskRoot } from '../../orchestrator/repository.js';

const stageTaskSchema = z.object({
  id: z.string().trim().min(1),
  href: z.string().trim().min(1),
  milestoneId: z.string().trim().min(1),
  milestoneTitle: z.string().trim().min(1),
  type: z.string().trim().optional(),
  pipelineId: z.string().trim().optional(),
});
const stageSchema = z.object({
  projectId: z.string().trim().min(1),
  tasks: z.array(stageTaskSchema).min(1),
});
const reorderSchema = z.object({
  projectId: z.string().trim().min(1),
  queueIds: z.array(z.string()).min(1),
});
const assignSchema = z.object({
  projectId: z.string().trim().min(1),
  pipelineId: z.string().trim().min(1),
});

function error(reply: FastifyReply, statusCode: number, message: string) {
  return reply.status(statusCode).send({
    error: {
      code: statusCode === 404 ? 'NOT_FOUND' : statusCode === 409 ? 'CONFLICT' : 'BAD_REQUEST',
      message,
      statusCode,
    },
  });
}

/**
 * The project a queue write names, read where its handler reads it: the query for a DELETE, the
 * body for the others. Undefined when it names none (the handler then uses the active project).
 */
function requestedProjectId(method: string, body: unknown, query: unknown): string | undefined {
  const source = method === 'DELETE' ? query : body;
  if (source && typeof source === 'object' && 'projectId' in source) {
    const id = (source as { projectId?: unknown }).projectId;
    // Trimmed as the route schemas trim it, so the guard and the handler see the same project.
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return undefined;
}

/** Why a write to the running queue would disturb the task the run is working on, if it would. */
function activeTaskRefusal(
  route: string,
  params: unknown,
  body: unknown,
  activeQueueId: string,
  items: QueueItemRecord[],
): string | null {
  const queueId = (params as { queueId?: string } | undefined)?.queueId;
  if (route === '/api/queue/:queueId' && queueId === activeQueueId)
    return 'Cannot remove the task the run is working on';
  if (route === '/api/queue/:queueId/pipeline' && queueId === activeQueueId)
    return 'Cannot change the pipeline of the task the run is working on';
  if (route === '/api/queue/reorder') {
    const order = (body as { queueIds?: unknown } | undefined)?.queueIds;
    const from = items.findIndex((item) => item.queueId === activeQueueId);
    const to = Array.isArray(order) ? order.indexOf(activeQueueId) : -1;
    if (from !== to) return 'Cannot move the task the run is working on';
  }
  return null;
}

function projectFor(app: Parameters<FastifyPluginAsync>[0], id?: string) {
  if (!app.db) return null;
  const projects = new ProjectStore(app.db.getDatabase());
  return id ? projects.getProject(id) : projects.getActiveProject();
}

async function taskFile(
  projectPath: string,
  href: string,
): Promise<{ file: string; href: string; title: string; id: string }> {
  if (path.isAbsolute(href) || href.includes('\\') || href.split('/').includes('..')) {
    throw new Error(`Invalid task path: ${href}`);
  }
  const root = await resolveRepositoryTaskRoot(projectPath);
  const file = await fs.realpath(path.resolve(root, href));
  const relative = path.relative(root, file);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    path.extname(file) !== '.html' ||
    path.basename(file) === 'index.html'
  ) {
    throw new Error(`Invalid task path: ${href}`);
  }
  const document = parseTaskDocument(await fs.readFile(file, 'utf8'), file);
  if (!document.id || !document.title) throw new Error(`Invalid task document: ${href}`);
  return { file, href: relative, title: document.title, id: document.id.replace(/^#/, '') };
}

async function withDiskStatus(projectPath: string, items: QueueItemRecord[]) {
  return Promise.all(
    items.map(async (item) => {
      try {
        const { file } = await taskFile(projectPath, item.href);
        const doc = parseTaskDocument(await fs.readFile(file, 'utf8'), file);
        return { ...item, status: doc.status };
      } catch {
        return { ...item, status: 'Unavailable' };
      }
    }),
  );
}

export const queueRoutes: FastifyPluginAsync = async (app) => {
  // During a run, only the task it is working on is held in place: the rest of the running queue
  // may change, and the run reads it again for each next task. Other projects' queues are free.
  app.addHook('preHandler', async (request, reply) => {
    if (request.method === 'GET') return;
    const target = projectFor(app, requestedProjectId(request.method, request.body, request.query));
    // A write whose project is unknown reaches its handler, which answers 404.
    if (!target) return;
    // The coordinator running this project's queue, if one is; any other project's queue is free.
    const coordinator =
      app.runManager?.runningCoordinatorFor(target.id) ??
      (app.drainCoordinator?.isRunning && app.drainCoordinator.runningProjectId === target.id
        ? app.drainCoordinator
        : null);
    if (!coordinator) return;
    const running = coordinator.runningProjectId;
    // While the run is still starting, its queue waits for the start's checks to finish.
    const { state } = coordinator.getStatus();
    if (!running || (state !== 'running' && state !== 'paused')) {
      return error(reply, 409, 'Cannot edit the queue during an active run');
    }
    // Clearing would take the run's queue away under it, whatever task it is on.
    if (request.routeOptions.url === '/api/queue') {
      return error(reply, 409, 'Cannot clear the queue while it runs');
    }
    // Between two tasks nothing is held: the run reads the queue again before the next one.
    const active = coordinator.activeQueueItemId;
    if (!active) return;
    const refusal = activeTaskRefusal(
      request.routeOptions.url ?? '',
      request.params,
      request.body,
      active,
      new QueueStore(app.db!.getDatabase()).list(running),
    );
    if (refusal) return error(reply, 409, refusal);
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/queue', async (request, reply) => {
    const project = projectFor(app, request.query.projectId);
    if (!project) return error(reply, 404, 'Project not found or no active project');
    const items = new QueueStore(app.db!.getDatabase()).list(project.id);
    return reply.send({
      data: { projectId: project.id, items: await withDiskStatus(project.path, items) },
    });
  });

  app.delete<{ Querystring: { projectId?: string } }>('/api/queue', async (request, reply) => {
    const project = projectFor(app, request.query.projectId);
    if (!project) return error(reply, 404, 'Project not found or no active project');
    const items = new QueueStore(app.db!.getDatabase()).clear(project.id);
    return reply.send({ data: { projectId: project.id, items } });
  });

  app.post('/api/queue/stage', async (request, reply) => {
    const parsed = stageSchema.safeParse(request.body);
    if (!parsed.success) return error(reply, 400, parsed.error.message);
    const project = projectFor(app, parsed.data.projectId);
    if (!project) return error(reply, 404, `Unknown project ID: ${parsed.data.projectId}`);
    try {
      const db = app.db!.getDatabase();
      const defaultPipeline = new PipelineStore(db).getDefaultPipeline();
      const inputs: StageQueueItemInput[] = [];
      for (const task of parsed.data.tasks) {
        const document = await taskFile(project.path, task.href);
        if (document.id.toLowerCase() !== task.id.replace(/^#/, '').toLowerCase()) {
          throw new Error(`Task ID does not match document: ${task.href}`);
        }
        const pipelineId = task.pipelineId || defaultPipeline?.id;
        if (!pipelineId) throw new Error('No default pipeline is configured');
        inputs.push({
          href: document.href,
          id: document.id,
          title: document.title,
          milestoneId: task.milestoneId,
          milestoneTitle: task.milestoneTitle,
          type: task.type || 'task',
          pipelineId,
        });
      }
      const items = new QueueStore(db).stage(project.id, inputs);
      return reply.status(201).send({
        data: { projectId: project.id, items: await withDiskStatus(project.path, items) },
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return error(reply, message.includes('UNIQUE constraint failed') ? 409 : 400, message);
    }
  });

  app.put('/api/queue/reorder', async (request, reply) => {
    const parsed = reorderSchema.safeParse(request.body);
    if (!parsed.success) return error(reply, 400, parsed.error.message);
    const project = projectFor(app, parsed.data.projectId);
    if (!project) return error(reply, 404, `Unknown project ID: ${parsed.data.projectId}`);
    try {
      const items = new QueueStore(app.db!.getDatabase()).reorder(project.id, parsed.data.queueIds);
      return reply.send({
        data: { projectId: project.id, items: await withDiskStatus(project.path, items) },
      });
    } catch (cause) {
      return error(reply, 400, cause instanceof Error ? cause.message : String(cause));
    }
  });

  app.put<{ Params: { queueId: string } }>(
    '/api/queue/:queueId/pipeline',
    async (request, reply) => {
      const parsed = assignSchema.safeParse(request.body);
      if (!parsed.success) return error(reply, 400, parsed.error.message);
      const project = projectFor(app, parsed.data.projectId);
      if (!project) return error(reply, 404, `Unknown project ID: ${parsed.data.projectId}`);
      try {
        const items = new QueueStore(app.db!.getDatabase()).assignPipeline(
          project.id,
          request.params.queueId,
          parsed.data.pipelineId,
        );
        return reply.send({
          data: { projectId: project.id, items: await withDiskStatus(project.path, items) },
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return error(reply, message.startsWith('Unknown queue item') ? 404 : 400, message);
      }
    },
  );

  app.delete<{ Params: { queueId: string }; Querystring: { projectId?: string } }>(
    '/api/queue/:queueId',
    async (request, reply) => {
      const project = projectFor(app, request.query.projectId);
      if (!project) return error(reply, 404, 'Project not found or no active project');
      try {
        const items = new QueueStore(app.db!.getDatabase()).remove(
          project.id,
          request.params.queueId,
        );
        return reply.send({
          data: { projectId: project.id, items: await withDiskStatus(project.path, items) },
        });
      } catch (cause) {
        return error(reply, 404, cause instanceof Error ? cause.message : String(cause));
      }
    },
  );
};
