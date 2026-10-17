import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { DrainResolveError, DrainStartError } from '../../orchestrator/drainCoordinator.js';

const startSchema = z.object({ projectId: z.string().trim().min(1) });

export const queueExecutionRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/queue/execution', async (_request, reply) => {
    if (!app.drainCoordinator) {
      return reply.status(503).send({
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'Queue execution is unavailable',
          statusCode: 503,
        },
      });
    }
    return reply.send({ data: app.drainCoordinator.getStatus() });
  });

  app.post('/api/queue/start', async (request, reply) => {
    if (!app.drainCoordinator) {
      return reply.status(503).send({
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'Queue execution is unavailable',
          statusCode: 503,
        },
      });
    }
    const parsed = startSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: { code: 'BAD_REQUEST', message: parsed.error.message, statusCode: 400 } });
    }
    try {
      // Through the run manager: the project's own coordinator, after the repository lock and
      // the limit on running projects.
      const status = app.runManager
        ? await app.runManager.start(parsed.data.projectId)
        : await app.drainCoordinator.start(parsed.data.projectId);
      return reply.status(202).send({ data: status });
    } catch (error) {
      const statusCode = error instanceof DrainStartError ? error.statusCode : 500;
      return reply.status(statusCode).send({
        error: {
          code:
            statusCode === 404
              ? 'NOT_FOUND'
              : statusCode === 409
                ? 'CONFLICT'
                : statusCode === 503
                  ? 'SERVICE_UNAVAILABLE'
                  : 'INTERNAL_SERVER_ERROR',
          message: error instanceof Error ? error.message : String(error),
          statusCode,
          // A start refused over skills lists them, so the UI need not read the sentence.
          ...(error instanceof DrainStartError && error.skills ? { skills: error.skills } : {}),
          // A start refused over modes lists the stages that cannot write, the same way.
          ...(error instanceof DrainStartError && error.stages ? { stages: error.stages } : {}),
        },
      });
    }
  });

  // Pause takes effect at the next phase boundary; the running phase finishes and nothing is killed.
  for (const action of ['pause', 'resume'] as const) {
    app.post(`/api/queue/${action}`, async (_request, reply) => {
      if (!app.drainCoordinator) {
        return reply.status(503).send({
          error: {
            code: 'DATABASE_UNAVAILABLE',
            message: 'Queue execution is unavailable',
            statusCode: 503,
          },
        });
      }
      try {
        const status =
          action === 'pause' ? app.drainCoordinator.pause() : app.drainCoordinator.resume();
        return reply.send({ data: status });
      } catch (error) {
        const statusCode = error instanceof DrainResolveError ? error.statusCode : 500;
        return reply.status(statusCode).send({
          error: {
            code: statusCode === 409 ? 'CONFLICT' : 'INTERNAL_SERVER_ERROR',
            message: error instanceof Error ? error.message : String(error),
            statusCode,
          },
        });
      }
    });
  }
};
