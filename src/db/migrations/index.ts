import { migration001 } from './001_initial_schema.js';
import { migration002 } from './002_pipelines.js';
import { migration003 } from './003_cost_ledger.js';
import { migration004 } from './004_subscriptions.js';
import { migration005 } from './005_queue_items.js';
import type { Migration } from '../migrator.js';

export const DEFAULT_MIGRATIONS: Migration[] = [
  migration001,
  migration002,
  migration003,
  migration004,
  migration005,
];

export { migration001, migration002, migration003, migration004, migration005 };
