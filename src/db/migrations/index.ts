import { migration001 } from './001_initial_schema.js';
import type { Migration } from '../migrator.js';

export const DEFAULT_MIGRATIONS: Migration[] = [migration001];

export { migration001 };
