import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { parseTaskDocument } from '../../catalog/parser.js';
import { parseTaskReviewHistory } from '../../catalog/reviewParser.js';
import { attachReviewVerification } from '../../catalog/reviewVerification.js';
import { ExecutionStore } from '../../db/executions.js';
import { ProjectStore } from '../../db/projects.js';

export interface TasksRouteOptions {
  docsRoot?: string;
}

interface TaskRouteParams {
  id: string;
}

interface TaskRouteQuery {
  projectId?: string;
}

/**
 * Normalizes task ID or query to match variations (e.g. #M1.0·1 vs M1.0·1).
 */
function normalizeId(id: string): string {
  return id.replace(/^#/, '').trim().toLowerCase();
}

/**
 * Searches for a task HTML document by ID, slug, or relative path across a tasks directory.
 */
async function locateTaskDocument(tasksDir: string, taskId: string): Promise<string | null> {
  // Direct file check if path looks like a relative file path
  const sanitized = taskId.replace(/^[/\\]+/, '');
  const directPath = path.resolve(
    tasksDir,
    sanitized.endsWith('.html') ? sanitized : sanitized + '.html',
  );
  const relDirect = path.relative(tasksDir, directPath);
  if (!relDirect.startsWith('..') && !path.isAbsolute(relDirect)) {
    try {
      const stat = await fs.stat(directPath);
      if (stat.isFile()) {
        return directPath;
      }
    } catch {
      // Not at direct path, proceed with directory search
    }
  }

  // Recursive search within tasks directory for matching filename or task ID
  try {
    const entries = await fs.readdir(tasksDir, { recursive: true, withFileTypes: true });
    const targetNorm = normalizeId(taskId);

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.html') || entry.name === 'index.html') {
        continue;
      }

      const filePath = path.join(entry.parentPath ?? tasksDir, entry.name);
      const slug = path.basename(entry.name, '.html');

      if (slug === taskId || entry.name === taskId) {
        return filePath;
      }

      // Check content ID if filename didn't match directly
      try {
        const content = await fs.readFile(filePath, 'utf-8');
        const doc = parseTaskDocument(content, filePath);
        if (doc.id && normalizeId(doc.id) === targetNorm) {
          return filePath;
        }
      } catch {
        // Continue search
      }
    }
  } catch {
    // Directory unreadable
  }

  return null;
}

export const tasksRoutes: FastifyPluginAsync<TasksRouteOptions> = async (
  app: FastifyInstance,
  options?: TasksRouteOptions,
) => {
  /** The project a request names, or the active one, as `resolveTasksDir` picks it. */
  const resolveProjectId = (query: TaskRouteQuery): string | null => {
    if (!app.db) return null;
    const store = new ProjectStore(app.db.getDatabase());
    if (query.projectId && query.projectId !== 'active') {
      return store.getProject(query.projectId)?.id ?? null;
    }
    return store.getActiveProject()?.id ?? null;
  };

  /**
   * Each round with the verification level of the review execution that wrote it (M9.3·3). The
   * levels are only shown: without a database, or when the records cannot be read, the rounds
   * are answered as the writeup gives them.
   */
  const withVerification = (
    history: Awaited<ReturnType<typeof parseTaskReviewHistory>>,
    query: TaskRouteQuery,
    taskId: string,
  ) => {
    try {
      const projectId = resolveProjectId(query);
      if (!app.db || !projectId) return history;
      const reviews = new ExecutionStore(app.db.getDatabase())
        .list({ projectId, taskId, limit: 500 })
        .filter((execution) => execution.phase === 'review');
      return attachReviewVerification(history, reviews);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[baymax] review levels could not be read (${taskId}): ${message}`);
      return history;
    }
  };

  // Resolve tasks directory helper
  const resolveTasksDir = (query: TaskRouteQuery): string | null => {
    if (query.projectId && app.db) {
      const store = new ProjectStore(app.db.getDatabase());
      const project =
        query.projectId === 'active' ? store.getActiveProject() : store.getProject(query.projectId);
      if (!project) return null;
      return path.join(project.path, 'docs', 'tasks');
    }

    if (app.db) {
      try {
        const store = new ProjectStore(app.db.getDatabase());
        const active = store.getActiveProject();
        if (active) {
          return path.join(active.path, 'docs', 'tasks');
        }
      } catch {
        // Continue to fallback
      }
    }

    return options?.docsRoot ? path.join(path.resolve(options.docsRoot), 'tasks') : null;
  };

  /**
   * GET /api/tasks/:id - returns full task metadata and disk status
   */
  app.get(
    '/api/tasks/:id',
    async (
      request: FastifyRequest<{
        Params: TaskRouteParams;
        Querystring: TaskRouteQuery;
      }>,
      reply: FastifyReply,
    ) => {
      const { id } = request.params;
      const tasksDir = resolveTasksDir(request.query);

      if (!tasksDir) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: request.query.projectId
              ? `Project "${request.query.projectId}" not found`
              : 'No active project is configured',
            statusCode: 404,
          },
        });
      }

      const taskFilePath = await locateTaskDocument(tasksDir, id);

      if (!taskFilePath) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Task "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      try {
        const content = await fs.readFile(taskFilePath, 'utf-8');
        const task = parseTaskDocument(content, taskFilePath);

        return reply.status(200).send({
          data: task,
        });
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        if (error.code === 'ENOENT') {
          return reply.status(404).send({
            error: {
              code: 'NOT_FOUND',
              message: `Task document not found at ${taskFilePath}`,
              statusCode: 404,
            },
          });
        }
        throw err;
      }
    },
  );

  /**
   * GET /api/tasks/:id/history - returns review rounds and confidence history
   */
  app.get(
    '/api/tasks/:id/history',
    async (
      request: FastifyRequest<{
        Params: TaskRouteParams;
        Querystring: TaskRouteQuery;
      }>,
      reply: FastifyReply,
    ) => {
      const { id } = request.params;
      const tasksDir = resolveTasksDir(request.query);

      if (!tasksDir) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: request.query.projectId
              ? `Project "${request.query.projectId}" not found`
              : 'No active project is configured',
            statusCode: 404,
          },
        });
      }

      const taskFilePath = await locateTaskDocument(tasksDir, id);

      if (!taskFilePath) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: `Task "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      try {
        // Executions are recorded under the report's own ID (without `#`), whichever form of it the
        // request used to find the report.
        const reportId =
          parseTaskDocument(await fs.readFile(taskFilePath, 'utf8'), taskFilePath).id.replace(
            /^#/,
            '',
          ) || id;
        const history = withVerification(
          await parseTaskReviewHistory(taskFilePath),
          request.query,
          reportId,
        );

        return reply.status(200).send({
          data: {
            taskId: id,
            filePath: taskFilePath,
            history,
          },
        });
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        if (error.code === 'ENOENT') {
          return reply.status(404).send({
            error: {
              code: 'NOT_FOUND',
              message: `Task document not found at ${taskFilePath}`,
              statusCode: 404,
            },
          });
        }
        throw err;
      }
    },
  );
};
