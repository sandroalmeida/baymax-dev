import { ProjectStore } from '../db/projects.js';
import type { DrainCoordinator } from '../orchestrator/drainCoordinator.js';
import type { FastifyInstance } from 'fastify';
import type { StandardErrorPayload } from './types.js';

export type ProjectRunLookup =
  { coordinator: DrainCoordinator } | { refusal: StandardErrorPayload['error'] };

/**
 * The run of the project a control names, and never any other: no database is 503, an unknown
 * project 404, and a project with no run `noRun` (404 for a read, 409 for an action).
 */
export function lookupProjectRun(
  app: FastifyInstance,
  projectId: string,
  noRun: 404 | 409,
): ProjectRunLookup {
  if (!app.runManager || !app.db) {
    return {
      refusal: {
        code: 'DATABASE_UNAVAILABLE',
        message: 'Queue execution is unavailable',
        statusCode: 503,
      },
    };
  }
  const project = new ProjectStore(app.db.getDatabase()).getProject(projectId);
  if (!project) {
    return {
      refusal: { code: 'NOT_FOUND', message: `Unknown project ID: ${projectId}`, statusCode: 404 },
    };
  }
  const coordinator = app.runManager.runOf(project.id);
  if (!coordinator) {
    return {
      refusal: {
        code: noRun === 404 ? 'NOT_FOUND' : 'CONFLICT',
        message: `Project "${project.name}" (${project.id}) has no queue run`,
        statusCode: noRun,
      },
    };
  }
  return { coordinator };
}
