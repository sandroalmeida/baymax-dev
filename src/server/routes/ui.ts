import { createReadStream } from 'node:fs';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getMimeType } from './staticDocs.js';

export interface UiPluginOptions {
  uiDistRoot?: string;
}

/**
 * Resolves the root directory for Vite React SPA built assets.
 */
export function resolveUiDistRoot(configuredRoot?: string): string {
  if (configuredRoot) {
    return path.resolve(configuredRoot);
  }
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDirectory, '../../../ui/dist'),
    path.resolve(moduleDirectory, '../../../../ui/dist'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

/**
 * Returns a fallback HTML page when the UI SPA bundle has not yet been built.
 */
export function getNotBuiltHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Baymax — UI Not Built</title>
  <style>
    body {
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #fafcfd;
      color: #16223a;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 24px;
      box-sizing: border-box;
    }
    .card {
      background: #ffffff;
      border: 1px solid #dde6ec;
      border-radius: 12px;
      padding: 32px;
      max-width: 520px;
      width: 100%;
      box-shadow: 0 4px 14px rgba(39, 68, 114, 0.08);
      text-align: center;
    }
    h1 {
      color: #274472;
      font-size: 1.5rem;
      margin-top: 0;
      margin-bottom: 12px;
    }
    p {
      color: #6b7d8c;
      font-size: 0.95rem;
      line-height: 1.5;
      margin-bottom: 20px;
    }
    code {
      background: #eaf3f5;
      color: #274472;
      padding: 4px 8px;
      border-radius: 6px;
      font-family: ui-monospace, Menlo, Consolas, monospace;
      font-size: 0.9rem;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Baymax UI Not Built</h1>
    <p>The web dashboard single-page application bundle has not been compiled yet.</p>
    <p>Run <code>npm run build:ui</code> to build the Vite React SPA bundle into <code>ui/dist</code>.</p>
  </div>
</body>
</html>`;
}

/**
 * Fastify plugin to serve the Vite React SPA shell with HTML5 history fallback,
 * static asset delivery, and strict path traversal protection.
 */
export async function uiRoutes(app: FastifyInstance, options?: UiPluginOptions): Promise<void> {
  const uiDistRoot = resolveUiDistRoot(options?.uiDistRoot);

  const serveFile = (filePath: string, reply: FastifyReply) => {
    const mimeType = getMimeType(filePath);
    reply.header('Content-Type', mimeType);
    reply.header('X-Content-Type-Options', 'nosniff');
    const stream = createReadStream(filePath);
    return reply.send(stream);
  };

  const handleRequest = async (
    request: FastifyRequest<{ Params: { '*'?: string } }>,
    reply: FastifyReply,
  ) => {
    const urlPath = request.url.split('?')[0] || '';

    // Route precedence: never swallow API, docs, or WebSocket routes
    if (
      urlPath === '/api' ||
      urlPath.startsWith('/api/') ||
      urlPath === '/docs' ||
      urlPath.startsWith('/docs/') ||
      urlPath === '/ws' ||
      urlPath.startsWith('/ws/')
    ) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Route ${request.method} ${request.url} not found`,
          statusCode: 404,
        },
      });
    }

    // Check if uiDistRoot exists
    const indexPath = path.join(uiDistRoot, 'index.html');
    let hasDist = false;
    try {
      const distStat = await fs.stat(uiDistRoot);
      if (distStat.isDirectory()) {
        const indexStat = await fs.stat(indexPath);
        hasDist = indexStat.isFile();
      }
    } catch {
      hasDist = false;
    }

    if (!hasDist) {
      reply.header('Content-Type', 'text/html; charset=utf-8');
      return reply.status(200).send(getNotBuiltHtml());
    }

    const rawSubpath = request.params['*'] ?? '';
    if (!rawSubpath || rawSubpath === '/') {
      return serveFile(indexPath, reply);
    }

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

    // Path traversal check
    const normalizedSubpath = path.normalize(decodedSubpath).replace(/^[/\\]+/, '');
    const resolvedPath = path.resolve(uiDistRoot, normalizedSubpath);
    const relative = path.relative(uiDistRoot, resolvedPath);
    const isInsideUiDist = !relative.startsWith('..') && !path.isAbsolute(relative);

    if (!isInsideUiDist) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: Path traversal detected',
          statusCode: 403,
        },
      });
    }

    // Try serving concrete static file
    try {
      const stat = await fs.stat(resolvedPath);
      if (stat.isFile()) {
        return serveFile(resolvedPath, reply);
      }
    } catch {
      // File does not exist: fall back to SPA index.html
    }

    // SPA fallback: return index.html for client-side routing
    return serveFile(indexPath, reply);
  };

  app.get('/', handleRequest);
  app.get('/*', handleRequest);
}
