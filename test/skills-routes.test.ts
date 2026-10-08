import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDatabaseManager, type DatabaseManager } from '../src/db/connection.js';
import {
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  SKILL_BODY_MAX_LENGTH,
  skillContentHash,
  SkillStore,
} from '../src/db/index.js';
import { seedDefaultSkills } from '../src/db/seeds/skills.js';
import { buildApp } from '../src/server/app.js';
import { createDaemonServer, type DaemonServerInstance } from '../src/server/index.js';
import { PHASE_SKILLS } from '../src/supervisor/smoke.js';

describe('Skills REST endpoints (#M8.5·1)', () => {
  let app: FastifyInstance;
  let tempDir: string;
  let dbManager: DatabaseManager;
  const SKILL = {
    key: 'check-links',
    name: 'Check links',
    description: 'Checks every link of a report.',
    body: '# Check links\n\nOpen each link.\n',
  };
  const get = (url: string) => app.inject({ method: 'GET', url });
  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/skills', payload });
  const put = (key: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: `/api/skills/${key}`, payload });
  const versionRows = () =>
    (
      dbManager.getDatabase().prepare('SELECT COUNT(*) AS n FROM skill_versions').get() as {
        n: number;
      }
    ).n;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-skills-test-'));
    dbManager = createDatabaseManager({ dbPath: path.join(tempDir, 'test.db') });
    await dbManager.initialize();
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    seedDefaultSkills(dbManager.getDatabase());
    app = buildApp({ db: dbManager, logger: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await dbManager.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('lists every skill at its current version, without the body', async () => {
    const response = await get('/api/skills');
    expect(response.statusCode).toBe(200);
    const listed = response.json().data as Record<string, unknown>[];
    expect(listed.map((skill) => skill.key)).toEqual([...PHASE_SKILLS].sort());
    for (const skill of listed) {
      expect(Object.keys(skill).sort()).toEqual([
        'contentHash',
        'createdAt',
        'description',
        'isBuiltin',
        'key',
        'name',
        'updatedAt',
        'version',
      ]);
      expect(skill).toMatchObject({ version: 1, isBuiltin: true });
    }
  });

  it('reads a skill with its body and its versions, and one version by its number', async () => {
    const body = '# Review\n\nA second text.\n';
    expect((await put('review-report', { body })).statusCode).toBe(200);

    const read = (await get('/api/skills/review-report')).json().data;
    expect(read).toMatchObject({ key: 'review-report', version: 2, body, isBuiltin: true });
    expect(read.contentHash).toBe(skillContentHash(read.name, read.description, body));
    expect(read.versions.map((version: { version: number }) => version.version)).toEqual([1, 2]);
    expect(read.versions[1].contentHash).toBe(read.contentHash);
    for (const version of read.versions) expect(version).not.toHaveProperty('body');

    const first = (await get('/api/skills/review-report/versions/1')).json().data;
    expect(first).toMatchObject({ key: 'review-report', version: 1 });
    expect(first.body).toContain('# Review report skill');
    expect(first.contentHash).toBe(read.versions[0].contentHash);
    expect(first.contentHash).not.toBe(read.contentHash);
    expect((await get('/api/skills/review-report/versions/2')).json().data.body).toBe(body);
  });

  it.each([
    '/api/skills/no-such-skill',
    '/api/skills/no-such-skill/versions/1',
    '/api/skills/review-report/versions/2',
    '/api/skills/review-report/versions/0',
    '/api/skills/review-report/versions/-1',
    '/api/skills/review-report/versions/1.0',
    '/api/skills/review-report/versions/latest',
    '/api/skills/review-report/versions/1%20OR%201',
  ])('answers 404 for %s', async (url) => {
    const response = await get(url);
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
  });

  it('creates a skill at version 1 that is not built-in', async () => {
    const response = await post(SKILL);
    expect(response.statusCode).toBe(201);
    expect(response.json().data).toMatchObject({ ...SKILL, version: 1, isBuiltin: false });
    expect((await get('/api/skills/check-links')).json().data.versions).toHaveLength(1);
    expect((await get('/api/skills')).json().data).toHaveLength(5);
  });

  it('refuses a key that exists with 409, and leaves that skill as it was', async () => {
    const before = (await get('/api/skills/review-report')).json().data;
    const response = await post({ ...SKILL, key: 'review-report' });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    expect((await get('/api/skills/review-report')).json().data).toEqual(before);
  });

  it.each([
    ['a key that is not kebab-case', { key: 'Check_Links' }],
    ['a key with a path separator', { key: '../check-links' }],
    ['a key of 65 characters', { key: 'a'.repeat(65) }],
    ['an empty name', { name: '  ' }],
    ['an empty description', { description: '' }],
    ['an empty body', { body: ' \n' }],
    ['a body over the limit', { body: 'x'.repeat(SKILL_BODY_MAX_LENGTH + 1) }],
    ['a body that is not text', { body: 7 }],
    ['a built-in flag', { isBuiltin: true }],
    ['no key', { key: undefined }],
  ])('refuses a new skill with %s', async (_what, change) => {
    const response = await post({ ...SKILL, ...change });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({ code: 'BAD_REQUEST', statusCode: 400 });
    expect((await get('/api/skills')).json().data).toHaveLength(4);
    expect(versionRows()).toBe(4);
  });

  it('saves an update as a new version, and a save that changes nothing as none', async () => {
    await post(SKILL);
    const body = `${SKILL.body}\nThen close them.\n`;
    const updated = await put('check-links', { body });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data).toMatchObject({ version: 2, body, name: SKILL.name });

    const renamed = await put('check-links', { name: 'Check every link', description: 'New.' });
    expect(renamed.json().data).toMatchObject({ version: 3, name: 'Check every link', body });

    const same = await put('check-links', { body });
    expect(same.statusCode).toBe(200);
    expect(same.json().data).toEqual(renamed.json().data);
    expect(new SkillStore(dbManager.getDatabase()).listVersions('check-links')).toHaveLength(3);
  });

  it.each([
    ['nothing to change', {}],
    ['an empty name', { name: '' }],
    ['an empty body', { body: '   ' }],
    ['a body over the limit', { body: 'x'.repeat(SKILL_BODY_MAX_LENGTH + 1) }],
    ['another key', { key: 'another-key', body: 'x' }],
    ['a built-in flag', { isBuiltin: false, body: 'x' }],
  ])('refuses an update with %s', async (_what, payload) => {
    const before = (await get('/api/skills/review-report')).json().data;
    const response = await put('review-report', payload);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({ code: 'BAD_REQUEST', statusCode: 400 });
    expect((await get('/api/skills/review-report')).json().data).toEqual(before);
  });

  it('answers 404 for an update of an unknown key', async () => {
    const response = await put('no-such-skill', { body: 'x' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    expect(versionRows()).toBe(4);
  });

  it('has no route that deletes a skill or a version', async () => {
    for (const url of ['/api/skills/review-report', '/api/skills/review-report/versions/1']) {
      expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(404);
    }
    expect((await get('/api/skills')).json().data).toHaveLength(4);
    expect(versionRows()).toBe(4);
  });
});

describe('Skills in a daemon (#M8.5·1)', () => {
  let tempDir: string;
  const daemons: DaemonServerInstance[] = [];
  const daemon = async (dbPath: string) => {
    const instance = createDaemonServer({ dbPath, port: 0 });
    daemons.push(instance);
    await instance.start();
    return instance;
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-skills-daemon-'));
  });

  afterEach(async () => {
    for (const instance of daemons.splice(0)) await instance.stop();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('lists the four built-in skills on a new database, each at version 1 with its hash', async () => {
    const instance = await daemon(path.join(tempDir, 'baymax.db'));
    const listed = (await instance.app.inject({ method: 'GET', url: '/api/skills' })).json().data;
    expect(listed.map((skill: { key: string }) => skill.key).sort()).toEqual(
      [...PHASE_SKILLS].sort(),
    );
    for (const skill of listed) {
      expect(skill).toMatchObject({ version: 1, isBuiltin: true });
      const read = (
        await instance.app.inject({ method: 'GET', url: `/api/skills/${skill.key}` })
      ).json().data;
      expect(skill.contentHash).toBe(skillContentHash(read.name, read.description, read.body));
    }
  });

  it('keeps an edited built-in across a restart, and seeds no version over it', async () => {
    const dbPath = path.join(tempDir, 'baymax.db');
    const first = await daemon(dbPath);
    const body = '# Implement\n\nThe owner’s own text.\n';
    const edited = await first.app.inject({
      method: 'PUT',
      url: '/api/skills/implement-report',
      payload: { body },
    });
    expect(edited.json().data).toMatchObject({ version: 2, body });
    await first.stop();

    const second = await daemon(dbPath);
    const read = (
      await second.app.inject({ method: 'GET', url: '/api/skills/implement-report' })
    ).json().data;
    expect(read).toMatchObject({ version: 2, body, isBuiltin: true });
    expect(read.versions).toHaveLength(2);
    const listed = (await second.app.inject({ method: 'GET', url: '/api/skills' })).json().data;
    expect(listed.map((skill: { version: number }) => skill.version).sort()).toEqual([1, 1, 1, 2]);
  });
});
