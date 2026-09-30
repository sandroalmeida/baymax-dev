import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { probeAllHarnesses } from '../../supervisor/detector.js';
import { probeAllHomeLabServers } from '../../supervisor/homelabProbe.js';
import { getModelCatalog, refreshModelCatalog } from '../../supervisor/modelDiscovery.js';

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
  app.get('/homelab/health', homelabHealthHandler);
};
