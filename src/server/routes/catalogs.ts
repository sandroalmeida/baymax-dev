import path from 'node:path';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { discoverTaskCatalog } from '../../catalog/parser.js';
import { ProjectStore } from '../../db/projects.js';

export interface CatalogsRouteOptions {
  docsRoot?: string;
}

interface ProjectCatalogsParams {
  id: string;
}

interface ProjectCatalogsQuery {
  refresh?: string;
}

export const catalogsRoutes: FastifyPluginAsync<CatalogsRouteOptions> = async (
  app: FastifyInstance,
  options?: CatalogsRouteOptions,
) => {
  app.get(
    '/api/projects/:id/catalogs',
    async (
      request: FastifyRequest<{
        Params: ProjectCatalogsParams;
        Querystring: ProjectCatalogsQuery;
      }>,
      reply: FastifyReply,
    ) => {
      const { id } = request.params;

      let project: { id: string; name: string; path: string; isActive?: boolean } | null = null;
      let targetDocsDir: string;

      if (app.db) {
        try {
          const store = new ProjectStore(app.db.getDatabase());
          if (id === 'active') {
            project = store.getActiveProject();
          } else {
            project = store.getProject(id);
          }
        } catch {
          // Store query failure, continue to fallback check
        }
      }

      if (project) {
        targetDocsDir = path.join(project.path, 'docs');
      } else if (options?.docsRoot && (id === 'active' || id === 'current' || id === 'default')) {
        const root = path.resolve(options.docsRoot);
        targetDocsDir = root;
        project = {
          id,
          name: 'Default Workspace',
          path: path.dirname(root),
          isActive: true,
        };
      } else {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message:
              id === 'active' ? 'No active project is configured' : `Project "${id}" not found`,
            statusCode: 404,
          },
        });
      }

      // Tasks are discovered from the files under docs/tasks, not from any index.html.
      const tasksDir = path.join(targetDocsDir, 'tasks');

      try {
        const catalog = await discoverTaskCatalog(tasksDir);
        if (catalog.warnings.length > 0) {
          request.log.warn(
            {
              projectId: project.id,
              issueCount: catalog.warnings.length,
              issues: catalog.warnings.map((issue) => issue.message),
            },
            'Task catalog discovery found issues',
          );
        }

        return reply.status(200).send({
          data: {
            project,
            catalog,
          },
        });
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          return reply.status(404).send({
            error: {
              code: 'NOT_FOUND',
              message: `Task directory not found at ${tasksDir}`,
              statusCode: 404,
            },
          });
        }
        throw err;
      }
    },
  );
};
