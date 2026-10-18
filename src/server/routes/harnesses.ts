import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { probeAllHarnesses } from '../../supervisor/detector.js';
import { probeAllHomeLabServers } from '../../supervisor/homelabProbe.js';
import { z } from 'zod';
import { HarnessModelStore } from '../../db/harnessModels.js';
import { SUPPORTED_HARNESSES, UnsupportedHarnessError } from '../../orchestrator/phases/refine.js';
import { HomeLabServerStore, MAX_CONCURRENT_PHASES_LIMIT } from '../../db/homeLabServers.js';
import {
  getModelCatalog,
  refreshModelCatalog,
  refreshHomeLabServers,
  affectedHomeLabPipelines,
} from '../../supervisor/modelDiscovery.js';
import { verifyCatalogModel } from '../../supervisor/modelVerification.js';
import { agyEffortProblem } from '../../types/agy.js';
import { openCodeModelProblem, openCodeSettingProblem } from '../../supervisor/opencodeModels.js';
import { ClaudeConnectionRegistry } from '../../supervisor/claudeConnections.js';
import { ClaudeConnectionStore } from '../../db/claudeConnections.js';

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
    const summary = app.db
      ? await refreshHomeLabServers(app.db.getDatabase(), app.modelDiscovery?.homelab)
      : await probeAllHomeLabServers();
    return reply.status(200).send(summary);
  };

  app.get('/api/harnesses', handler);
  app.get('/harnesses', handler);
  app.get('/api/homelab/health', homelabHealthHandler);
  app.get('/api/claude/connections', async (_request, reply) => {
    if (!app.db) return noDatabase(reply);
    try {
      return {
        data: new ClaudeConnectionStore(
          app.db.getDatabase(),
          new ClaudeConnectionRegistry(app.modelDiscovery?.claude),
        ).list(),
      };
    } catch {
      return reply
        .status(400)
        .send({ error: { message: 'Invalid local Claude connection configuration' } });
    }
  });

  const noDatabase = (reply: FastifyReply) =>
    reply.status(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Database manager is not initialized',
        statusCode: 500,
      },
    });

  app.get('/api/homelab/servers', async (_request, reply) => {
    if (!app.db) return noDatabase(reply);
    return { data: new HomeLabServerStore(app.db.getDatabase()).list() };
  });
  const serverSchema = z
    .object({
      id: z.string().optional(),
      name: z.string().min(1),
      url: z.string().url(),
      maxConcurrentPhases: z.number().int().min(1).max(MAX_CONCURRENT_PHASES_LIMIT).optional(),
    })
    .strict();
  const saveServer =
    (create: boolean) =>
    async (request: FastifyRequest<{ Params: { id?: string } }>, reply: FastifyReply) => {
      if (!app.db) return noDatabase(reply);
      const parsed = serverSchema.safeParse(request.body);
      if (!parsed.success || (!create && parsed.data.id !== undefined))
        return reply.status(400).send({
          error: {
            message: `Expected a server name, an HTTP(S) URL and, optionally, concurrent phases from 1 to ${MAX_CONCURRENT_PHASES_LIMIT}; IDs cannot be edited`,
          },
        });
      try {
        const store = new HomeLabServerStore(app.db.getDatabase());
        const server = store.save(
          create ? (parsed.data.id ?? '') : (request.params.id ?? ''),
          parsed.data.name,
          parsed.data.url,
          create,
          parsed.data.maxConcurrentPhases,
        );
        return reply.status(create ? 201 : 200).send({ data: server });
      } catch (error) {
        return reply
          .status(400)
          .send({ error: { message: error instanceof Error ? error.message : 'Invalid server' } });
      }
    };
  app.post('/api/homelab/servers', saveServer(true));
  app.put('/api/homelab/servers/:id', saveServer(false));
  app.post('/api/homelab/refresh', async (_request, reply) => {
    if (!app.db) return noDatabase(reply);
    const summary = await refreshHomeLabServers(app.db.getDatabase(), app.modelDiscovery?.homelab);
    return { data: summary, affectedPipelines: affectedHomeLabPipelines(app.db.getDatabase()) };
  });

  /** GET /api/harnesses/models — the model catalog: per harness, its efforts and models. */
  app.get('/api/harnesses/models', async (_request: FastifyRequest, reply: FastifyReply) => {
    if (!app.db) return noDatabase(reply);
    return reply
      .status(200)
      .send({ data: getModelCatalog(app.db.getDatabase(), app.modelDiscovery?.claude) });
  });

  /** POST /api/harnesses/models/refresh — asks every source again, then returns the catalog. */
  app.post(
    '/api/harnesses/models/refresh',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!app.db) return noDatabase(reply);
      const input = z
        .object({ automatic: z.boolean().optional() })
        .strict()
        .safeParse(request.body ?? {});
      if (!input.success)
        return reply
          .status(400)
          .send({ error: { message: 'Expected an optional automatic boolean' } });
      const catalog = await refreshModelCatalog(
        app.db.getDatabase(),
        app.modelDiscovery,
        input.data.automatic === true,
      );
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
    const entry = app.db
      ? new HarnessModelStore(app.db.getDatabase()).get(parsed.data.harness, parsed.data.model)
      : null;
    if (['claude', 'claude-code'].includes(parsed.data.harness.toLowerCase())) {
      const route = entry?.capabilities?.claudeRoute;
      try {
        if (
          (parsed.data.model.startsWith('claude:') && !route) ||
          (route &&
            (entry?.stale ||
              new ClaudeConnectionRegistry(app.modelDiscovery?.claude).revision(
                route.connectionId,
              ) !== route.revision))
        ) {
          badRequest(
            reply,
            'Claude API connection/model is unavailable or changed; refresh discovery',
          );
          return null;
        }
      } catch {
        badRequest(reply, 'Claude API connection is unavailable; repair trusted configuration');
        return null;
      }
    }
    if (entry?.capabilities?.localRoute && entry.stale) {
      badRequest(
        reply,
        'This server/model route is unavailable; refresh discovery and choose a current route',
      );
      return null;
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
    const entry = await verifyCatalogModel(app.db.getDatabase(), input, {
      claude: app.modelDiscovery?.claude,
      ...app.modelVerification,
    });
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
    const entry = await verifyCatalogModel(app.db.getDatabase(), input, {
      claude: app.modelDiscovery?.claude,
      ...app.modelVerification,
    });
    return reply.status(200).send({ data: entry });
  });
  app.get('/homelab/health', homelabHealthHandler);
};
