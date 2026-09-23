import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { APP_VERSION, type DatabaseStatus, type HealthResponse } from '../types.js';

export const healthRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const handler = async (_request: FastifyRequest, reply: FastifyReply) => {
    let dbStatus: DatabaseStatus = 'disconnected';
    let isHealthy = false;

    if (app.db) {
      try {
        const db = app.db.getDatabase();
        const row = db.prepare('SELECT 1 as result').get() as { result?: number } | undefined;
        if (row && row.result === 1) {
          dbStatus = 'connected';
          isHealthy = true;
        } else {
          dbStatus = 'error';
        }
      } catch {
        dbStatus = 'error';
      }
    }

    const payload: HealthResponse = {
      status: isHealthy ? 'ok' : 'degraded',
      version: APP_VERSION,
      uptimeSeconds: Number(process.uptime().toFixed(3)),
      dbStatus,
      timestamp: new Date().toISOString(),
    };

    const statusCode = isHealthy ? 200 : 503;
    return reply.status(statusCode).send(payload);
  };

  app.get('/api/health', handler);
  app.get('/health', handler);
};
