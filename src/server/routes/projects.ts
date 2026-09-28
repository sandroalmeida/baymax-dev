import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { ProjectStore, validateGitRepository } from '../../db/projects.js';

interface ProjectBody {
  path?: unknown;
  name?: unknown;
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

function validateGitRoot(projectPath: string): void {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: projectPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (realpathSync(root) === realpathSync(projectPath)) return;
  } catch {
    // Surface a single useful validation error for malformed .git directories.
  }
  throw new Error(`Project path is not a valid Git repository root: "${projectPath}"`);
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
      if (app.drainCoordinator?.isRunning) {
        return sendError(
          reply,
          409,
          'QUEUE_RUNNING',
          'Cannot switch repositories during a queue run',
        );
      }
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
};
