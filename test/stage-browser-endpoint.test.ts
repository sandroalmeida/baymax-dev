import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  migration034,
  MigrationRunner,
  PipelineStore,
  type CreatePipelineInput,
} from '../src/db/index.js';
import { seedDefaultSkills } from '../src/db/seeds/skills.js';
import { buildApp } from '../src/server/app.js';
import { PHASE_BUILTIN_SKILL, type SkillPhase } from '../src/types/phaseSkills.js';
import { browserEndpointProblem, stageCanUseBrowserEndpoint } from '../src/types/sandbox.js';

const codexReview = { harness: 'codex', model: 'gpt-6.1-sol', sandbox: 'workspace-write' };
const stages = (overrides: Partial<CreatePipelineInput> = {}): CreatePipelineInput => ({
  name: 'Browser',
  refine: { harness: 'claude', model: 'claude-opus-5-5' },
  implement: { harness: 'codex', model: 'gpt-6.1-sol' },
  review: codexReview,
  rework: { harness: 'claude', model: 'claude-opus-5-5' },
  ...overrides,
});
const columns = (db: ReturnType<DatabaseManager['getDatabase']>) =>
  (db.prepare(`PRAGMA table_info('pipelines')`).all() as { name: string }[]).map(
    (column) => column.name,
  );

describe('browser endpoint stage setting', () => {
  describe('who can hold it', () => {
    it('is a codex stage on workspace-write, and never one without a sandbox', () => {
      expect(stageCanUseBrowserEndpoint('codex', 'workspace-write')).toBe(true);
      expect(stageCanUseBrowserEndpoint('Codex ', 'workspace-write')).toBe(true);
      for (const [harness, mode] of [
        ['codex', 'danger-full-access'],
        ['codex', 'read-only'],
        ['codex', undefined],
        ['claude', 'bypassPermissions'],
        ['claude', 'auto'],
        ['opencode', undefined],
      ] as const) {
        expect(stageCanUseBrowserEndpoint(harness, mode)).toBe(false);
      }
    });

    it('is the review stage alone, since no other phase starts a browser', () => {
      expect(browserEndpointProblem('review', 'codex', 'workspace-write')).toBeNull();
      for (const stage of ['refine', 'implement', 'rework']) {
        expect(browserEndpointProblem(stage, 'codex', 'workspace-write')).toContain(
          'only the review',
        );
      }
      expect(browserEndpointProblem('review', 'claude', 'auto')).toContain('claude on auto');
    });
  });

  describe('pipeline store', () => {
    let dbManager: DatabaseManager;
    let store: PipelineStore;

    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
      store = new PipelineStore(dbManager.getDatabase());
    });
    afterEach(() => dbManager.close());

    it('is off unless the owner sets it, and no seeded pipeline sets it', () => {
      expect(store.createPipeline(stages()).review.browserEndpoint).toBeUndefined();
      for (const pipeline of store.listPipelines({ includeArchived: true })) {
        expect(pipeline.review.browserEndpoint).toBeUndefined();
      }
    });

    it('saves on create and on update, turns off with false, and survives other edits', () => {
      const created = store.createPipeline(
        stages({ review: { ...codexReview, browserEndpoint: true } }),
      );
      expect(store.getPipeline(created.id)?.review.browserEndpoint).toBe(true);

      store.updatePipeline(created.id, { review: { effort: 'high' } });
      expect(store.getPipeline(created.id)?.review.browserEndpoint).toBe(true);

      store.updatePipeline(created.id, { review: { browserEndpoint: false } });
      expect(store.getPipeline(created.id)?.review.browserEndpoint).toBeUndefined();

      store.updatePipeline(created.id, { review: { browserEndpoint: true } });
      expect(store.getPipeline(created.id)?.review.browserEndpoint).toBe(true);
    });

    it('is copied by a clone', () => {
      const { id } = store.createPipeline(
        stages({ review: { ...codexReview, browserEndpoint: true } }),
      );
      expect(store.clonePipeline(id).review.browserEndpoint).toBe(true);
    });

    it('refuses it on any other stage, harness or mode', () => {
      expect(() =>
        store.createPipeline(stages({ implement: { ...codexReview, browserEndpoint: true } })),
      ).toThrow('only the review stage');
      expect(() =>
        store.createPipeline(
          stages({
            review: {
              harness: 'codex',
              model: 'gpt-6.1-sol',
              sandbox: 'danger-full-access',
              browserEndpoint: true,
            },
          }),
        ),
      ).toThrow('needs a codex stage on workspace-write');
    });

    it('cannot outlive the harness or mode it was set on', () => {
      const { id } = store.createPipeline(
        stages({ review: { ...codexReview, browserEndpoint: true } }),
      );
      expect(() => store.updatePipeline(id, { review: { sandbox: 'danger-full-access' } })).toThrow(
        'needs a codex stage',
      );
      expect(() =>
        store.updatePipeline(id, { review: { harness: 'claude', sandbox: 'auto' } }),
      ).toThrow('needs a codex stage');
      store.updatePipeline(id, { review: { sandbox: 'read-only', browserEndpoint: false } });
      expect(store.getPipeline(id)?.review).toMatchObject({ sandbox: 'read-only' });
    });
  });

  describe('migration 034', () => {
    it('adds the column, works without it, and drops it again', () => {
      const dbManager = new DatabaseManager({ dbPath: ':memory:' });
      const db = dbManager.getDatabase();
      new MigrationRunner(
        db,
        DEFAULT_MIGRATIONS.filter((migration) => migration.id < 34),
      ).runPendingMigrations();
      expect(columns(db)).not.toContain('review_browser_endpoint');

      // A pipeline that never uses the setting reads and writes as it did before the column.
      const store = new PipelineStore(db);
      const old = store.createPipeline(stages({ name: 'Old' }));
      store.updatePipeline(old.id, { review: { effort: 'high' } });
      store.clonePipeline(old.id);

      migration034.up(db);
      expect(columns(db)).toContain('review_browser_endpoint');
      expect(store.getPipeline(old.id)?.review.browserEndpoint).toBeUndefined();
      expect(DEFAULT_MIGRATIONS).toContain(migration034);

      migration034.down(db);
      expect(columns(db)).not.toContain('review_browser_endpoint');
      dbManager.close();
    });
  });

  describe('REST API', () => {
    let dbManager: DatabaseManager;
    let app: FastifyInstance;

    const skills = (phase: SkillPhase) => ({ skill: PHASE_BUILTIN_SKILL[phase] });
    const body = (review: Record<string, unknown>) => ({
      name: 'Over HTTP',
      refine: { harness: 'claude', model: 'claude-opus-5-5', ...skills('refine') },
      implement: { harness: 'codex', model: 'gpt-6.1-sol', ...skills('implement') },
      review: { ...codexReview, ...skills('review'), ...review },
      rework: { harness: 'claude', model: 'claude-opus-5-5', ...skills('rework') },
    });

    beforeEach(async () => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      const db = dbManager.getDatabase();
      new MigrationRunner(db, DEFAULT_MIGRATIONS).runPendingMigrations();
      seedDefaultSkills(db);
      const insert = db.prepare(
        `INSERT INTO harness_models (harness, model, source, verification_status)
         VALUES (?, ?, 'registered', 'verified')`,
      );
      insert.run('claude', 'claude-opus-5-5');
      insert.run('codex', 'gpt-6.1-sol');
      app = buildApp({ db: dbManager });
      await app.ready();
    });
    afterEach(async () => {
      await app.close();
      dbManager.close();
    });

    it('takes the setting on create and update, and returns it', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/pipelines',
        payload: body({ browserEndpoint: true }),
      });
      expect(created.statusCode).toBe(201);
      const { id, review } = created.json().data as {
        id: string;
        review: { browserEndpoint?: boolean };
      };
      expect(review.browserEndpoint).toBe(true);

      const updated = await app.inject({
        method: 'PUT',
        url: `/api/pipelines/${id}`,
        payload: { review: { browserEndpoint: false } },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().data.review.browserEndpoint).toBeUndefined();
    });

    it.each([
      ['a stage on another mode', { sandbox: 'danger-full-access', browserEndpoint: true }],
      ['a value that is not a boolean', { browserEndpoint: 'yes' }],
    ])('refuses %s with 400', async (_name, review) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/pipelines',
        payload: body(review),
      });
      expect(response.statusCode).toBe(400);
    });
  });
});
