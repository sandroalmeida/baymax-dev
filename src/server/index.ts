/**
 * Baymax Core Daemon Server & WebSocket Gateway Subsystem
 */

import type { DaemonConfig } from '../types/index.js';

export interface ServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
}

export interface DaemonServerInstance {
  config: DaemonConfig;
  isRunning: boolean;
}

export function createDaemonServer(options?: ServerOptions): DaemonServerInstance {
  const config: DaemonConfig = {
    host: options?.host ?? '127.0.0.1',
    port: options?.port ?? 4000,
    dbPath: options?.dbPath ?? '~/.baymax/baymax.db',
  };

  return {
    config,
    isRunning: false,
  };
}

export const SERVER_SUBSYSTEM = 'server';
