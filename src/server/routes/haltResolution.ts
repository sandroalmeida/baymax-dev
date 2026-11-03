import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { lookupProjectRun } from '../runLookup.js';
import { DrainResolveError } from '../../orchestrator/drainCoordinator.js';
import type { HaltResolutionAction } from '../../orchestrator/types.js';

interface ResolveRequestBody {
  action: unknown;
  taskId?: unknown;
  note?: unknown;
  answers?: unknown;
  reply?: unknown;
}

type ProjectRequest<Body = unknown> = FastifyRequest<{ Params: { id: string }; Body: Body }>;

export const haltResolutionRoutes: FastifyPluginAsync = async (app) => {
  /**
   * GET /api/projects/:id/run/halt
   * The halt condition of the named project's run: its active halt (if any) and its halt history.
   */
  app.get('/api/projects/:id/run/halt', async (request: ProjectRequest, reply: FastifyReply) => {
    const found = lookupProjectRun(app, request.params.id, 404);
    if ('refusal' in found)
      return reply.status(found.refusal.statusCode).send({ error: found.refusal });
    const haltSup = found.coordinator.haltSupervisor;
    const halt = haltSup.currentHalt ?? null;
    const budget = halt ? found.coordinator.budgetOfHalt(halt) : null;
    const currentHalt = halt && budget ? { ...halt, budget } : halt;
    return reply.status(200).send({
      data: {
        isHalted: haltSup.isHalted,
        // The run the halt holds, so a client looking at another project still finds it.
        projectId: currentHalt?.projectId ?? null,
        runId: currentHalt?.runId ?? null,
        currentHalt,
        haltCount: haltSup.haltHistory.length,
        history: haltSup.haltHistory,
      },
    });
  });

  /**
   * POST /api/projects/:id/run/resolve
   * Resolves the named project's halted run with an explicit developer action.
   */
  app.post(
    '/api/projects/:id/run/resolve',
    async (request: ProjectRequest<ResolveRequestBody>, reply: FastifyReply) => {
      const body = request.body;

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'Request body must be a valid JSON object.',
            statusCode: 400,
          },
        });
      }

      const { action, taskId, note, answers, reply: replyText } = body;

      const validActions: HaltResolutionAction[] = [
        'retry',
        'skip',
        'abort',
        'clarify',
        'approve',
        'reply',
        'add_budget',
        'extra_round',
      ];
      if (
        !action ||
        typeof action !== 'string' ||
        !validActions.includes(action as HaltResolutionAction)
      ) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message:
              "Invalid resolution action. Must be 'retry', 'skip', 'abort', 'clarify', 'approve', 'reply', 'add_budget', or 'extra_round'.",
            statusCode: 400,
          },
        });
      }

      if (taskId !== undefined && typeof taskId !== 'string') {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'Field "taskId" must be a string if provided.',
            statusCode: 400,
          },
        });
      }

      if (note !== undefined && typeof note !== 'string') {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'Field "note" must be a string if provided.',
            statusCode: 400,
          },
        });
      }

      if (
        answers !== undefined &&
        (!Array.isArray(answers) || answers.some((answer) => typeof answer !== 'string'))
      ) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'Field "answers" must be an array of strings if provided.',
            statusCode: 400,
          },
        });
      }

      if (replyText !== undefined && typeof replyText !== 'string') {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'Field "reply" must be a string if provided.',
            statusCode: 400,
          },
        });
      }

      const resolutionAction = action as HaltResolutionAction;
      // The named project's run is the authority: it records the action, applies it, and refuses
      // what it cannot apply. The response reports what actually happened.
      const found = lookupProjectRun(app, request.params.id, 409);
      if ('refusal' in found)
        return reply.status(found.refusal.statusCode).send({ error: found.refusal });
      try {
        const outcome = await found.coordinator.resolve({
          action: resolutionAction,
          taskId: typeof taskId === 'string' ? taskId.trim() || undefined : undefined,
          note: typeof note === 'string' ? note.trim() || undefined : undefined,
          answers: answers as string[] | undefined,
          reply: typeof replyText === 'string' ? replyText : undefined,
        });
        return reply.status(200).send({
          data: {
            action: outcome.action,
            resolved: true,
            timestamp: new Date().toISOString(),
            taskId: outcome.previousHalt?.taskId,
            note: typeof note === 'string' ? note.trim() : undefined,
            message: outcome.message,
            // On a clarify only: whether the refine session that asked was continued.
            session: outcome.session,
            previousHalt: outcome.previousHalt,
            run: outcome.status,
          },
        });
      } catch (error) {
        const statusCode = error instanceof DrainResolveError ? error.statusCode : 500;
        return reply.status(statusCode).send({
          error: {
            code:
              statusCode === 400
                ? 'BAD_REQUEST'
                : statusCode === 409
                  ? 'CONFLICT'
                  : statusCode === 503
                    ? 'SERVICE_UNAVAILABLE'
                    : 'INTERNAL_SERVER_ERROR',
            message: error instanceof Error ? error.message : String(error),
            statusCode,
            // A resolution refused over skills lists them, as a refused start does.
            ...(error instanceof DrainResolveError && error.skills ? { skills: error.skills } : {}),
            ...(error instanceof DrainResolveError && error.stages ? { stages: error.stages } : {}),
          },
        });
      }
    },
  );
};
