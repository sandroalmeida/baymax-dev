import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { DrainResolveError, DrainStartError } from '../../orchestrator/drainCoordinator.js';
import { lookupProjectRun } from '../runLookup.js';

type ProjectRequest = FastifyRequest<{ Params: { id: string } }>;

const unavailable = {
  error: {
    code: 'DATABASE_UNAVAILABLE',
    message: 'Queue execution is unavailable',
    statusCode: 503,
  },
};

// Every control names the project whose run it acts on; none falls back to an implicit run.
export const queueExecutionRoutes: FastifyPluginAsync = async (app) => {
  // A list, not a control: each project's run with its halt, so a client finds a run under way in a
  // project it is not showing.
  app.get('/api/runs', async (_request, reply) => {
    if (!app.runManager) return reply.status(503).send(unavailable);
    return reply.send({
      data: app.runManager.runs().map((coordinator) => ({
        run: coordinator.getStatus(),
        halt: coordinator.haltSupervisor.currentHalt ?? null,
      })),
    });
  });

  app.get('/api/projects/:id/run', async (request: ProjectRequest, reply) => {
    const found = lookupProjectRun(app, request.params.id, 404);
    if ('refusal' in found)
      return reply.status(found.refusal.statusCode).send({ error: found.refusal });
    return reply.send({ data: found.coordinator.getStatus() });
  });

  // Whether Start would be refused now, and why, in the words a refused start uses. Advisory.
  app.get('/api/projects/:id/run/availability', async (request: ProjectRequest, reply) => {
    if (!app.runManager) return reply.status(503).send(unavailable);
    const availability = await app.runManager.startAvailability(request.params.id);
    if (!availability) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Unknown project ID: ${request.params.id}`,
          statusCode: 404,
        },
      });
    }
    return reply.send({ data: availability });
  });

  app.post('/api/projects/:id/run/start', async (request: ProjectRequest, reply) => {
    if (!app.runManager) return reply.status(503).send(unavailable);
    try {
      // Through the run manager: the project's own coordinator, after the repository lock and
      // the limit on running projects.
      const status = await app.runManager.start(request.params.id);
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
    app.post(`/api/projects/:id/run/${action}`, async (request: ProjectRequest, reply) => {
      const found = lookupProjectRun(app, request.params.id, 409);
      if ('refusal' in found)
        return reply.status(found.refusal.statusCode).send({ error: found.refusal });
      try {
        const status = action === 'pause' ? found.coordinator.pause() : found.coordinator.resume();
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
