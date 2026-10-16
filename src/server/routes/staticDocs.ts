import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ProjectStore } from '../../db/projects.js';

export interface StaticDocsPluginOptions {
  docsRoot?: string;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Returns the appropriate MIME type for a given file path based on extension.
 */
export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/**
 * Resolves the root directory for documentation files.
 */
export function resolveDocsRoot(configuredRoot: string): string {
  return path.resolve(configuredRoot);
}

/**
 * Fastify plugin serving static Window Tide documentation, task reports, catalogs, and assets
 * with origin sandbox headers and path traversal protections.
 */
export async function staticDocsRoutes(
  app: FastifyInstance,
  options?: StaticDocsPluginOptions,
): Promise<void> {
  /** `/docs/*` is the active project's docs folder, kept for callers outside the UI. */
  const activeDocsRoot = (): string | null => {
    const activeProject = app.db ? new ProjectStore(app.db.getDatabase()).getActiveProject() : null;
    return activeProject
      ? path.join(activeProject.path, 'docs')
      : options?.docsRoot
        ? resolveDocsRoot(options.docsRoot)
        : null;
  };

  const serveDoc = async (
    docsRoot: string,
    urlPrefix: string,
    rawSubpath: string,
    reply: FastifyReply,
  ) => {
    let decodedSubpath: string;
    try {
      decodedSubpath = decodeURIComponent(rawSubpath);
    } catch {
      return reply.status(400).send({
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid URI encoding in requested path',
          statusCode: 400,
        },
      });
    }

    // Normalize path and strip leading separators to prevent absolute path override
    const normalizedSubpath = path.normalize(decodedSubpath).replace(/^[/\\]+/, '');
    const resolvedPath = path.resolve(docsRoot, normalizedSubpath);

    // Strict path traversal verification: ensure resolved path is strictly within docsRoot
    const relative = path.relative(docsRoot, resolvedPath);
    const isInsideDocsRoot = !relative.startsWith('..') && !path.isAbsolute(relative);

    if (!isInsideDocsRoot) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: Path traversal detected',
          statusCode: 403,
        },
      });
    }

    let targetFilePath = resolvedPath;
    try {
      const stat = await fs.stat(targetFilePath);
      if (stat.isDirectory()) {
        targetFilePath = path.join(targetFilePath, 'index.html');
        await fs.stat(targetFilePath);
      }
      // The lexical check above cannot see symlinks; the real file must stay under the real root.
      const [realRoot, realTarget] = await Promise.all([
        fs.realpath(docsRoot),
        fs.realpath(targetFilePath),
      ]);
      const realRelative = path.relative(realRoot, realTarget);
      if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
        throw new Error('Document resolves outside the docs root');
      }
      targetFilePath = realTarget;
    } catch {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Document not found: ${urlPrefix}/${rawSubpath}`,
          statusCode: 404,
        },
      });
    }

    const mimeType = getMimeType(targetFilePath);

    reply.header('Content-Type', mimeType);
    reply.header(
      'Content-Security-Policy',
      "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self' http://localhost:* http://127.0.0.1:*; sandbox allow-scripts allow-forms;",
    );
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'SAMEORIGIN');

    const stream = createReadStream(targetFilePath);
    return reply.send(stream);
  };

  const handleActiveDoc = async (
    request: FastifyRequest<{ Params: { '*'?: string } }>,
    reply: FastifyReply,
  ) => {
    const docsRoot = activeDocsRoot();
    if (!docsRoot) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'No active project is configured',
          statusCode: 404,
        },
      });
    }
    return serveDoc(docsRoot, '/docs', request.params['*'] ?? '', reply);
  };

  // A URL that names its project keeps serving that project when the selection changes.
  const handleProjectDoc = async (
    request: FastifyRequest<{ Params: { projectId: string; '*'?: string } }>,
    reply: FastifyReply,
  ) => {
    const { projectId } = request.params;
    const project = app.db ? new ProjectStore(app.db.getDatabase()).getProject(projectId) : null;
    if (!project) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Project "${projectId}" not found`,
          statusCode: 404,
        },
      });
    }
    return serveDoc(
      path.join(project.path, 'docs'),
      `/projects/${projectId}/docs`,
      request.params['*'] ?? '',
      reply,
    );
  };

  // Serve all docs routes under /docs/* (active project) and /projects/:projectId/docs/*
  app.get('/docs/*', handleActiveDoc);
  app.get('/docs', handleActiveDoc);
  app.get('/projects/:projectId/docs/*', handleProjectDoc);
  app.get('/projects/:projectId/docs', handleProjectDoc);
}
