import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { HaltSupervisor } from '../../orchestrator/haltSupervisor.js';
import { DrainResolveError } from '../../orchestrator/drainCoordinator.js';
import type { HaltResolutionAction } from '../../orchestrator/types.js';

interface ResolveRequestBody {
  action: unknown;
  taskId?: unknown;
  note?: unknown;
  force?: unknown;
  answers?: unknown;
  reply?: unknown;
}

export const haltResolutionRoutes: FastifyPluginAsync = async (app) => {
  // Ensure a HaltSupervisor instance exists on the app if not already decorated
  let supervisor = app.haltSupervisor;
  if (!supervisor) {
    supervisor = new HaltSupervisor({ multiplexer: app.multiplexer });
    app.decorate('haltSupervisor', supervisor);
  }

  /**
   * GET /api/queue/halt-status
   * Returns current halt condition, details of the active halt (if any), and total halt count.
   */
  app.get('/api/queue/halt-status', async (_request: FastifyRequest, reply: FastifyReply) => {
    const haltSup = app.drainCoordinator?.haltSupervisor ?? app.haltSupervisor ?? supervisor;
    const currentHalt = haltSup.currentHalt ?? null;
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
   * POST /api/queue/resolve
   * Resolves a halted state with an explicit developer action: retry, skip, or abort.
   */
  app.post(
    '/api/queue/resolve',
    async (
      request: FastifyRequest<{
        Body: ResolveRequestBody;
      }>,
      reply: FastifyReply,
    ) => {
      // The supervisor of the run being resolved: with a coordinator, its own.
      const haltSup = app.drainCoordinator?.haltSupervisor ?? app.haltSupervisor ?? supervisor;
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

      const { action, taskId, note, force, answers, reply: replyText } = body;

      const validActions: HaltResolutionAction[] = [
        'retry',
        'skip',
        'abort',
        'clarify',
        'approve',
        'reply',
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
              "Invalid resolution action. Must be 'retry', 'skip', 'abort', 'clarify', 'approve', or 'reply'.",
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
      const isForce = Boolean(force);

      // With a queue coordinator, the run is the authority: it records the action, applies it,
      // and refuses what it cannot apply. The response reports what actually happened.
      if (app.drainCoordinator) {
        try {
          const outcome = await app.drainCoordinator.resolve({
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
              ...(error instanceof DrainResolveError && error.skills
                ? { skills: error.skills }
                : {}),
              ...(error instanceof DrainResolveError && error.stages
                ? { stages: error.stages }
                : {}),
            },
          });
        }
      }

      if (
        resolutionAction === 'clarify' ||
        resolutionAction === 'approve' ||
        resolutionAction === 'reply'
      ) {
        return reply.status(409).send({
          error: {
            code: 'CONFLICT',
            message:
              resolutionAction === 'approve'
                ? 'Approval needs a queue run to record it and a report to write it to.'
                : resolutionAction === 'reply'
                  ? 'A reply needs a queue run whose session it continues.'
                  : 'Clarification needs a queue run to write the answers to.',
            statusCode: 409,
          },
        });
      }

      // Check halt state: retry and skip require an active halt unless force is true
      if (!haltSup.isHalted && !isForce && resolutionAction !== 'abort') {
        return reply.status(409).send({
          error: {
            code: 'NOT_HALTED',
            message: 'Cannot resolve queue halt: supervisor is not currently halted.',
            statusCode: 409,
          },
        });
      }

      // If action is abort, terminate any active subprocesses running under process supervisor
      if (resolutionAction === 'abort') {
        if (app.supervisor) {
          app.supervisor.killAll('SIGTERM');
        }
      }

      const result = haltSup.resolve({
        action: resolutionAction,
        taskId: typeof taskId === 'string' ? taskId.trim() : undefined,
        note: typeof note === 'string' ? note.trim() : undefined,
      });

      return reply.status(200).send({
        data: {
          action: result.action,
          resolved: result.resolved,
          timestamp: result.timestamp,
          taskId: result.taskId,
          note: result.note,
          message: result.message,
          previousHalt: result.previousHalt ?? null,
        },
      });
    },
  );
};
