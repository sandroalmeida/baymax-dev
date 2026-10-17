/**
 * Baymax Core Daemon Server & WebSocket Gateway Subsystem
 */

import type { FastifyInstance } from 'fastify';
import { assertLoopbackBindHost } from './localAccess.js';
import { createDatabaseManager, type DatabaseManager } from '../db/connection.js';
import { MigrationRunner } from '../db/migrator.js';
import { HarnessModelStore } from '../db/harnessModels.js';
import {
  seedDefaultPipelines,
  seedDefaultRateCards,
  seedDefaultSkills,
  seedDefaultSubscriptions,
} from '../db/seeds/index.js';
import { resolveDbPath } from '../db/paths.js';
import type { DaemonConfig } from '../types/index.js';
import { buildApp } from './app.js';
import { refreshModelCatalog } from '../supervisor/modelDiscovery.js';
import type { DaemonServerInstance, ServerOptions } from './types.js';

export * from './types.js';
export * from './app.js';
export * from './routes/health.js';
export * from './routes/projects.js';
export * from './routes/queue.js';
export * from './routes/queueExecution.js';
export * from './routes/harnesses.js';
export * from './routes/staticDocs.js';
export * from './routes/catalogs.js';
export * from './routes/tasks.js';
export * from './routes/pipelines.js';
export * from './routes/skills.js';
export * from './routes/rateCards.js';
export * from './routes/haltResolution.js';
export * from './routes/ui.js';
export * from './ws/terminal.js';
export * from './localAccess.js';
export * from './shutdown.js';

export const SERVER_SUBSYSTEM = 'server';

export function resolveServerConfig(options?: ServerOptions): DaemonConfig {
  const host = options?.host ?? process.env.BAYMAX_HOST ?? '127.0.0.1';
  assertLoopbackBindHost(host);
  let port = options?.port;
  if (port === undefined && process.env.BAYMAX_PORT) {
    const parsed = parseInt(process.env.BAYMAX_PORT, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      port = parsed;
    }
  }
  if (port === undefined) {
    port = 4000;
  }

  const dbPath = options?.dbPath ?? process.env.BAYMAX_DB_PATH ?? resolveDbPath();

  return {
    host,
    port,
    dbPath,
  };
}

export function createDaemonServer(options?: ServerOptions): DaemonServerInstance {
  const config = resolveServerConfig(options);
  const db = options?.db ?? createDatabaseManager({ dbPath: config.dbPath });
  const app = buildApp({
    ...options,
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    db,
  });

  let boundAddress: string | null = null;
  // A startup catalog refresh still in flight; stop waits for it before the database closes.
  let discovery: Promise<void> | null = null;

  const instance: DaemonServerInstance = {
    app,
    db,
    supervisor: options?.supervisor,
    // Read when asked: the run they are for changes with what runs.
    get haltSupervisor() {
      return app.haltSupervisor;
    },
    get drainCoordinator() {
      return app.drainCoordinator;
    },
    config,
    isRunning: false,
    async start(): Promise<string> {
      if (instance.isRunning && boundAddress) {
        return boundAddress;
      }
      try {
        const connection = db.initialize();
        new MigrationRunner(connection).runPendingMigrations();
        connection.transaction(() => {
          // Skills first: each seeded pipeline stage names one.
          seedDefaultSkills(connection);
          seedDefaultPipelines(connection);
          // Seeded pipelines are created after migration 009's backfill; their models join here.
          new HarnessModelStore(connection).registerPipelineModels();
          seedDefaultRateCards(connection);
          seedDefaultSubscriptions(connection);
        })();
        // Every run halted (or cut off) before the last stop comes back halted, with its reason.
        app.runManager?.restore();
      } catch (error) {
        db.close();
        throw error;
      }
      const address = await app.listen({ host: instance.config.host, port: instance.config.port });
      boundAddress = address;
      const serverAddress = app.server?.address();
      if (serverAddress && typeof serverAddress === 'object') {
        instance.config.port = serverAddress.port;
      }
      instance.isRunning = true;
      if (
        options?.modelDiscovery?.automaticRefresh !== false &&
        (options?.modelDiscovery?.automaticRefresh === true ||
          process.env.BAYMAX_DISABLE_AUTOMATIC_MODEL_REFRESH !== '1')
      ) {
        // Background only: a source failure (or any error) is logged and never fails the start.
        discovery = refreshModelCatalog(db.getDatabase(), options?.modelDiscovery, true)
          .then((catalog) => {
            for (const failure of catalog.errors ?? []) {
              console.warn(`[baymax] model discovery (${failure.harness}): ${failure.error}`);
            }
          })
          .catch((error: unknown) => {
            console.error(
              `[baymax] model discovery failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      }
      return address;
    },
    async stop(): Promise<void> {
      // Harnesses die and Git goes quiet before the database closes under the coordinator.
      await app.runManager?.shutdown();
      await discovery;
      if (!instance.isRunning && !app.server?.listening) {
        db.close();
        boundAddress = null;
        return;
      }
      await app.close();
      db.close();
      boundAddress = null;
      instance.isRunning = false;
    },
  };

  return instance;
}

/**
 * Logger the running daemon uses unless the caller passes its own: warnings and errors only, so
 * catalog discovery issues and 5xx route errors reach the terminal without per-request noise.
 * buildApp and createDaemonServer keep logging off, which is what the tests build on.
 */
export const DAEMON_LOGGER = { level: 'warn' } as const;

export async function startServer(options?: ServerOptions): Promise<DaemonServerInstance> {
  const daemon = createDaemonServer({ ...options, logger: options?.logger ?? DAEMON_LOGGER });
  await daemon.start();
  return daemon;
}

export async function stopServer(
  serverOrDaemon: DaemonServerInstance | FastifyInstance,
  db?: DatabaseManager,
): Promise<void> {
  if ('stop' in serverOrDaemon && typeof serverOrDaemon.stop === 'function') {
    await serverOrDaemon.stop();
    return;
  }
  await (serverOrDaemon as FastifyInstance).close();
  if (db) {
    db.close();
  }
}
