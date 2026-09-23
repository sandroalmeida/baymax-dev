import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { buildApp } from '../src/server/app.js';
import { resolveUiDistRoot, getNotBuiltHtml } from '../src/server/routes/ui.js';
import type { FastifyInstance } from 'fastify';

describe('Vite React SPA Shell Setup (M4.1·1)', () => {
  let app: FastifyInstance;
  let tempDir: string;
  let mockUiDist: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-ui-test-'));
    mockUiDist = path.join(tempDir, 'dist');
    await fs.mkdir(mockUiDist, { recursive: true });
    await fs.mkdir(path.join(mockUiDist, 'assets'), { recursive: true });

    // Seed mock index.html and assets
    await fs.writeFile(
      path.join(mockUiDist, 'index.html'),
      '<!doctype html><html><head><title>Baymax — Autonomous Dev Cockpit</title></head><body><div id="root"></div><script src="/assets/main.js"></script></body></html>',
      'utf-8',
    );
    await fs.writeFile(
      path.join(mockUiDist, 'assets', 'main.js'),
      'console.log("baymax-ui-loaded");',
      'utf-8',
    );
    await fs.writeFile(
      path.join(mockUiDist, 'assets', 'style.css'),
      ':root { --midnight: #41729f; --slate: #5885af; --dark: #274472; --mist: #c3e0e5; --paper: #fafcfd; }',
      'utf-8',
    );

    app = buildApp({
      uiDistRoot: mockUiDist,
      docsRoot: path.resolve(process.cwd(), 'docs'),
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('resolveUiDistRoot & fallback helper', () => {
    it('resolves configured root when provided', () => {
      const customPath = '/custom/path/to/ui/dist';
      expect(resolveUiDistRoot(customPath)).toBe(path.resolve(customPath));
    });

    it('defaults to process.cwd()/ui/dist when no root provided', () => {
      expect(resolveUiDistRoot()).toBe(path.resolve(process.cwd(), 'ui/dist'));
    });

    it('generates friendly fallback HTML when UI is not built', () => {
      const html = getNotBuiltHtml();
      expect(html).toContain('Baymax UI Not Built');
      expect(html).toContain('npm run build:ui');
    });
  });

  describe('Missing UI bundle fallback handling', () => {
    it('returns 200 with fallback notice when uiDistRoot does not exist', async () => {
      const nonExistentApp = buildApp({
        uiDistRoot: path.join(tempDir, 'does-not-exist'),
      });
      await nonExistentApp.ready();

      const response = await nonExistentApp.inject({
        method: 'GET',
        url: '/',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.payload).toContain('Baymax UI Not Built');
      expect(response.payload).toContain('npm run build:ui');

      await nonExistentApp.close();
    });
  });

  describe('Production SPA static serving & fallback', () => {
    it('serves index.html at root GET / with correct Content-Type', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.payload).toContain('<div id="root"></div>');
      expect(response.payload).toContain('Baymax — Autonomous Dev Cockpit');
    });

    it('serves static JavaScript asset under /assets/*', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/assets/main.js',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/javascript');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.payload).toBe('console.log("baymax-ui-loaded");');
    });

    it('serves static CSS asset with design tokens under /assets/*', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/assets/style.css',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/css');
      expect(response.payload).toContain('--midnight: #41729f');
      expect(response.payload).toContain('--slate: #5885af');
      expect(response.payload).toContain('--dark: #274472');
    });

    it('falls back to index.html for client-side SPA routing (GET /cockpit)', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/cockpit',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.payload).toContain('<div id="root"></div>');
    });

    it('falls back to index.html for nested SPA route (GET /queue/task-123)', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/queue/task-123',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.payload).toContain('<div id="root"></div>');
    });
  });

  describe('Route precedence over API, WebSocket, and docs endpoints', () => {
    it('executes API routes directly and does not fall back to SPA for GET /api/health', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/health',
      });

      expect([200, 503]).toContain(response.statusCode);
      const json = response.json();
      expect(json).toHaveProperty('status');
      expect(json).toHaveProperty('version');
    });

    it('returns standard 404 JSON for non-existent API routes instead of index.html', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/nonexistent-endpoint',
      });

      expect(response.statusCode).toBe(404);
      const json = response.json();
      expect(json.error).toBeDefined();
      expect(json.error.code).toBe('NOT_FOUND');
    });

    it('serves docs routes directly under /docs/*', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/docs/theme.css',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/css');
      expect(response.payload).toContain('Window Tide');
    });

    it('returns standard 404 JSON for non-existent docs instead of index.html', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/docs/nonexistent.html',
      });

      expect(response.statusCode).toBe(404);
      const json = response.json();
      expect(json.error).toBeDefined();
      expect(json.error.code).toBe('NOT_FOUND');
    });
  });

  describe('Security & edge cases', () => {
    it('rejects path traversal attempts with 403 Forbidden', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/assets/..%2f..%2fpackage.json',
      });

      expect(response.statusCode).toBe(403);
      const json = response.json();
      expect(json.error.code).toBe('FORBIDDEN');
    });

    it('rejects malformed URI components with 400 Bad Request', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/%FF',
      });

      expect(response.statusCode).toBe(400);
      const json = response.json();
      const code = json.error?.code || json.code;
      expect(['BAD_REQUEST', 'FST_ERR_BAD_URL']).toContain(code);
    });
  });

  describe('Real Vite build artifact verification', () => {
    it('contains real built UI assets in ui/dist', async () => {
      const realUiDist = path.resolve(process.cwd(), 'ui/dist');
      const indexStat = await fs.stat(path.join(realUiDist, 'index.html'));
      expect(indexStat.isFile()).toBe(true);

      const htmlContent = await fs.readFile(path.join(realUiDist, 'index.html'), 'utf-8');
      expect(htmlContent).toContain('<div id="root"></div>');
      expect(htmlContent).toContain('Baymax — Autonomous Dev Cockpit');

      const realApp = buildApp({
        uiDistRoot: realUiDist,
      });
      await realApp.ready();

      const response = await realApp.inject({
        method: 'GET',
        url: '/',
      });
      expect(response.statusCode).toBe(200);
      expect(response.payload).toContain('Baymax — Autonomous Dev Cockpit');

      await realApp.close();
    });
  });
});
