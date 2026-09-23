import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { probeAllHarnesses } from '../../supervisor/detector.js';

export const harnessesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const handler = async (_request: FastifyRequest, reply: FastifyReply) => {
    const results = await probeAllHarnesses();
    return reply.status(200).send(results);
  };

  app.get('/api/harnesses', handler);
  app.get('/harnesses', handler);
};
