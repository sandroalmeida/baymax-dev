import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { parseCatalogHub, parseTaskDocument } from '../../catalog/parser.js';
import { parseTaskReviewHistory } from '../../catalog/reviewParser.js';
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
      // Not at direct path, proceed with catalog / directory search
    }
  }

  // Check catalog hub index.html to resolve task href by ID or slug
  const catalogHubPath = path.join(tasksDir, 'index.html');
  try {
    const hubContent = await fs.readFile(catalogHubPath, 'utf-8');
    const hub = parseCatalogHub(hubContent, catalogHubPath);
    const targetNorm = normalizeId(taskId);

    for (const ms of hub.milestones) {
      for (const grp of ms.groups) {
        for (const t of grp.tasks) {
          const tNorm = normalizeId(t.id);
          const slug = path.basename(t.href, '.html');
          if (
            tNorm === targetNorm ||
            t.id === taskId ||
            slug === taskId ||
            t.href === taskId ||
            t.href.endsWith(`/${taskId}`) ||
            t.href.endsWith(`/${taskId}.html`)
          ) {
            const resolvedHref = path.resolve(tasksDir, t.href);
            const relHref = path.relative(tasksDir, resolvedHref);
            if (!relHref.startsWith('..') && !path.isAbsolute(relHref)) {
              try {
                await fs.stat(resolvedHref);
                return resolvedHref;
              } catch {
                // Sibling path in catalog doesn't exist on disk
              }
            }
          }
        }
      }
    }
  } catch {
    // Catalog hub reading failed, fallback to recursive directory scan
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
        const history = await parseTaskReviewHistory(taskFilePath);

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
