import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { SettingsStore } from '../../db/settings.js';

const settingsSchema = z.object({ maxRunningProjects: z.number().int().min(1) }).strict();

/** Daemon-wide settings: the limit on projects with a queue run under way at once. */
export const settingsRoutes: FastifyPluginAsync = async (app) => {
  const unavailable = {
    error: { code: 'DATABASE_UNAVAILABLE', message: 'Database is unavailable', statusCode: 503 },
  };

  app.get('/api/settings', async (_request, reply) => {
    if (!app.db) return reply.status(503).send(unavailable);
    const settings = new SettingsStore(app.db.getDatabase());
    return reply.send({ data: { maxRunningProjects: settings.maxRunningProjects } });
  });

  // Lowering the limit stops no run under way; it only refuses further starts.
  app.put('/api/settings', async (request, reply) => {
    if (!app.db) return reply.status(503).send(unavailable);
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: 'The limit on running projects must be a whole number of at least 1',
          statusCode: 400,
        },
      });
    }
    const settings = new SettingsStore(app.db.getDatabase());
    settings.setMaxRunningProjects(parsed.data.maxRunningProjects);
    return reply.send({ data: { maxRunningProjects: settings.maxRunningProjects } });
  });
};
