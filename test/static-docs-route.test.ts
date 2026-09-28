import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { buildApp, getMimeType, resolveDocsRoot } from '../src/server/index.js';

describe('Fastify Static Docs Route Handler', () => {
  describe('getMimeType', () => {
    it('returns proper Content-Type for common document formats', () => {
      expect(getMimeType('index.html')).toBe('text/html; charset=utf-8');
      expect(getMimeType('page.htm')).toBe('text/html; charset=utf-8');
      expect(getMimeType('theme.css')).toBe('text/css; charset=utf-8');
      expect(getMimeType('bundle.js')).toBe('application/javascript; charset=utf-8');
      expect(getMimeType('module.mjs')).toBe('application/javascript; charset=utf-8');
      expect(getMimeType('manifest.json')).toBe('application/json; charset=utf-8');
      expect(getMimeType('diagram.svg')).toBe('image/svg+xml');
      expect(getMimeType('screenshot.png')).toBe('image/png');
      expect(getMimeType('photo.jpg')).toBe('image/jpeg');
      expect(getMimeType('favicon.ico')).toBe('image/x-icon');
      expect(getMimeType('unknown.xyz')).toBe('application/octet-stream');
    });
  });

  describe('resolveDocsRoot', () => {
    it('uses explicit path when provided', () => {
      const explicit = '/tmp/my-docs';
      expect(resolveDocsRoot(explicit)).toBe(path.resolve(explicit));
    });

    it('does not serve the daemon checkout when no project is configured', async () => {
      const app = buildApp();
      const response = await app.inject({ method: 'GET', url: '/docs/tasks/index.html' });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe('No active project is configured');
      await app.close();
    });
  });

  describe('Real Repository Document Serving', () => {
    let app: FastifyInstance;

    beforeEach(() => {
      app = buildApp({ docsRoot: path.resolve(process.cwd(), 'docs') });
    });

    afterEach(async () => {
      await app.close();
    });

    it('serves task catalog hub index verbatim at /docs/tasks/index.html', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/tasks/index.html',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.payload).toContain('<title>Implementation tasks — Baymax</title>');
      expect(res.payload).toContain('href="m1/m1.0-project-skeleton-toolchain/');
    });

    it('resolves directory path with trailing slash to index.html', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/tasks/',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.payload).toContain('<title>Implementation tasks — Baymax</title>');
    });

    it('resolves directory path without trailing slash to index.html', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/tasks',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.payload).toContain('<title>Implementation tasks — Baymax</title>');
    });

    it('serves real task document verbatim on /docs/tasks/* subpath', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/tasks/m1/m1.0-project-skeleton-toolchain/task-initialize-project-dependencies.html',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.payload).toContain('<h1>Initialize project dependencies and toolchain</h1>');
      expect(res.payload).toContain('<span class="badge badge--good">Done</span>');
    });

    it('serves theme.css with text/css Content-Type for relative resolution', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/theme.css',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/css; charset=utf-8');
      expect(res.payload).toContain(':root');
      expect(res.payload).toContain('--font:');
    });

    it('injects origin sandbox and frame-ancestors security headers on responses', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/tasks/index.html',
      });

      expect(res.statusCode).toBe(200);

      // Verify Content-Security-Policy headers
      const csp = res.headers['content-security-policy'] as string;
      expect(csp).toBeDefined();
      expect(csp).toContain("frame-ancestors 'self' http://localhost:* http://127.0.0.1:*");
      expect(csp).toContain('sandbox allow-scripts allow-forms;');
      expect(csp).not.toContain('allow-same-origin');
      // Crucial security invariant: allow-top-navigation MUST NOT be present
      expect(csp).not.toContain('allow-top-navigation');

      // Verify other security headers
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    });

    it('prevents path traversal attempts outside docs directory', async () => {
      // Test URL-encoded traversal sequences that route through /docs/* handler
      const res = await app.inject({
        method: 'GET',
        url: '/docs/%2e%2e%2fpackage.json',
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('FORBIDDEN');
      expect(body.error.message).toContain('Path traversal detected');

      // Also verify multi-level traversal
      const resMulti = await app.inject({
        method: 'GET',
        url: '/docs/%2e%2e%2f%2e%2e%2fpackage.json',
      });
      expect(resMulti.statusCode).toBe(403);
      const bodyMulti = JSON.parse(resMulti.payload);
      expect(bodyMulti.error.code).toBe('FORBIDDEN');
    });

    it('returns 400 on malformed URI encoding', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/%FF',
      });

      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.payload);
      const code = body.error?.code || body.code;
      expect(['BAD_REQUEST', 'FST_ERR_BAD_URL']).toContain(code);
    });

    it('returns standard 404 error payload when document does not exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/docs/tasks/non-existent-task-file.html',
      });

      expect(res.statusCode).toBe(404);
      expect(res.headers['content-type']).toContain('application/json');
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.statusCode).toBe(404);
      expect(body.error.message).toContain('non-existent-task-file.html');
    });
  });

  describe('Custom docsRoot Sandbox Testing', () => {
    let tempDir: string;
    let app: FastifyInstance;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-static-docs-test-'));
      await fs.writeFile(
        path.join(tempDir, 'index.html'),
        '<html><body><h1>Custom Hub</h1></body></html>',
        'utf-8',
      );
      await fs.mkdir(path.join(tempDir, 'tasks'), { recursive: true });
      await fs.writeFile(
        path.join(tempDir, 'tasks', 'task-1.html'),
        '<html><body><h1>Task 1 in Sandbox</h1></body></html>',
        'utf-8',
      );
      await fs.writeFile(path.join(tempDir, 'custom.css'), 'body { background: #fff; }', 'utf-8');

      app = buildApp({ docsRoot: tempDir });
    });

    afterEach(async () => {
      await app.close();
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    it('serves files from custom docsRoot', async () => {
      const hubRes = await app.inject({
        method: 'GET',
        url: '/docs/index.html',
      });
      expect(hubRes.statusCode).toBe(200);
      expect(hubRes.payload).toContain('Custom Hub');

      const taskRes = await app.inject({
        method: 'GET',
        url: '/docs/tasks/task-1.html',
      });
      expect(taskRes.statusCode).toBe(200);
      expect(taskRes.payload).toContain('Task 1 in Sandbox');

      const cssRes = await app.inject({
        method: 'GET',
        url: '/docs/custom.css',
      });
      expect(cssRes.statusCode).toBe(200);
      expect(cssRes.headers['content-type']).toBe('text/css; charset=utf-8');
      expect(cssRes.payload).toContain('body { background: #fff; }');
    });

    it('does not follow symlinks that leave the docs root', async () => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-static-docs-outside-'));
      try {
        await fs.writeFile(path.join(outside, 'secret.txt'), 'private key material', 'utf-8');
        await fs.symlink(
          path.join(outside, 'secret.txt'),
          path.join(tempDir, 'tasks', 'leak.html'),
        );
        await fs.symlink(outside, path.join(tempDir, 'linked-dir'), 'dir');

        for (const url of ['/docs/tasks/leak.html', '/docs/linked-dir/secret.txt']) {
          const res = await app.inject({ method: 'GET', url });
          expect(res.statusCode, url).toBe(404);
          expect(res.payload).not.toContain('private key material');
        }

        await fs.symlink(
          path.join(tempDir, 'tasks', 'task-1.html'),
          path.join(tempDir, 'alias.html'),
        );
        const inside = await app.inject({ method: 'GET', url: '/docs/alias.html' });
        expect(inside.statusCode).toBe(200);
        expect(inside.payload).toContain('Task 1 in Sandbox');
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });
  });
});
