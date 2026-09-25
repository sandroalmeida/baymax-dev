import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { probeAllHarnesses } from '../../supervisor/detector.js';
import { probeAllHomeLabServers } from '../../supervisor/homelabProbe.js';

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
  app.get('/homelab/health', homelabHealthHandler);
};
