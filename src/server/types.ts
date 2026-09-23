import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { DatabaseManager } from '../db/connection.js';
import type { DaemonConfig } from '../types/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    db?: DatabaseManager;
  }
}

export interface ServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  db?: DatabaseManager;
  logger?: boolean | FastifyBaseLogger | Record<string, unknown>;
}

export interface StandardErrorPayload {
  error: {
    code: string;
    message: string;
    statusCode: number;
  };
}

export interface DaemonServerInstance {
  app: FastifyInstance;
  db: DatabaseManager;
  config: DaemonConfig;
  isRunning: boolean;
  start: () => Promise<string>;
  stop: () => Promise<void>;
}

export type HealthStatus = 'ok' | 'degraded';
export type DatabaseStatus = 'connected' | 'error' | 'disconnected';

export interface HealthResponse {
  status: HealthStatus;
  version: string;
  uptimeSeconds: number;
  dbStatus: DatabaseStatus;
  timestamp: string;
}

export const APP_VERSION = '0.1.0';
