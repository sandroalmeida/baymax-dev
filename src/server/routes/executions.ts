import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { ExecutionStore, MAX_EXECUTION_LIMIT } from '../../db/executions.js';
import { getTranscriptsDir } from '../../db/paths.js';
import { MAX_TRANSCRIPT_LIMIT, readTranscript } from '../../orchestrator/transcript.js';

const listQuerySchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  taskId: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_EXECUTION_LIMIT).optional(),
});

const transcriptQuerySchema = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_TRANSCRIPT_LIMIT).optional(),
});

/** Read-only access to the execution records the queue run writes. */
export const executionsRoutes: FastifyPluginAsync = async (app) => {
  const unavailable = {
    error: {
      code: 'DATABASE_UNAVAILABLE',
      message: 'Execution records are unavailable',
      statusCode: 503,
    },
  };

  app.get('/api/executions', async (request, reply) => {
    if (!app.db) return reply.status(503).send(unavailable);
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: { code: 'BAD_REQUEST', message: parsed.error.message, statusCode: 400 } });
    }
    return reply.send({ data: new ExecutionStore(app.db.getDatabase()).list(parsed.data) });
  });

  app.get<{ Params: { id: string } }>('/api/executions/:id', async (request, reply) => {
    if (!app.db) return reply.status(503).send(unavailable);
    const record = new ExecutionStore(app.db.getDatabase()).get(request.params.id);
    if (!record) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Unknown execution ID: ${request.params.id}`,
          statusCode: 404,
        },
      });
    }
    return reply.send({ data: record });
  });

  /**
   * An execution's saved output, in pages by sequence number. The file is found from the
   * execution record's own ID, so an ID that names no execution never reaches the file system.
   */
  app.get<{ Params: { id: string } }>('/api/executions/:id/transcript', async (request, reply) => {
    if (!app.db) return reply.status(503).send(unavailable);
    const record = new ExecutionStore(app.db.getDatabase()).get(request.params.id);
    if (!record) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Unknown execution ID: ${request.params.id}`,
          statusCode: 404,
        },
      });
    }
    const parsed = transcriptQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: { code: 'BAD_REQUEST', message: parsed.error.message, statusCode: 400 } });
    }
    const directory = app.drainCoordinator?.transcriptsDir ?? getTranscriptsDir(app.db.dbPath);
    const page = directory
      ? readTranscript(directory, record.id, parsed.data)
      : { lines: [], lastSeq: parsed.data.after ?? 0, hasMore: false, size: 0 };
    return reply.send({
      data: { executionId: record.id, running: record.state === 'running', ...page },
    });
  });
};
