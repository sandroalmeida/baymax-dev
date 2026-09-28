import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PipelineStore } from '../../db/pipelines.js';
import { stageOverridesSchema, stageParametersSchema } from '../../orchestrator/stageParameters.js';

export const stageConfigSchema = z.object({
  harness: z.string().trim().min(1, 'Harness is required'),
  model: z.string().trim().min(1, 'Model is required'),
  effort: z.string().trim().min(1).optional(),
  parameters: stageParametersSchema.optional(),
});

export const updateStageConfigSchema = z.object({
  harness: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: z.string().trim().min(1).optional(),
  parameters: stageParametersSchema.optional(),
});

export const createPipelineSchema = z.object({
  name: z.string().trim().min(1, 'Pipeline name is required and cannot be empty'),
  description: z.string().trim().optional(),
  refine: stageConfigSchema,
  implement: stageConfigSchema,
  review: stageConfigSchema,
  rework: stageConfigSchema,
  stageOverrides: stageOverridesSchema.optional(),
  isDefault: z.boolean().optional(),
  isBuiltin: z.boolean().optional(),
});

export const updatePipelineSchema = z
  .object({
    name: z.string().trim().min(1, 'Pipeline name cannot be empty').optional(),
    description: z.string().trim().optional(),
    refine: updateStageConfigSchema.optional(),
    implement: updateStageConfigSchema.optional(),
    review: updateStageConfigSchema.optional(),
    rework: updateStageConfigSchema.optional(),
    stageOverrides: stageOverridesSchema.optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();

export const clonePipelineSchema = z.object({
  name: z.string().trim().min(1).optional(),
});

interface PipelineParams {
  id: string;
}

export const pipelinesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // A running drain reads each item's pipeline when it starts; edits must not retarget it.
  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'GET' && app.drainCoordinator?.isRunning) {
      return reply.status(409).send({
        error: {
          code: 'QUEUE_RUNNING',
          message: 'Cannot change pipelines during an active queue run',
          statusCode: 409,
        },
      });
    }
  });

  const getStore = (reply: FastifyReply): PipelineStore | null => {
    if (!app.db) {
      reply.status(500).send({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Database manager is not initialized',
          statusCode: 500,
        },
      });
      return null;
    }
    return new PipelineStore(app.db.getDatabase());
  };

  /**
   * GET /api/pipelines - List all saved pipeline presets
   */
  app.get('/api/pipelines', async (_request, reply: FastifyReply) => {
    const store = getStore(reply);
    if (!store) return;

    const pipelines = store.listPipelines();
    return reply.status(200).send({
      data: pipelines,
    });
  });

  /**
   * GET /api/pipelines/:id - Retrieve a single pipeline preset
   */
  app.get(
    '/api/pipelines/:id',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;

      const { id } = request.params;
      const pipeline = store.getPipeline(id);

      if (!pipeline) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Pipeline preset "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      return reply.status(200).send({
        data: pipeline,
      });
    },
  );

  /**
   * POST /api/pipelines - Create a new pipeline preset
   */
  app.post('/api/pipelines', async (request: FastifyRequest, reply: FastifyReply) => {
    const store = getStore(reply);
    if (!store) return;

    const parseResult = createPipelineSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: parseResult.error.errors
            .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
            .join('; '),
          statusCode: 400,
        },
      });
    }

    try {
      const created = store.createPipeline(parseResult.data);
      return reply.status(201).send({
        data: created,
      });
    } catch (err) {
      const message = (err as Error).message;
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message,
          statusCode: 400,
        },
      });
    }
  });

  /**
   * PUT /api/pipelines/:id - Update an existing pipeline preset
   */
  app.put(
    '/api/pipelines/:id',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;

      const { id } = request.params;
      const existing = store.getPipeline(id);
      if (!existing) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Pipeline preset "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      const parseResult = updatePipelineSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: parseResult.error.errors
              .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
              .join('; '),
            statusCode: 400,
          },
        });
      }

      try {
        const updated = store.updatePipeline(id, parseResult.data);
        return reply.status(200).send({
          data: updated,
        });
      } catch (err) {
        const message = (err as Error).message;
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message,
            statusCode: 400,
          },
        });
      }
    },
  );

  /**
   * DELETE /api/pipelines/:id - Remove a custom pipeline preset
   */
  app.delete(
    '/api/pipelines/:id',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;

      const { id } = request.params;
      const existing = store.getPipeline(id);
      if (!existing) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Pipeline preset "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      if (existing.isBuiltin) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: `Cannot delete built-in pipeline preset "${existing.name}"`,
            statusCode: 400,
          },
        });
      }

      try {
        const deleted = store.deletePipeline(id);
        return reply.status(200).send({
          data: {
            deleted,
            id,
          },
        });
      } catch (err) {
        const message = (err as Error).message;
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message,
            statusCode: 400,
          },
        });
      }
    },
  );

  /**
   * POST /api/pipelines/:id/default - Set as default pipeline preset
   */
  app.post(
    '/api/pipelines/:id/default',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;

      const { id } = request.params;
      const existing = store.getPipeline(id);
      if (!existing) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Pipeline preset "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      try {
        const updated = store.setDefaultPipeline(id);
        return reply.status(200).send({
          data: updated,
        });
      } catch (err) {
        const message = (err as Error).message;
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message,
            statusCode: 400,
          },
        });
      }
    },
  );

  /**
   * POST /api/pipelines/:id/clone - Duplicate an existing pipeline preset
   */
  app.post(
    '/api/pipelines/:id/clone',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;

      const { id } = request.params;
      const existing = store.getPipeline(id);
      if (!existing) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Pipeline preset "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      const parseResult = clonePipelineSchema.safeParse(request.body ?? {});
      if (!parseResult.success) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: parseResult.error.errors
              .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
              .join('; '),
            statusCode: 400,
          },
        });
      }

      try {
        const cloned = store.clonePipeline(id, parseResult.data?.name);
        return reply.status(201).send({
          data: cloned,
        });
      } catch (err) {
        const message = (err as Error).message;
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message,
            statusCode: 400,
          },
        });
      }
    },
  );
};
