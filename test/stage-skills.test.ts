import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  DEFAULT_PIPELINE_SEEDS,
  ExecutionStore,
  HarnessModelStore,
  migration020,
  MigrationRunner,
  PipelineStore,
  seedDefaultPipelines,
  seedDefaultSkills,
  SkillStore,
  type CreatePipelineInput,
} from '../src/db/index.js';
import { buildImplementationPrompt } from '../src/orchestrator/phases/implement.js';
import { OPERATOR_NOTE_LABEL } from '../src/orchestrator/phases/operatorNote.js';
import { buildRefinementPrompt } from '../src/orchestrator/phases/refine.js';
import { buildReviewPrompt } from '../src/orchestrator/phases/review.js';
import { buildReworkPrompt } from '../src/orchestrator/phases/rework.js';
import { buildApp } from '../src/server/app.js';
import { PHASE_SKILLS } from '../src/supervisor/smoke.js';
import { PHASE_BUILTIN_SKILL, SKILL_PHASES, stageSkill } from '../src/types/phaseSkills.js';

const BUILTINS = {
  refine: 'refine-report',
  implement: 'implement-report',
  review: 'review-report',
  rework: 'address-report-review',
};
const stage = { harness: 'claude', model: 'claude-opus-5-5' };
const pipeline = (overrides: Partial<CreatePipelineInput> = {}): CreatePipelineInput => ({
  name: 'Skilled',
  refine: stage,
  implement: stage,
  review: stage,
  rework: stage,
  ...overrides,
});
const skillsOf = (record: Record<string, unknown>) =>
  Object.fromEntries(
    SKILL_PHASES.map((phase) => [phase, (record[phase] as { skill?: string }).skill]),
  );

describe('One skill for each pipeline stage (#M8.5·2)', () => {
  let dbManager: DatabaseManager;
  const db = () => dbManager.getDatabase();
  const columns = (table: string) =>
    (db().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (row) => row.name,
    );
  const skillColumns = (id: string) =>
    db()
      .prepare(
        `SELECT refine_skill AS refine, implement_skill AS implement, review_skill AS review,
           rework_skill AS rework FROM pipelines WHERE id = ?`,
      )
      .get(id);

  afterEach(() => {
    dbManager.close();
  });

  describe('the built-in skill of a phase', () => {
    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
    });

    it('is the skill each phase ran before stages had one', () => {
      expect(PHASE_BUILTIN_SKILL).toEqual(BUILTINS);
      expect(SKILL_PHASES.map((phase) => PHASE_BUILTIN_SKILL[phase])).toEqual(PHASE_SKILLS);
    });

    it('is what a stage with no skill runs', () => {
      for (const phase of SKILL_PHASES) {
        expect(stageSkill(phase, { skill: 'strict-review' })).toBe('strict-review');
        expect(stageSkill(phase, { skill: '  strict-review ' })).toBe('strict-review');
        for (const none of [undefined, {}, { skill: '' }, { skill: '   ' }]) {
          expect(stageSkill(phase, none)).toBe(BUILTINS[phase]);
        }
      }
    });
  });

  describe('migration 020', () => {
    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      const upTo019 = DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 19);
      new MigrationRunner(db(), upTo019).runPendingMigrations();
      // A database from before: three seeded pipelines and one of the owner's own.
      seedDefaultPipelines(db());
      new PipelineStore(db()).createPipeline(pipeline({ name: 'Mine' }));
    });

    it('runs after migration 019 and gives every existing stage its phase’s built-in skill', () => {
      expect(DEFAULT_MIGRATIONS[19]).toBe(migration020);
      expect(columns('pipelines')).not.toContain('refine_skill');
      const before = new PipelineStore(db()).listPipelines();
      expect(before).toHaveLength(DEFAULT_PIPELINE_SEEDS.length + 1);

      const upTo020 = DEFAULT_MIGRATIONS.filter((migration) => migration.id <= 20);
      expect(new MigrationRunner(db(), upTo020).runPendingMigrations().appliedCount).toBe(1);

      expect(columns('pipelines').slice(-4)).toEqual([
        'refine_skill',
        'implement_skill',
        'review_skill',
        'rework_skill',
      ]);
      expect(columns('executions').slice(-2)).toEqual(['skill_key', 'skill_version']);
      const after = new PipelineStore(db()).listPipelines();
      expect(after.map((record) => record.id)).toEqual(before.map((record) => record.id));
      for (const record of after) {
        expect(skillColumns(record.id)).toEqual(BUILTINS);
        expect(skillsOf(record as never)).toEqual(BUILTINS);
        // Nothing else of the pipeline moved.
        const was = before.find((candidate) => candidate.id === record.id)!;
        for (const phase of SKILL_PHASES) {
          expect({ ...record[phase], skill: undefined }).toEqual({
            ...was[phase],
            skill: undefined,
          });
        }
      }
    });

    it.each(SKILL_PHASES)(
      'leaves no %s stage without a skill: the column refuses NULL',
      (phase) => {
        migration020.up(db());
        const { id } = new PipelineStore(db()).listPipelines()[0]!;
        expect(() =>
          db().prepare(`UPDATE pipelines SET ${phase}_skill = NULL WHERE id = ?`).run(id),
        ).toThrow(/NOT NULL/);
      },
    );

    it('down drops the six columns and keeps the rows; up then works again', () => {
      migration020.up(db());
      const store = new PipelineStore(db());
      const mine = store.listPipelines().find((record) => record.name === 'Mine')!;
      store.updatePipeline(mine.id, { review: { skill: 'strict-review' } });
      const pipelineColumns = columns('pipelines').slice(0, -4);
      const executionColumns = columns('executions').slice(0, -2);

      migration020.down(db());
      expect(columns('pipelines')).toEqual(pipelineColumns);
      expect(columns('executions')).toEqual(executionColumns);
      // A reader without the columns still gives each stage its built-in.
      expect(skillsOf(store.getPipeline(mine.id) as never)).toEqual(BUILTINS);
      expect(store.listPipelines()).toHaveLength(DEFAULT_PIPELINE_SEEDS.length + 1);

      migration020.up(db());
      expect(skillColumns(mine.id)).toEqual(BUILTINS);
    });
  });

  describe('pipeline store', () => {
    let store: PipelineStore;
    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      new MigrationRunner(db(), DEFAULT_MIGRATIONS).runPendingMigrations();
      store = new PipelineStore(db());
    });

    it('seeds every built-in pipeline with its phases’ built-in skills, named in the seed', () => {
      for (const seed of DEFAULT_PIPELINE_SEEDS) expect(skillsOf(seed as never)).toEqual(BUILTINS);
      for (const record of seedDefaultPipelines(store)) {
        expect(skillsOf(record as never)).toEqual(BUILTINS);
      }
    });

    it('saves the skill a stage names, and the built-in for a stage that names none', () => {
      const created = store.createPipeline(
        pipeline({ review: { ...stage, skill: 'strict-review' } }),
      );
      expect(skillsOf(created as never)).toEqual({ ...BUILTINS, review: 'strict-review' });
      expect(skillColumns(created.id)).toEqual({ ...BUILTINS, review: 'strict-review' });
      expect(store.getPipeline(created.id)).toEqual(created);
    });

    it('changes one stage’s skill, keeps it through other edits, and copies it into a clone', () => {
      const { id } = store.createPipeline(pipeline());
      const updated = store.updatePipeline(id, { rework: { skill: 'gentle-rework' } });
      expect(skillsOf(updated as never)).toEqual({ ...BUILTINS, rework: 'gentle-rework' });

      // An edit of another field of the stage, of another stage, or of the name leaves it alone.
      store.updatePipeline(id, { rework: { effort: 'high' } });
      store.updatePipeline(id, { review: { model: 'claude-sonnet-5-5' } });
      const renamed = store.updatePipeline(id, { name: 'Renamed' });
      expect(renamed.rework).toMatchObject({ skill: 'gentle-rework', effort: 'high' });
      expect(skillColumns(id)).toEqual({ ...BUILTINS, rework: 'gentle-rework' });

      const clone = store.clonePipeline(id, 'Copy');
      expect(skillsOf(clone as never)).toEqual({ ...BUILTINS, rework: 'gentle-rework' });
      expect(skillColumns(clone.id)).toEqual({ ...BUILTINS, rework: 'gentle-rework' });
    });

    it.each(SKILL_PHASES)('reads the %s stage’s own skill back from its column', (phase) => {
      const own = `own-${phase}`;
      const created = store.createPipeline(pipeline({ [phase]: { ...stage, skill: own } }));
      expect(skillColumns(created.id)).toEqual({ ...BUILTINS, [phase]: own });
      expect(skillsOf(store.getPipeline(created.id) as never)).toEqual({
        ...BUILTINS,
        [phase]: own,
      });
    });

    it('saves each stage’s own skill on every save path: create, update, and either as the default', () => {
      const FOUR = {
        refine: 'own-refine',
        implement: 'own-implement',
        review: 'own-review',
        rework: 'own-rework',
      };
      const named = (skills: Record<string, string>) =>
        Object.fromEntries(
          SKILL_PHASES.map((phase) => [phase, { ...stage, skill: skills[phase] }]),
        );

      const plain = store.createPipeline(pipeline({ name: 'Plain', ...named(FOUR) }));
      expect(skillColumns(plain.id)).toEqual(FOUR);
      const asDefault = store.createPipeline(
        pipeline({ name: 'Default', ...named(FOUR), isDefault: true }),
      );
      expect(asDefault.isDefault).toBe(true);
      expect(skillColumns(asDefault.id)).toEqual(FOUR);
      expect(skillsOf(asDefault as never)).toEqual(FOUR);

      // Update: four other skills, each on its own stage, without and with becoming the default.
      const OTHER = {
        refine: 'other-refine',
        implement: 'other-implement',
        review: 'other-review',
        rework: 'other-rework',
      };
      const edit = Object.fromEntries(
        SKILL_PHASES.map((phase) => [phase, { skill: OTHER[phase] }]),
      );
      expect(skillsOf(store.updatePipeline(asDefault.id, edit) as never)).toEqual(OTHER);
      expect(skillColumns(asDefault.id)).toEqual(OTHER);
      const madeDefault = store.updatePipeline(plain.id, { ...edit, isDefault: true });
      expect(madeDefault.isDefault).toBe(true);
      expect(skillsOf(madeDefault as never)).toEqual(OTHER);
      expect(skillColumns(plain.id)).toEqual(OTHER);
      expect(store.getPipeline(asDefault.id)!.isDefault).toBe(false);
    });

    it('sets a stage back to its phase’s built-in skill', () => {
      const { id } = store.createPipeline(
        pipeline({ review: { ...stage, skill: 'strict-review' } }),
      );
      expect(skillColumns(id)).toEqual({ ...BUILTINS, review: 'strict-review' });
      const back = store.updatePipeline(id, { review: { skill: 'review-report' } });
      expect(skillsOf(back as never)).toEqual(BUILTINS);
      expect(skillColumns(id)).toEqual(BUILTINS);
    });

    it('refuses a stage whose skill is empty, on create and on update', () => {
      for (const skill of ['', '   ']) {
        expect(() => store.createPipeline(pipeline({ review: { ...stage, skill } }))).toThrow(
          'Pipeline stage "review" requires a skill',
        );
      }
      expect(store.listPipelines()).toEqual([]);
      const created = store.createPipeline(pipeline());
      expect(() => store.updatePipeline(created.id, { review: { skill: ' ' } })).toThrow(
        'Pipeline stage "review" requires a skill',
      );
      expect(store.getPipeline(created.id)).toEqual(created);
    });
  });

  describe('the phase prompts', () => {
    const FILE = '/repo/docs/tasks/task-a.html';
    const builders = [
      ['refine', buildRefinementPrompt],
      ['implement', buildImplementationPrompt],
      ['review', buildReviewPrompt],
      ['rework', buildReworkPrompt],
    ] as const;
    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
    });

    it.each(builders)(
      '%s names the stage’s skill, and its built-in when given none',
      (phase, build) => {
        expect(build(FILE)).toBe(`/${BUILTINS[phase]} ${FILE}`);
        expect(build(FILE, undefined, undefined)).toBe(`/${BUILTINS[phase]} ${FILE}`);
        expect(build(FILE, undefined, 'strict-review')).toBe(`/strict-review ${FILE}`);
        // The retry note still follows the command.
        expect(build(FILE, 'Read Details again.', 'strict-review')).toBe(
          `/strict-review ${FILE}\n\n${OPERATOR_NOTE_LABEL} Read Details again.`,
        );
      },
    );
  });

  describe('execution records', () => {
    let store: ExecutionStore;
    const started = {
      taskFile: 'docs/tasks/task-a.html',
      phase: 'review' as const,
      harness: 'codex',
      model: 'gpt-6.1-sol',
      command: 'codex',
      args: ['exec'],
      cwd: '/repo',
      env: {},
    };
    beforeEach(() => {
      dbManager = new DatabaseManager({ dbPath: ':memory:' });
      new MigrationRunner(db(), DEFAULT_MIGRATIONS).runPendingMigrations();
      store = new ExecutionStore(db());
    });

    it('keeps the skill key and version a run was started with', () => {
      store.start({ ...started, id: 'with', skillKey: 'strict-review', skillVersion: 3 });
      expect(store.get('with')).toMatchObject({ skillKey: 'strict-review', skillVersion: 3 });
      // A key the registry did not hold has no version.
      store.start({ ...started, id: 'unknown', skillKey: 'gone', skillVersion: null });
      expect(store.get('unknown')).toMatchObject({ skillKey: 'gone', skillVersion: null });
      // A repeat of an ID keeps the first row, with its skill.
      store.start({ ...started, id: 'with', skillKey: 'another', skillVersion: 9 });
      expect(store.get('with')).toMatchObject({ skillKey: 'strict-review', skillVersion: 3 });
    });

    it('has neither for a run started without one, as every run from before', () => {
      store.start({ ...started, id: 'without' });
      expect(store.get('without')).toMatchObject({ skillKey: null, skillVersion: null });
    });

    it('writes a reply turn’s link and its skill together', () => {
      store.start({ ...started, id: 'first', skillKey: 'strict-review', skillVersion: 1 });
      store.start({
        ...started,
        id: 'reply',
        continuesExecutionId: 'first',
        skillKey: 'strict-review',
        skillVersion: 1,
      });
      expect(store.get('reply')).toMatchObject({
        continuesExecutionId: 'first',
        skillKey: 'strict-review',
        skillVersion: 1,
      });
    });
  });
});

describe('A stage’s skill through the pipelines API (#M8.5·2)', () => {
  let app: FastifyInstance;
  let tempDir: string;
  let dbManager: DatabaseManager;
  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/pipelines', payload });
  const put = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: `/api/pipelines/${id}`, payload });
  const read = async (id: string) =>
    (await app.inject({ method: 'GET', url: `/api/pipelines/${id}` })).json().data;
  const withSkills = (overrides: Record<string, unknown> = {}) => ({
    name: 'Skilled',
    refine: { ...stage, skill: 'refine-report' },
    implement: { ...stage, skill: 'implement-report' },
    review: { ...stage, skill: 'review-report' },
    rework: { ...stage, skill: 'address-report-review' },
    ...overrides,
  });
  const names = async () =>
    (
      (await app.inject({ method: 'GET', url: '/api/pipelines' })).json().data as { name: string }[]
    ).map((record) => record.name);

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-stage-skills-'));
    dbManager = new DatabaseManager({ dbPath: path.join(tempDir, 'test.db') });
    const db = dbManager.getDatabase();
    new MigrationRunner(db, DEFAULT_MIGRATIONS).runPendingMigrations();
    seedDefaultSkills(db);
    new SkillStore(db).createSkill({
      key: 'strict-review',
      name: 'Strict review',
      description: 'Reviews strictly.',
      body: '# Strict review\n',
    });
    new HarnessModelStore(db).ensureRegistered(stage.harness, stage.model);
    app = buildApp({ db: dbManager, logger: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('creates a pipeline whose stages each name a stored skill, and returns them', async () => {
    const response = await post(withSkills({ review: { ...stage, skill: 'strict-review' } }));
    expect(response.statusCode).toBe(201);
    const created = response.json().data;
    expect(skillsOf(created)).toEqual({ ...BUILTINS, review: 'strict-review' });
    expect(skillsOf(await read(created.id))).toEqual({ ...BUILTINS, review: 'strict-review' });
    // Any stored skill may be named by any stage.
    const swapped = await post(
      withSkills({ name: 'Swapped', refine: { ...stage, skill: 'strict-review' } }),
    );
    expect(swapped.statusCode).toBe(201);
  });

  it.each(SKILL_PHASES)('refuses a new pipeline whose %s stage has no skill', async (phase) => {
    for (const without of [stage, { ...stage, skill: '' }, { ...stage, skill: '  ' }]) {
      const response = await post(withSkills({ [phase]: without }));
      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(`${phase}.skill: Skill is required`);
    }
    for (const notText of [null, 7, ['review-report']]) {
      expect((await post(withSkills({ [phase]: { ...stage, skill: notText } }))).statusCode).toBe(
        400,
      );
    }
    expect(await names()).toEqual([]);
  });

  it.each(SKILL_PHASES)(
    'refuses a new pipeline whose %s stage names a skill that does not exist',
    async (phase) => {
      const response = await post(withSkills({ [phase]: { ...stage, skill: 'no-such-skill' } }));
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatchObject({
        code: 'BAD_REQUEST',
        message: `Stage "${phase}": no skill with key "no-such-skill"`,
      });
      expect(await names()).toEqual([]);
    },
  );

  it('changes a stage’s skill with an update, and keeps it when an update leaves it out', async () => {
    const { id } = (await post(withSkills())).json().data;
    const changed = await put(id, { review: { skill: 'strict-review' } });
    expect(changed.statusCode).toBe(200);
    expect(skillsOf(changed.json().data)).toEqual({ ...BUILTINS, review: 'strict-review' });

    for (const edit of [
      { name: 'Renamed' },
      { review: { effort: 'high' } },
      { maxReviewRounds: 5 },
    ]) {
      const response = await put(id, edit);
      expect(response.statusCode).toBe(200);
      expect(response.json().data.review.skill).toBe('strict-review');
    }
    expect(skillsOf(await read(id))).toEqual({ ...BUILTINS, review: 'strict-review' });
  });

  it('saves a stage’s skill when the request also makes the pipeline the default', async () => {
    const created = await post(
      withSkills({ isDefault: true, review: { ...stage, skill: 'strict-review' } }),
    );
    expect(created.statusCode).toBe(201);
    expect(created.json().data.isDefault).toBe(true);
    expect(skillsOf(await read(created.json().data.id))).toEqual({
      ...BUILTINS,
      review: 'strict-review',
    });

    const other = (await post(withSkills({ name: 'Other' }))).json().data;
    const changed = await put(other.id, { isDefault: true, rework: { skill: 'strict-review' } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().data.isDefault).toBe(true);
    expect(skillsOf(await read(other.id))).toEqual({ ...BUILTINS, rework: 'strict-review' });
  });

  it('sets a stage back to its built-in skill with an update', async () => {
    const { id } = (await post(withSkills({ review: { ...stage, skill: 'strict-review' } }))).json()
      .data;
    const back = await put(id, { review: { skill: 'review-report' } });
    expect(back.statusCode).toBe(200);
    expect(skillsOf(back.json().data)).toEqual(BUILTINS);
    expect(skillsOf(await read(id))).toEqual(BUILTINS);
  });

  it('saves a stored key sent with spaces around it, without them', async () => {
    const created = await post(withSkills({ review: { ...stage, skill: '  strict-review ' } }));
    expect(created.statusCode).toBe(201);
    const { id } = created.json().data;
    expect(skillsOf(await read(id))).toEqual({ ...BUILTINS, review: 'strict-review' });

    const changed = await put(id, { rework: { skill: ' strict-review  ' } });
    expect(changed.statusCode).toBe(200);
    expect(skillsOf(await read(id))).toEqual({
      ...BUILTINS,
      review: 'strict-review',
      rework: 'strict-review',
    });
  });

  it('refuses an update that names an unknown skill or none, and saves nothing of it', async () => {
    const { id } = (await post(withSkills())).json().data;
    const before = await read(id);

    const unknown = await put(id, { name: 'Renamed', rework: { skill: 'no-such-skill' } });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error.message).toBe('Stage "rework": no skill with key "no-such-skill"');
    for (const none of ['', '  ', null]) {
      const response = await put(id, { name: 'Renamed', rework: { skill: none } });
      expect(response.statusCode).toBe(400);
    }
    expect(await read(id)).toEqual(before);
  });

  it('copies each stage’s skill into a clone', async () => {
    const { id } = (await post(withSkills({ review: { ...stage, skill: 'strict-review' } }))).json()
      .data;
    const clone = await app.inject({
      method: 'POST',
      url: `/api/pipelines/${id}/clone`,
      payload: { name: 'Copy' },
    });
    expect(clone.statusCode).toBe(201);
    expect(skillsOf(clone.json().data)).toEqual({ ...BUILTINS, review: 'strict-review' });
  });
});
