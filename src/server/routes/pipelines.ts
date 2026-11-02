import { ClaudeConnectionRegistry } from '../../supervisor/claudeConnections.js';
import { claudeModelKey } from '../../types/claudeConnection.js';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PipelineStore } from '../../db/pipelines.js';
import { homeLabModelKey } from '../../db/homeLabServers.js';
import { normalizeEndpointUrl } from '../../supervisor/adapters/homelab.js';
import { effectiveHomeLabEndpoint } from '../../types/homeLabRoute.js';
import { HarnessModelStore } from '../../db/harnessModels.js';
import { ProjectStore } from '../../db/projects.js';
import { QueueStore } from '../../db/queue.js';
import { SkillStore } from '../../db/skills.js';
import { SUPPORTED_HARNESSES, UnsupportedHarnessError } from '../../orchestrator/phases/refine.js';
import type { PipelineRecord } from '../../db/types.js';
import { stageOverridesSchema, stageParametersSchema } from '../../orchestrator/stageParameters.js';
import { openCodeModelProblem, openCodeSettingProblem } from '../../supervisor/opencodeModels.js';

/**
 * A stage's sandbox: one of its harness's listed modes, checked against the harness when the stage
 * is saved (`validateStageConfig`), since the list depends on it. It is a value from a fixed list,
 * never arguments. Null means none: on an update it clears a saved one.
 */
const sandboxSchema = z.string().trim().min(1).nullable().optional();

/** A stage's skill: the key of a stored skill. Whether the key exists is checked on the save. */
const skillSchema = z
  .string({ required_error: 'Skill is required' })
  .trim()
  .min(1, 'Skill is required');

export const stageConfigSchema = z
  .object({
    harness: z.string().trim().min(1, 'Harness is required'),
    model: z.string().trim().min(1, 'Model is required'),
    effort: z.string().trim().min(1).optional(),
    sandbox: sandboxSchema.transform((value) => value ?? undefined),
    browserEndpoint: z.boolean().optional(),
    skill: skillSchema,
    parameters: stageParametersSchema.optional(),
  })
  .strict();

export const updateStageConfigSchema = z
  .object({
    harness: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).nullable().optional(),
    sandbox: sandboxSchema,
    browserEndpoint: z.boolean().optional(),
    // Left out, the stage keeps its skill; a stage cannot be saved without one.
    skill: skillSchema.optional(),
    parameters: stageParametersSchema.optional(),
  })
  .strict();

export const maxReviewRoundsSchema = z
  .number()
  .int('maxReviewRounds must be an integer')
  .min(1, 'maxReviewRounds must be at least 1');

export const createPipelineSchema = z.object({
  name: z.string().trim().min(1, 'Pipeline name is required and cannot be empty'),
  description: z.string().trim().optional(),
  refine: stageConfigSchema,
  implement: stageConfigSchema,
  review: stageConfigSchema,
  rework: stageConfigSchema,
  stageOverrides: stageOverridesSchema.optional(),
  maxReviewRounds: maxReviewRoundsSchema.optional(),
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
    maxReviewRounds: maxReviewRoundsSchema.optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();

export const archiveRequestSchema = z.object({
  newDefaultId: z.string().trim().min(1).optional(),
});

export const clonePipelineSchema = z.object({
  name: z.string().trim().min(1).optional(),
});

const STAGES = ['refine', 'implement', 'review', 'rework'] as const;
type StageName = (typeof STAGES)[number];

/**
 * A stage may only name a model the catalog knows whose latest test call did not fail. Only the
 * stages a request sets are checked, so a pipeline still naming a retired model stays editable.
 */
export function catalogModelProblem(
  catalog: HarnessModelStore,
  requested: Partial<
    Record<
      StageName,
      | {
          harness?: string;
          model?: string;
          effort?: string | null;
          parameters?: Record<string, unknown>;
        }
      | undefined
    >
  > & { stageOverrides?: PipelineRecord['stageOverrides'] },
  existing?: PipelineRecord,
  claudeConnections = new ClaudeConnectionRegistry(),
): string | null {
  for (const stage of STAGES) {
    const change = requested[stage] ?? {};
    if (
      change.harness === undefined &&
      change.model === undefined &&
      change.effort === undefined &&
      change.parameters === undefined &&
      requested.stageOverrides?.[stage] === undefined
    )
      continue;
    const harness = (change.harness ?? existing?.[stage].harness ?? '').trim();
    const model = (change.model ?? existing?.[stage].model ?? '').trim();
    const identityChanged = change.harness !== undefined || change.model !== undefined;
    if (
      !identityChanged &&
      !['opencode', 'homelab', 'claude', 'claude-code'].includes(harness.toLowerCase())
    )
      continue;
    let entry = catalog.get(harness, model);
    // The store replaces a phase's parameter object: new inline parameters win over a
    // new top-level override, which wins over that phase's saved parameters.
    const parameters =
      change.parameters ??
      requested.stageOverrides?.[stage] ??
      existing?.[stage].parameters ??
      existing?.stageOverrides?.[stage];
    if (parameters?.connection && !['claude', 'claude-code'].includes(harness.toLowerCase()))
      return `Stage "${stage}": connection selectors are only supported for Claude`;
    if (['claude', 'claude-code'].includes(harness.toLowerCase())) {
      const connection = String(parameters?.connection ?? 'subscription');
      const before = existing?.[stage];
      const beforeConnection = String(
        (before?.parameters ?? existing?.stageOverrides?.[stage])?.connection ?? 'subscription',
      );
      const sameSelection =
        before &&
        before.harness === harness &&
        before.model === model &&
        beforeConnection === connection;
      try {
        const profile = claudeConnections.profile(connection);
        if (profile.billingMode === 'api') {
          entry = catalog.get('claude', claudeModelKey(connection, model));
          const route = entry?.capabilities?.claudeRoute;
          if (
            !route ||
            entry?.stale ||
            route.connectionId !== connection ||
            route.apiModel !== model ||
            route.revision !== claudeConnections.revision(connection) ||
            entry?.capabilities?.lifecycle === 'retired'
          ) {
            if (sameSelection) continue;
            return `Stage "${stage}": selected Claude API connection/model is unavailable; refresh discovery and choose a current model`;
          }
        } else if (model.startsWith('claude:')) {
          return `Stage "${stage}": choose a subscription model alias rather than an API catalog identity`;
        } else {
          // Legacy claude-code registrations keep their verification history and identity.
          entry ??= catalog.get('claude', model);
        }
      } catch {
        if (sameSelection) continue;
        return `Stage "${stage}": Claude connection is unavailable; repair trusted local configuration`;
      }
    }
    const local = Boolean(
      parameters?.server || parameters?.endpoint || parameters?.endpointUrl || parameters?.baseUrl,
    );
    if (['opencode', 'homelab'].includes(harness.toLowerCase()) && parameters?.server) {
      entry = catalog.get('homelab', homeLabModelKey(String(parameters.server), model));
      const endpoint = effectiveHomeLabEndpoint(parameters);
      let normalizedEndpoint: string | undefined;
      try {
        normalizedEndpoint = endpoint ? normalizeEndpointUrl(String(endpoint)) : undefined;
      } catch {
        return `Stage "${stage}": select an HTTP(S) endpoint without embedded credentials, query or fragment`;
      }
      const sameSelection =
        existing &&
        existing[stage].model === model &&
        existing[stage].harness === harness &&
        JSON.stringify(parameters) ===
          JSON.stringify(existing[stage].parameters ?? existing.stageOverrides?.[stage]);
      if (
        (!entry ||
          entry.stale ||
          !endpoint ||
          entry.capabilities?.localRoute?.endpointUrl !== normalizedEndpoint) &&
        !sameSelection
      )
        return `Stage "${stage}": selected server/model route is unavailable; refresh discovery and choose a current model and endpoint`;
      if (sameSelection && (!entry || entry.stale)) continue;
    }
    if (harness.toLowerCase() === 'opencode' && !local) {
      if (
        entry?.stale &&
        (!existing || existing[stage].harness !== harness || existing[stage].model !== model)
      )
        return `Stage "${stage}": OpenCode model "${model}" is no longer available in its provider listing; choose a current model`;
      const effort =
        change.effort === null ? undefined : (change.effort ?? existing?.[stage].effort);
      const problem =
        openCodeModelProblem(model) ?? (entry ? openCodeSettingProblem(entry, effort) : null);
      if (problem) return `Stage "${stage}": ${problem}`;
    }
    if (!entry) {
      // Registering would not help a harness Baymax cannot run: say that instead.
      if (!SUPPORTED_HARNESSES.includes(harness.toLowerCase())) {
        return `Stage "${stage}": ${new UnsupportedHarnessError(harness).message}`;
      }
      return `Stage "${stage}": model "${model}" is not in the ${harness} model catalog; register it first`;
    }
    if (entry.verificationStatus === 'failed') {
      return `Stage "${stage}": model "${model}" failed its ${harness} verification${entry.verificationError ? `: ${entry.verificationError}` : ''}`;
    }
  }
  return null;
}

/**
 * A stage may only name a skill the registry holds. Only the stages a request sets a skill for
 * are checked: no skill can be deleted, so a saved key is one that exists.
 */
export function stageSkillProblem(
  skills: SkillStore,
  requested: Partial<Record<StageName, { skill?: string } | undefined>>,
): string | null {
  for (const stage of STAGES) {
    const key = requested[stage]?.skill;
    if (key !== undefined && !skills.getSkill(key)) {
      return `Stage "${stage}": no skill with key "${key}"`;
    }
  }
  return null;
}

interface PipelineParams {
  id: string;
}

export const pipelinesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // No lock while a queue runs: each task runs on the snapshot it took when it started.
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
   * GET /api/pipelines - List active pipeline presets; `?includeArchived=true` adds archived ones.
   */
  app.get(
    '/api/pipelines',
    async (
      request: FastifyRequest<{ Querystring: { includeArchived?: string } }>,
      reply: FastifyReply,
    ) => {
      const store = getStore(reply);
      if (!store) return;

      const pipelines = store.listPipelines({
        includeArchived: request.query?.includeArchived === 'true',
      });
      return reply.status(200).send({
        data: pipelines,
      });
    },
  );

  const notFound = (reply: FastifyReply, id: string) =>
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: `Pipeline preset "${id}" not found`, statusCode: 404 },
    });
  const badRequest = (reply: FastifyReply, message: string) =>
    reply.status(400).send({ error: { code: 'BAD_REQUEST', message, statusCode: 400 } });

  /**
   * GET /api/pipelines/:id/archive-preview - The waiting tasks archiving would remove, by project
   */
  app.get(
    '/api/pipelines/:id/archive-preview',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;
      const pipeline = store.getPipeline(request.params.id);
      if (!pipeline) return notFound(reply, request.params.id);
      const db = app.db!.getDatabase();
      const projects = new ProjectStore(db);
      const waiting = new QueueStore(db).waitingForPipeline(pipeline.id);
      const grouped = new Map<string, { queueId: string; id: string; title: string }[]>();
      for (const item of waiting) {
        grouped.set(item.projectId, [
          ...(grouped.get(item.projectId) ?? []),
          { queueId: item.queueId, id: item.id, title: item.title },
        ]);
      }
      return reply.status(200).send({
        data: {
          isDefault: pipeline.isDefault,
          projects: [...grouped].map(([projectId, tasks]) => ({
            projectId,
            projectName: projects.getProject(projectId)?.name ?? projectId,
            tasks,
          })),
        },
      });
    },
  );

  /**
   * POST /api/pipelines/:id/archive - Archive a pipeline and remove its waiting queue items, in one
   * transaction. Archiving the default needs `newDefaultId`, which becomes the default first.
   */
  app.post(
    '/api/pipelines/:id/archive',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;
      const parsed = archiveRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return badRequest(
          reply,
          parsed.error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '),
        );
      }
      const pipeline = store.getPipeline(request.params.id);
      if (!pipeline) return notFound(reply, request.params.id);
      if (pipeline.archivedAt)
        return badRequest(reply, `Pipeline "${pipeline.name}" is already archived`);
      const { newDefaultId } = parsed.data;
      if (pipeline.isDefault) {
        const next = newDefaultId ? store.getPipeline(newDefaultId) : null;
        if (!newDefaultId) {
          return badRequest(
            reply,
            `"${pipeline.name}" is the default pipeline; choose a new default first`,
          );
        }
        if (!next || next.id === pipeline.id || next.archivedAt) {
          return badRequest(reply, 'The new default must be another active pipeline');
        }
      }
      const db = app.db!.getDatabase();
      const queue = new QueueStore(db);
      try {
        const result = db.transaction(() => {
          if (pipeline.isDefault) store.setDefaultPipeline(newDefaultId!);
          const removedTasks = queue.removeWaitingForPipeline(pipeline.id);
          return { pipeline: store.archivePipeline(pipeline.id), removedTasks };
        })();
        return reply.status(200).send({ data: result });
      } catch (error) {
        return badRequest(reply, error instanceof Error ? error.message : String(error));
      }
    },
  );

  /**
   * POST /api/pipelines/:id/unarchive - Restore an archived pipeline preset
   */
  app.post(
    '/api/pipelines/:id/unarchive',
    async (request: FastifyRequest<{ Params: PipelineParams }>, reply: FastifyReply) => {
      const store = getStore(reply);
      if (!store) return;
      const { id } = request.params;
      if (!store.getPipeline(id)) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Pipeline preset "${id}" not found`,
            statusCode: 404,
          },
        });
      }
      return reply.status(200).send({ data: store.unarchivePipeline(id) });
    },
  );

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

    const problem =
      catalogModelProblem(
        new HarnessModelStore(app.db!.getDatabase()),
        parseResult.data,
        undefined,
        new ClaudeConnectionRegistry(app.modelDiscovery?.claude),
      ) ?? stageSkillProblem(new SkillStore(app.db!.getDatabase()), parseResult.data);
    if (problem) {
      return reply.status(400).send({
        error: { code: 'BAD_REQUEST', message: problem, statusCode: 400 },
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

      const problem =
        catalogModelProblem(
          new HarnessModelStore(app.db!.getDatabase()),
          parseResult.data,
          existing,
          new ClaudeConnectionRegistry(app.modelDiscovery?.claude),
        ) ?? stageSkillProblem(new SkillStore(app.db!.getDatabase()), parseResult.data);
      if (problem) {
        return reply.status(400).send({
          error: { code: 'BAD_REQUEST', message: problem, statusCode: 400 },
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
