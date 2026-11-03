import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { ProjectStore, validateGitRepository, validateGitRoot } from '../../db/projects.js';

interface ProjectBody {
  path?: unknown;
  name?: unknown;
}

interface ReferenceRepositoriesBody {
  paths?: unknown;
}

interface GitTimeoutsBody {
  commitTimeoutMs?: unknown;
  pushTimeoutMs?: unknown;
}

function sendError(reply: FastifyReply, statusCode: number, code: string, message: string) {
  return reply.status(statusCode).send({ error: { code, message, statusCode } });
}

async function validateCatalog(projectPath: string): Promise<void> {
  const catalogPath = path.join(projectPath, 'docs', 'tasks', 'index.html');
  try {
    const stat = await fs.stat(catalogPath);
    if (stat.isFile()) return;
  } catch {
    // Report the same validation error for missing and unreadable catalog files.
  }
  throw new Error(`Task catalog not found at "${catalogPath}"`);
}

export const projectsRoutes: FastifyPluginAsync = async (app) => {
  const store = () => (app.db ? new ProjectStore(app.db.getDatabase()) : null);

  app.get('/api/projects', async (_request, reply) => {
    const projects = store();
    if (!projects) return sendError(reply, 503, 'DATABASE_UNAVAILABLE', 'Database is unavailable');
    const records = projects.listProjects();
    return reply.send({
      data: { projects: records, activeProjectId: projects.getActiveProject()?.id ?? null },
    });
  });

  app.post('/api/projects', async (request: FastifyRequest<{ Body: ProjectBody }>, reply) => {
    const projects = store();
    if (!projects) return sendError(reply, 503, 'DATABASE_UNAVAILABLE', 'Database is unavailable');
    const body = request.body;
    if (!body || typeof body.path !== 'string' || !body.path.trim()) {
      return sendError(reply, 400, 'BAD_REQUEST', 'Project path is required');
    }
    if (body.name !== undefined && typeof body.name !== 'string') {
      return sendError(reply, 400, 'BAD_REQUEST', 'Project name must be a string');
    }
    const inputPath = body.path.trim();
    if (!path.isAbsolute(inputPath) && inputPath !== '~' && !inputPath.startsWith('~/')) {
      return sendError(reply, 400, 'BAD_REQUEST', 'Project path must be absolute or start with ~/');
    }
    try {
      const resolvedPath = await fs.realpath(validateGitRepository(inputPath));
      validateGitRoot(resolvedPath);
      await validateCatalog(resolvedPath);
      const project = projects.addProject({
        path: resolvedPath,
        name: typeof body.name === 'string' ? body.name : undefined,
        isActive: projects.getActiveProject() === null,
      });
      return reply.status(201).send({ data: project });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return sendError(
        reply,
        message.startsWith('Project already registered') ? 409 : 400,
        'INVALID_PROJECT',
        message,
      );
    }
  });

  app.post(
    '/api/projects/:id/activate',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      // Selecting a project changes what the owner sees, not what runs: a run keeps the project
      // and repository it started with, so the selection may change while one is under way.
      const projects = store();
      if (!projects)
        return sendError(reply, 503, 'DATABASE_UNAVAILABLE', 'Database is unavailable');
      const project = projects.getProject(request.params.id);
      if (!project)
        return sendError(reply, 404, 'NOT_FOUND', `Project "${request.params.id}" not found`);
      try {
        validateGitRoot(validateGitRepository(project.path));
        await validateCatalog(project.path);
        return reply.send({ data: projects.setActiveProject(project.id) });
      } catch (error) {
        return sendError(
          reply,
          409,
          'PROJECT_UNAVAILABLE',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );

  // Read at each phase's dispatch, so a change applies from the next phase on, also to a retry or
  // a reply of a halted task in a running queue.
  app.put(
    '/api/projects/:id/reference-repositories',
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: ReferenceRepositoriesBody }>,
      reply,
    ) => {
      const projects = store();
      if (!projects)
        return sendError(reply, 503, 'DATABASE_UNAVAILABLE', 'Database is unavailable');
      if (!projects.getProject(request.params.id))
        return sendError(reply, 404, 'NOT_FOUND', `Project "${request.params.id}" not found`);
      if (!request.body || !Array.isArray(request.body.paths)) {
        return sendError(reply, 400, 'BAD_REQUEST', 'Body must be { "paths": [ ... ] }');
      }
      try {
        return reply.send({
          data: projects.setReferenceRepositories(request.params.id, request.body.paths),
        });
      } catch (error) {
        return sendError(
          reply,
          400,
          'INVALID_REFERENCE_REPOSITORY',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );

  // Read at each finalize commit and push, so a change reaches a retry of a halted run.
  app.put(
    '/api/projects/:id/git-timeouts',
    async (request: FastifyRequest<{ Params: { id: string }; Body: GitTimeoutsBody }>, reply) => {
      const projects = store();
      if (!projects)
        return sendError(reply, 503, 'DATABASE_UNAVAILABLE', 'Database is unavailable');
      if (!projects.getProject(request.params.id))
        return sendError(reply, 404, 'NOT_FOUND', `Project "${request.params.id}" not found`);
      if (!request.body || typeof request.body !== 'object') {
        return sendError(
          reply,
          400,
          'BAD_REQUEST',
          'Body must be { "commitTimeoutMs": ..., "pushTimeoutMs": ... }',
        );
      }
      try {
        return reply.send({ data: projects.setGitTimeouts(request.params.id, request.body) });
      } catch (error) {
        return sendError(
          reply,
          400,
          'INVALID_GIT_TIMEOUT',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );
};
