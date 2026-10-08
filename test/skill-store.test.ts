import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  SKILL_BODY_MAX_LENGTH,
  SkillStore,
  SkillStoreError,
} from '../src/db/index.js';

/** The hash as the report defines it, computed here without the store's own function. */
const hashOf = (name: string, description: string, body: string) =>
  createHash('sha256').update(`${name}\n${description}\n${body}\n`, 'utf8').digest('hex');

describe('SkillStore (#M8.5·1)', () => {
  let dbManager: DatabaseManager;
  let store: SkillStore;
  const SKILL = {
    key: 'check-links',
    name: 'Check links',
    description: 'Checks every link of a report.',
    body: '# Check links\n\nOpen each link.\n',
  };
  const refusal = (run: () => unknown): SkillStoreError => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(SkillStoreError);
      return error as SkillStoreError;
    }
    throw new Error('the store did not refuse');
  };
  const versionRows = () =>
    (
      dbManager.getDatabase().prepare('SELECT COUNT(*) AS n FROM skill_versions').get() as {
        n: number;
      }
    ).n;

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    store = new SkillStore(dbManager.getDatabase());
  });

  afterEach(() => {
    dbManager.close();
  });

  it('creates a skill at version 1 with the hash of its name, description and body', () => {
    const created = store.createSkill(SKILL);
    expect(created).toMatchObject({ ...SKILL, version: 1, isBuiltin: false });
    expect(created.contentHash).toBe(hashOf(SKILL.name, SKILL.description, SKILL.body));
    expect(created.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(created.createdAt).toBeTruthy();
    expect(store.getSkill(SKILL.key)).toEqual(created);
    expect(store.createSkill({ ...SKILL, key: 'built-in', isBuiltin: true }).isBuiltin).toBe(true);
  });

  it('keeps the body as it was given, and trims the name and the description', () => {
    const body = '\n  indented first line\n\ntrailing blank lines\n\n';
    const created = store.createSkill({ ...SKILL, name: '  Padded  ', description: ' d ', body });
    expect(created).toMatchObject({ name: 'Padded', description: 'd', body });
  });

  it.each([
    ['an upper-case letter', 'Check-links'],
    ['an underscore', 'check_links'],
    ['a path separator', 'check/links'],
    ['a parent path', '../check-links'],
    ['a dot', 'check.links'],
    ['a leading hyphen', '-check'],
    ['a trailing hyphen', 'check-'],
    ['a double hyphen', 'check--links'],
    ['a space', 'check links'],
    ['a trailing newline', 'check-links\n'],
    ['nothing', ''],
    ['65 characters', 'a'.repeat(65)],
  ])('refuses a key with %s', (_what, key) => {
    expect(refusal(() => store.createSkill({ ...SKILL, key })).code).toBe('invalid');
    expect(store.listSkills()).toEqual([]);
  });

  it('accepts a key of 64 characters, and one of digits and single hyphens', () => {
    expect(store.createSkill({ ...SKILL, key: 'a'.repeat(64) }).key).toHaveLength(64);
    expect(store.createSkill({ ...SKILL, key: 'v2-check-9' }).key).toBe('v2-check-9');
  });

  it.each([
    ['name', { name: '   ' }],
    ['description', { description: '' }],
    ['body', { body: ' \n ' }],
    ['body', { body: 'x'.repeat(SKILL_BODY_MAX_LENGTH + 1) }],
  ])('refuses a skill whose %s is empty or too long', (_field, change) => {
    expect(refusal(() => store.createSkill({ ...SKILL, ...change })).code).toBe('invalid');
    expect(store.listSkills()).toEqual([]);
    expect(versionRows()).toBe(0);
  });

  it('refuses a key that exists, and leaves the skill as it was', () => {
    const created = store.createSkill(SKILL);
    const error = refusal(() => store.createSkill({ ...SKILL, body: 'another body' }));
    expect(error.code).toBe('conflict');
    expect(store.getSkill(SKILL.key)).toEqual(created);
    expect(versionRows()).toBe(1);
  });

  it('saves an update as version 2 and keeps version 1 readable, each with its own hash', () => {
    const first = store.createSkill(SKILL);
    const body = `${SKILL.body}\nThen close them.\n`;
    const second = store.updateSkill(SKILL.key, { body });

    expect(second).toMatchObject({ key: SKILL.key, version: 2, name: SKILL.name, body });
    expect(second.contentHash).toBe(hashOf(SKILL.name, SKILL.description, body));
    expect(second.contentHash).not.toBe(first.contentHash);
    expect(store.getSkill(SKILL.key)).toEqual(second);

    const kept = store.getSkillVersion(SKILL.key, 1)!;
    expect(kept).toMatchObject({ version: 1, body: SKILL.body, contentHash: first.contentHash });
    expect(store.getSkillVersion(SKILL.key, 2)).toEqual(second);
    expect(store.getSkillVersion(SKILL.key, 3)).toBeNull();
    expect(store.getSkillVersion('no-such-skill', 1)).toBeNull();
  });

  it('saves a change of name or description as a version too, and the hash covers both', () => {
    const first = store.createSkill(SKILL);
    const renamed = store.updateSkill(SKILL.key, { name: 'Check every link' });
    expect(renamed).toMatchObject({ version: 2, name: 'Check every link', body: SKILL.body });
    expect(renamed.contentHash).toBe(hashOf('Check every link', SKILL.description, SKILL.body));
    expect(renamed.contentHash).not.toBe(first.contentHash);

    const described = store.updateSkill(SKILL.key, { description: 'Another line.' });
    expect(described).toMatchObject({ version: 3, name: 'Check every link' });
    expect(described.contentHash).toBe(hashOf('Check every link', 'Another line.', SKILL.body));

    expect(store.listVersions(SKILL.key).map((version) => [version.version, version.name])).toEqual(
      [
        [1, 'Check links'],
        [2, 'Check every link'],
        [3, 'Check every link'],
      ],
    );
    expect(store.listVersions(SKILL.key)[0]).toEqual({
      version: 1,
      name: SKILL.name,
      description: SKILL.description,
      contentHash: first.contentHash,
      createdAt: first.createdAt,
    });
    expect(store.listVersions('no-such-skill')).toEqual([]);
  });

  it('adds no version for a save that changes nothing', () => {
    const first = store.createSkill(SKILL);
    expect(store.updateSkill(SKILL.key, { body: SKILL.body })).toEqual(first);
    expect(store.updateSkill(SKILL.key, { name: ` ${SKILL.name} ` })).toEqual(first);
    expect(store.updateSkill(SKILL.key, {})).toEqual(first);
    expect(versionRows()).toBe(1);
  });

  it('refuses an update of an unknown key, and one that empties a field', () => {
    expect(refusal(() => store.updateSkill('no-such-skill', { body: 'x' })).code).toBe('not_found');
    const first = store.createSkill(SKILL);
    for (const change of [{ name: ' ' }, { description: '' }, { body: '\n' }]) {
      expect(refusal(() => store.updateSkill(SKILL.key, change)).code).toBe('invalid');
    }
    expect(store.getSkill(SKILL.key)).toEqual(first);
    expect(versionRows()).toBe(1);
  });

  it('lists every skill at its current version, by key, without the body', () => {
    store.createSkill({ ...SKILL, key: 'b-skill' });
    store.createSkill({ ...SKILL, key: 'a-skill', isBuiltin: true });
    store.updateSkill('b-skill', { body: 'second body' });

    const listed = store.listSkills();
    expect(listed.map((skill) => [skill.key, skill.version, skill.isBuiltin])).toEqual([
      ['a-skill', 1, true],
      ['b-skill', 2, false],
    ]);
    expect(listed[1]!.contentHash).toBe(hashOf(SKILL.name, SKILL.description, 'second body'));
    for (const skill of listed) expect(skill).not.toHaveProperty('body');
  });
});
