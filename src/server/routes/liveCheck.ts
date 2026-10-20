import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import {
  liveCheckEvidenceRoot,
  newLiveCheckId,
  runLiveCheck,
  type LiveCheckOptions,
  type LiveCheckResult,
} from '../../verification/liveCheck.js';

export interface LiveCheckRouteOptions {
  /** Passed to every check; tests point it at their own folders. */
  liveCheck?: LiveCheckOptions;
}

/**
 * Baymax's own live check as an application action: `POST /api/live-check` starts one (one at a
 * time), `GET /api/live-check/:id` answers its result as it stands, and `GET /api/live-check`
 * lists the recent ones from their evidence folders.
 */
export const liveCheckRoutes: FastifyPluginAsync<LiveCheckRouteOptions> = async (app, opts) => {
  const evidenceRoot = opts.liveCheck?.evidenceRoot ?? liveCheckEvidenceRoot();
  let running: LiveCheckResult | null = null;
  let pending: Promise<unknown> | null = null;
  let abort: AbortController | null = null;
  /** Checks that failed outside their steps, so they wrote no `result.json`: kept in memory. */
  const failedOutside = new Map<string, LiveCheckResult>();

  const readResult = async (id: string): Promise<LiveCheckResult | null> => {
    // An ID names one folder under the evidence root, never a path out of it.
    if (!/^[A-Za-z0-9._-]+$/.test(id) || id.startsWith('.')) return null;
    try {
      return JSON.parse(
        await fs.readFile(path.join(evidenceRoot, id, 'result.json'), 'utf8'),
      ) as LiveCheckResult;
    } catch {
      return null;
    }
  };

  // A daemon that stops while a check runs stops the check, then waits for its cleanup (a few
  // seconds, inside the 10 s a stop allows), so no scratch daemon or folder is left behind.
  app.addHook('onClose', async () => {
    abort?.abort();
    await pending;
  });

  app.post('/api/live-check', async (_request, reply) => {
    if (running) {
      return reply.status(409).send({
        error: {
          code: 'CONFLICT',
          message: `A live check is already running (${running.id})`,
          statusCode: 409,
        },
      });
    }
    const id = newLiveCheckId();
    const current: LiveCheckResult = {
      id,
      state: 'running',
      startedAt: new Date().toISOString(),
      steps: [],
      evidenceDir: path.join(evidenceRoot, id),
    };
    running = current;
    abort = new AbortController();
    pending = runLiveCheck({
      ...opts.liveCheck,
      signal: abort.signal,
      id,
      evidenceRoot,
      onStep: (step, result) => {
        current.steps = [...result.steps];
        current.failedStep = result.failedStep;
        opts.liveCheck?.onStep?.(step, result);
      },
    })
      .catch((error: unknown) => {
        // The runner turns failures into steps; anything else is logged, and the check ends.
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[baymax] live check ${id} failed outside its steps: ${message}`);
        failedOutside.set(id, {
          ...current,
          state: 'failed',
          endedAt: new Date().toISOString(),
          error: message,
        });
      })
      .finally(() => {
        running = null;
        pending = null;
        abort = null;
      });
    return reply.status(202).send({ data: current });
  });

  app.get<{ Params: { id: string } }>('/api/live-check/:id', async (request, reply) => {
    const { id } = request.params;
    const result = running?.id === id ? running : (failedOutside.get(id) ?? (await readResult(id)));
    if (!result) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: `No live check ${id}`, statusCode: 404 },
      });
    }
    return reply.status(200).send({ data: result });
  });

  app.get('/api/live-check', async (_request, reply) => {
    let ids: string[] = [];
    try {
      ids = (await fs.readdir(evidenceRoot)).sort().reverse().slice(0, 20);
    } catch {
      // No check has run yet.
    }
    const results = (await Promise.all(ids.map(readResult))).filter(
      (result): result is LiveCheckResult => result !== null,
    );
    return reply.status(200).send({ data: running ? [running, ...results] : results });
  });
};
