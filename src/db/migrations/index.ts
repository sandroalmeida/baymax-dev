import { migration001 } from './001_initial_schema.js';
import { migration002 } from './002_pipelines.js';
import type { Migration } from '../migrator.js';

export const DEFAULT_MIGRATIONS: Migration[] = [migration001, migration002];

export { migration001, migration002 };
