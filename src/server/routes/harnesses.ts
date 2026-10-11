import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { probeAllHarnesses } from '../../supervisor/detector.js';
import { probeAllHomeLabServers } from '../../supervisor/homelabProbe.js';
import { z } from 'zod';
import { HarnessModelStore } from '../../db/harnessModels.js';
import { SUPPORTED_HARNESSES, UnsupportedHarnessError } from '../../orchestrator/phases/refine.js';
import { getModelCatalog, refreshModelCatalog } from '../../supervisor/modelDiscovery.js';
import { verifyCatalogModel } from '../../supervisor/modelVerification.js';
import { agyEffortProblem } from '../../types/agy.js';
import { openCodeModelProblem, openCodeSettingProblem } from '../../supervisor/opencodeModels.js';

const modelRequestSchema = z.object({
  harness: z.string().trim().min(1, 'harness is required'),
  model: z.string().trim().min(1, 'model is required'),
  effort: z.string().trim().min(1).optional(),
});

export const harnessesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const handler = async (_request: FastifyRequest, reply: FastifyReply) => {
    const results = await probeAllHarnesses();
    return reply.status(200).send(results);
  };

  const homelabHealthHandler = async (_request: FastifyRequest, reply: FastifyReply) => {
    const summary = await probeAllHomeLabServers();
    return reply.status(200).send(summary);
  };

  app.get('/api/harnesses', handler);
  app.get('/harnesses', handler);
  app.get('/api/homelab/health', homelabHealthHandler);

  const noDatabase = (reply: FastifyReply) =>
    reply.status(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Database manager is not initialized',
        statusCode: 500,
      },
    });

  /** GET /api/harnesses/models — the model catalog: per harness, its efforts and models. */
  app.get('/api/harnesses/models', async (_request: FastifyRequest, reply: FastifyReply) => {
    if (!app.db) return noDatabase(reply);
    return reply.status(200).send({ data: getModelCatalog(app.db.getDatabase()) });
  });

  /** POST /api/harnesses/models/refresh — asks every source again, then returns the catalog. */
  app.post(
    '/api/harnesses/models/refresh',
    async (_request: FastifyRequest, reply: FastifyReply) => {
      if (!app.db) return noDatabase(reply);
      const catalog = await refreshModelCatalog(app.db.getDatabase(), app.modelDiscovery);
      return reply.status(200).send({ data: catalog });
    },
  );

  const badRequest = (reply: FastifyReply, message: string, statusCode = 400) =>
    reply.status(statusCode).send({
      error: { code: statusCode === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message, statusCode },
    });

  const parseModelRequest = (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = modelRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      badRequest(
        reply,
        parsed.error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '),
      );
      return null;
    }
    if (!SUPPORTED_HARNESSES.includes(parsed.data.harness.toLowerCase())) {
      badRequest(reply, new UnsupportedHarnessError(parsed.data.harness).message);
      return null;
    }
    if (parsed.data.harness.toLowerCase() === 'agy') {
      const problem = agyEffortProblem(parsed.data.effort);
      if (problem) {
        badRequest(reply, problem);
        return null;
      }
    }
    if (parsed.data.harness.toLowerCase() === 'opencode') {
      const entry = app.db
        ? new HarnessModelStore(app.db.getDatabase()).get('opencode', parsed.data.model)
        : null;
      const problem =
        openCodeModelProblem(parsed.data.model) ??
        (entry ? openCodeSettingProblem(entry, parsed.data.effort) : null);
      if (problem) {
        badRequest(reply, problem);
        return null;
      }
    }
    return parsed.data;
  };

  /**
   * POST /api/harnesses/models — registers a model and runs its test call. A model the harness
   * rejects still answers 200: the request worked, and the entry says `failed` and why.
   */
  app.post('/api/harnesses/models', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!app.db) return noDatabase(reply);
    const input = parseModelRequest(request, reply);
    if (!input) return;
    new HarnessModelStore(app.db.getDatabase()).register(input.harness, input.model);
    const entry = await verifyCatalogModel(app.db.getDatabase(), input, app.modelVerification);
    return reply.status(200).send({ data: entry });
  });

  /** POST /api/harnesses/models/verify — runs the test call again for a catalog model. */
  app.post('/api/harnesses/models/verify', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!app.db) return noDatabase(reply);
    const input = parseModelRequest(request, reply);
    if (!input) return;
    if (!new HarnessModelStore(app.db.getDatabase()).get(input.harness, input.model)) {
      return badRequest(
        reply,
        `Model "${input.model}" is not in the ${input.harness} catalog; register it first`,
        404,
      );
    }
    const entry = await verifyCatalogModel(app.db.getDatabase(), input, app.modelVerification);
    return reply.status(200).send({ data: entry });
  });
  app.get('/homelab/health', homelabHealthHandler);
};
