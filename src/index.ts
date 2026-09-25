/**
 * Baymax — Multi-agent autonomous development cockpit and queue orchestrator.
 */

export const VERSION = '0.1.0';
export const DAEMON_NAME = 'baymax';

export * from './types/index.js';
export * as server from './server/index.js';
export * as supervisor from './supervisor/index.js';
export * as catalog from './catalog/index.js';
export * as db from './db/index.js';
export * as cost from './cost/index.js';
