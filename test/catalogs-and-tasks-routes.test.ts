import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import { DEFAULT_MIGRATIONS, MigrationRunner, ProjectStore } from '../src/db/index.js';
import { buildApp } from '../src/server/app.js';

describe('Catalogs and Tasks REST Endpoints', () => {
  let app: FastifyInstance;
  let tempDir: string;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-routes-test-'));
    const dbPath = path.join(tempDir, 'test.db');
    dbManager = createDatabaseManager({ dbPath });
    await dbManager.initialize();

    const runner = new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS);
    runner.runPendingMigrations();

    app = buildApp({
      db: dbManager,
      logger: false,
      docsRoot: path.resolve(process.cwd(), 'docs'),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await dbManager.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('GET /api/projects/:id/catalogs', () => {
    it('returns catalog metadata for current/active default workspace', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/projects/active/catalogs',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data).toBeDefined();
      expect(body.data.project).toBeDefined();
      expect(body.data.catalog).toBeDefined();
      expect(body.data.catalog.milestones.length).toBeGreaterThan(0);

      // Verify M1, M2 milestone groups exist
      const m1 = body.data.catalog.milestones.find((m: { id: string }) => m.id === 'm1');
      expect(m1).toBeDefined();
      expect(m1.groups.length).toBeGreaterThan(0);
    });

    it('returns 404 NOT_FOUND for unknown project ID', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/projects/unknown-uuid-12345/catalogs',
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.payload);
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.message).toContain('Project "unknown-uuid-12345" not found');
    });

    it('returns catalog for a registered project in SQLite database', async () => {
      // Create a mock git project repo with docs/tasks/index.html
      const projectRepo = path.join(tempDir, 'mock-project');
      await fs.mkdir(path.join(projectRepo, '.git'), { recursive: true });
      const tasksDir = path.join(projectRepo, 'docs', 'tasks');
      await fs.mkdir(tasksDir, { recursive: true });

      const mockCatalogHtml = `
        <!doctype html>
        <html>
          <head><title>Mock Catalog Hub</title></head>
          <body>
            <h1>Mock Catalog Hub</h1>
            <div class="meta-row">
              <span><b>Owner</b> — Test Team</span>
              <span><b>Status</b> <span class="badge badge--good">Ready</span></span>
            </div>
            <section class="ms" id="m1">
              <h2>M1 — Initial Foundation <span class="badge badge--good">Done</span></h2>
              <div class="group">
                <h3 id="m1.1">M1.1 — Setup</h3>
                <ul class="tasks">
                  <li><a class="task" href="task-one.html"><span class="tid">M1.1·1</span><span class="ttitle">Task One</span><span class="badge badge--good tstatus">Done</span></a></li>
                </ul>
              </div>
            </section>
          </body>
        </html>
      `;
      await fs.writeFile(path.join(tasksDir, 'index.html'), mockCatalogHtml, 'utf-8');

      const store = new ProjectStore(dbManager.getDatabase());
      const registered = store.addProject({
        name: 'Mock Project',
        path: projectRepo,
        isActive: false,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${registered.id}/catalogs`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.project.id).toBe(registered.id);
      expect(body.data.project.name).toBe('Mock Project');
      expect(body.data.catalog.title).toBe('Mock Catalog Hub');
      expect(body.data.catalog.milestones).toHaveLength(1);
      expect(body.data.catalog.milestones[0].groups[0].tasks[0].id).toBe('M1.1·1');
    });

    it('returns 404 when project exists but has no catalog index', async () => {
      const emptyRepo = path.join(tempDir, 'empty-repo');
      await fs.mkdir(path.join(emptyRepo, '.git'), { recursive: true });

      const store = new ProjectStore(dbManager.getDatabase());
      const registered = store.addProject({
        name: 'Empty Project',
        path: emptyRepo,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${registered.id}/catalogs`,
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.message).toContain('Catalog index not found');
    });
  });

  describe('GET /api/tasks/:id', () => {
    it('retrieves task document by task ID (e.g. M1.0·1)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/M1.0·1',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data).toBeDefined();
      expect(body.data.id).toBe('#M1.0·1');
      expect(body.data.title).toContain('Initialize project dependencies');
      expect(body.data.status).toBe('Done');
      expect(body.data.labels.length).toBeGreaterThan(0);
      expect(body.data.assignees.length).toBeGreaterThan(0);
    });

    it('retrieves task document by slug without .html extension', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/task-fastify-static-task-document-handler',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.id).toBe('#M2.3·1');
      expect(body.data.title).toBe('Fastify static task document handler');
      expect(body.data.status).toBe('Done');
    });

    it('retrieves task document with leading hash (#M2.3·2)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/%23M2.3·2',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.id).toBe('#M2.3·2');
      expect(body.data.title).toBe('PR writeup review history parser');
      expect(body.data.status).toBe('Done');
    });

    it('returns 404 NOT_FOUND for non-existent task ID', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/NON-EXISTENT-TASK-999',
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.payload);
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.message).toContain('Task "NON-EXISTENT-TASK-999" not found');
    });

    it('retrieves task from custom docsRoot', async () => {
      const customDocs = path.join(tempDir, 'custom-docs');
      const customTasks = path.join(customDocs, 'tasks');
      await fs.mkdir(customTasks, { recursive: true });

      const customTaskHtml = `
        <!doctype html>
        <html>
          <head><title>Task — Custom Sample</title></head>
          <body>
            <header class="doc-header">
              <div class="eyebrow">Issue · Task</div>
              <h1>Custom Sample Task</h1>
              <div class="meta-row">
                <span><b>ID</b> — #CUSTOM-01</span>
                <span><b>Status</b> <span class="badge badge--warn">In progress</span></span>
              </div>
            </header>
          </body>
        </html>
      `;
      await fs.writeFile(path.join(customTasks, 'task-custom.html'), customTaskHtml, 'utf-8');

      const customApp = buildApp({ db: dbManager, docsRoot: customDocs });
      const res = await customApp.inject({
        method: 'GET',
        url: '/api/tasks/CUSTOM-01',
      });
      await customApp.close();

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.id).toBe('#CUSTOM-01');
      expect(body.data.title).toBe('Custom Sample Task');
      expect(body.data.status).toBe('In progress');
    });
  });

  describe('GET /api/tasks/:id/history', () => {
    it('returns structured review history for a reviewed task', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/task-fastify-static-task-document-handler/history',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data).toBeDefined();
      expect(body.data.history).toBeDefined();

      const history = body.data.history;
      expect(history.totalRounds).toBeGreaterThanOrEqual(1);
      expect(history.isApproved).toBe(true);
      expect(history.latestConfidence).toBe(95);
      expect(history.comments.length).toBeGreaterThanOrEqual(2);

      // Verify inline comments and resolved author replies
      const blocker = history.inlineComments.find((c: { location?: string }) =>
        c.location?.includes('staticDocs.ts'),
      );
      expect(blocker).toBeDefined();
      expect(blocker.resolved).toBe(true);
      expect(blocker.reply).toBeDefined();
    });

    it('returns empty history gracefully for unreviewed open task', async () => {
      const customDocs = path.join(tempDir, 'unreviewed-docs');
      const customTasks = path.join(customDocs, 'tasks');
      await fs.mkdir(customTasks, { recursive: true });

      const customTaskHtml = `
        <!doctype html>
        <html>
          <head><title>Task — Unreviewed Open</title></head>
          <body>
            <header class="doc-header">
              <div class="eyebrow">Issue · Task</div>
              <h1>Unreviewed Task</h1>
              <div class="meta-row">
                <span><b>ID</b> — #OPEN-01</span>
                <span><b>Status</b> <span class="badge badge--warn">In progress</span></span>
              </div>
            </header>
          </body>
        </html>
      `;
      await fs.writeFile(path.join(customTasks, 'task-open.html'), customTaskHtml, 'utf-8');

      const customApp = buildApp({ db: dbManager, docsRoot: customDocs });
      const res = await customApp.inject({
        method: 'GET',
        url: '/api/tasks/OPEN-01/history',
      });
      await customApp.close();

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.history.totalRounds).toBe(0);
      expect(body.data.history.failedRounds).toBe(0);
      expect(body.data.history.comments).toHaveLength(0);
      expect(body.data.history.isApproved).toBe(false);
    });

    it('returns 404 NOT_FOUND when querying history for non-existent task', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/INVALID-TASK-ID/history',
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.message).toContain('Task "INVALID-TASK-ID" not found');
    });
  });
});
