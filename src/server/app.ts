import { ClaudeConnectionRegistry } from '../supervisor/claudeConnections.js';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { healthRoutes } from './routes/health.js';
import { harnessesRoutes } from './routes/harnesses.js';
import { staticDocsRoutes } from './routes/staticDocs.js';
import { catalogsRoutes } from './routes/catalogs.js';
import { tasksRoutes } from './routes/tasks.js';
import { pipelinesRoutes } from './routes/pipelines.js';
import { skillsRoutes } from './routes/skills.js';
import { haltResolutionRoutes } from './routes/haltResolution.js';
import { costsRoutes } from './routes/costs.js';
import { executionsRoutes } from './routes/executions.js';
import { rateCardsRoutes } from './routes/rateCards.js';
import { settingsRoutes } from './routes/settings.js';
import { projectsRoutes } from './routes/projects.js';
import { queueRoutes } from './routes/queue.js';
import { queueExecutionRoutes } from './routes/queueExecution.js';
import { uiRoutes } from './routes/ui.js';
import { liveCheckRoutes } from './routes/liveCheck.js';
import { HaltSupervisor } from '../orchestrator/haltSupervisor.js';
import { DrainCoordinator } from '../orchestrator/drainCoordinator.js';
import { RunManager } from '../orchestrator/runManager.js';
import { HomeLabSlots } from '../orchestrator/homeLabSlots.js';
import { TerminalMultiplexer, terminalWsRoutes } from './ws/terminal.js';
import type { ServerOptions } from './types.js';
import { isDaemonOrigin, localAccessViolation } from './localAccess.js';

export function buildApp(options?: ServerOptions): FastifyInstance {
  const app = Fastify({
    logger: options?.logger ?? false,
  });

  if (options?.db) {
    app.decorate('db', options.db);
  }
  if (options?.supervisor) {
    app.decorate('supervisor', options.supervisor);
  }
  app.decorate('modelDiscovery', options?.modelDiscovery);
  app.decorate('modelVerification', options?.modelVerification);
  app.decorate('skillAlignment', options?.skillAlignment);
  const multiplexer = options?.multiplexer ?? new TerminalMultiplexer(options?.supervisor);
  app.decorate('multiplexer', multiplexer);

  if (options?.haltSupervisor && !options.haltSupervisor.hasMultiplexer && multiplexer) {
    options.haltSupervisor.attachMultiplexer(multiplexer);
  }
  // One coordinator per project, each owning its halt supervisor (one is passed in only when the
  // caller gave it). A caller's own coordinator serves every project, as before.
  let manager: RunManager | undefined;
  const db = options?.db;
  if (db) {
    // One count of home-lab slots for every run, so two projects never overload a server.
    const homeLabSlots = new HomeLabSlots();
    manager = new RunManager({
      db,
      ...(options.drainCoordinator ? { single: options.drainCoordinator } : {}),
      createCoordinator: () =>
        new DrainCoordinator({
          db,
          ...(options.haltSupervisor ? { haltSupervisor: options.haltSupervisor } : {}),
          multiplexer,
          homeLabSlots,
          homeLabProbe: options.modelDiscovery?.homelab,
          claudeConnections: new ClaudeConnectionRegistry(options.modelDiscovery?.claude),
          // The start check reads the folders align writes.
          ...(options.skillAlignment?.homeDir
            ? { skillAlignment: { homeDir: options.skillAlignment.homeDir } }
            : {}),
          ...options.coordinatorOptions,
        }),
    });
    const runs = manager;
    app.decorate('runManager', runs);
    // Not for run controls, which name their project: readers that need any coordinator's settings.
    app.decorate('drainCoordinator', { getter: () => runs.current() });
    // A caller's stand-in coordinator may have no supervisor of its own: readers get one anyway.
    let fallback: HaltSupervisor | undefined;
    app.decorate('haltSupervisor', {
      getter: () =>
        runs.current().haltSupervisor ??
        (fallback ??= options.haltSupervisor ?? new HaltSupervisor({ multiplexer })),
    });
  } else {
    app.decorate('haltSupervisor', options?.haltSupervisor ?? new HaltSupervisor({ multiplexer }));
  }

  // Register WebSocket plugin
  app.register(fastifyWebsocket);

  // Local-only boundary: loopback Host on every request, the daemon's own Origin on writes and
  // WebSocket upgrades. Then CORS headers for that same origin only.
  app.addHook('onRequest', async (request, reply) => {
    const violation = localAccessViolation(request, options?.port);
    if (violation) {
      return reply.code(403).send({
        error: { code: 'FORBIDDEN_ORIGIN', message: violation, statusCode: 403 },
      });
    }

    const origin = request.headers.origin;
    const port = request.socket?.localPort ?? options?.port;
    const trustedOrigin = origin !== undefined && isDaemonOrigin(origin, port);
    if (trustedOrigin) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Access-Control-Allow-Credentials', 'true');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    }

    if (request.method === 'OPTIONS') {
      if (trustedOrigin) {
        reply.header('Access-Control-Max-Age', '86400');
      }
      return reply.code(204).send();
    }
  });

  // Standardized error handler
  app.setErrorHandler((error: unknown, _request, reply) => {
    const err = (error ?? {}) as { statusCode?: number; code?: string; message?: string };
    const statusCode =
      typeof err.statusCode === 'number' &&
      err.statusCode >= 400 &&
      error !== null &&
      err.statusCode < 600
        ? err.statusCode
        : 500;

    const code =
      err.code ??
      (statusCode === 400
        ? 'BAD_REQUEST'
        : statusCode === 404
          ? 'NOT_FOUND'
          : 'INTERNAL_SERVER_ERROR');

    const message = err.message || 'An unexpected error occurred';

    if (statusCode >= 500 && app.log) {
      reply.log.error(error);
    }

    reply.status(statusCode).send({
      error: {
        code,
        message,
        statusCode,
      },
    });
  });

  // Standardized not found handler
  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
        statusCode: 404,
      },
    });
  });

  // Register route plugins
  app.register(healthRoutes);
  app.register(projectsRoutes);
  app.register(queueRoutes);
  app.register(queueExecutionRoutes);
  app.register(harnessesRoutes);
  app.register(terminalWsRoutes);
  app.register(staticDocsRoutes, { docsRoot: options?.docsRoot });
  app.register(catalogsRoutes, { docsRoot: options?.docsRoot });
  app.register(tasksRoutes, { docsRoot: options?.docsRoot });
  app.register(pipelinesRoutes);
  app.register(skillsRoutes);
  app.register(haltResolutionRoutes);
  app.register(costsRoutes);
  app.register(executionsRoutes);
  app.register(rateCardsRoutes);
  app.register(settingsRoutes);
  app.register(liveCheckRoutes, { liveCheck: options?.liveCheck });
  app.register(uiRoutes, { uiDistRoot: options?.uiDistRoot });

  return app;
}
