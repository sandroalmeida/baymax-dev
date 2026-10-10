import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  seedDefaultSkills,
  SkillStore,
} from '../src/db/index.js';
import { getAgentsHomeDir } from '../src/db/paths.js';
import { buildApp } from '../src/server/app.js';
import {
  applyAlignment,
  previewAlignment,
  SkillAlignError,
  type AppliedFile,
} from '../src/skills/install.js';
import { renderOpenAiYaml, renderSkillFile } from '../src/skills/render.js';

const BUILTINS = ['address-report-review', 'implement-report', 'refine-report', 'review-report'];
const BY_HAND = (key: string, agent: string) =>
  `---\nname: ${key}\ndescription: Written by hand for ${agent}.\n---\n\n# ${key}\n\nBy hand.\n`;
const YAML_BY_HAND = (key: string) =>
  `interface:\n  display_name: "${key} by hand"\n  short_description: "By hand"\n  default_prompt: "Use $${key} by hand."\n`;

interface AlignmentFileView {
  key: string;
  file: string;
  path: string;
  status: string;
  registryVersion: number;
  installedVersion: number | null;
  diff?: { kind: string; text: string }[];
  rendered?: string;
  reason?: string;
  note?: string;
}
interface AgentView {
  agent: string;
  supported: boolean;
  reason?: string;
  skillsDir?: string;
  files: AlignmentFileView[];
}

describe('Align: skills rendered and installed for each agent (#M8.6·1)', () => {
  let app: FastifyInstance;
  let dbManager: DatabaseManager;
  let store: SkillStore;
  /** Everything a test may touch: the stand-in home, the backups, and a folder outside both. */
  let root: string;
  let home: string;
  let backups: string;
  let outside: string;

  const claude = (...parts: string[]) => path.join(home, '.claude', 'skills', ...parts);
  const codex = (...parts: string[]) => path.join(home, '.codex', 'skills', ...parts);
  const write = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  const read = (file: string) => fs.readFile(file, 'utf8');
  const exists = (file: string) =>
    fs.lstat(file).then(
      () => true,
      () => false,
    );

  /** Every path under the test's root with what it is: a folder, a link, or a file's bytes and time. */
  async function snapshot(dir = root): Promise<Record<string, string>> {
    const entries: Record<string, string> = {};
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const name = path.relative(root, full);
      if (entry.isSymbolicLink()) entries[name] = `link → ${await fs.readlink(full)}`;
      else if (entry.isDirectory()) {
        entries[name] = 'folder';
        Object.assign(entries, await snapshot(full));
      } else {
        const stat = await fs.stat(full);
        // A file a test made unreadable is known by its size and time.
        const bytes = await fs.readFile(full).catch(() => `unreadable, ${stat.size} bytes`);
        const hash = createHash('sha256').update(bytes).digest('hex');
        entries[name] = `file ${hash} mode ${stat.mode & 0o777} at ${stat.mtimeMs}`;
      }
    }
    return entries;
  }
  /** The paths that are new, gone or different after something was done. */
  async function changedSince(before: Record<string, string>): Promise<string[]> {
    const after = await snapshot();
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((name) => before[name] !== after[name])
      .sort();
  }

  const preview = async (query = '') => {
    const response = await app.inject({ method: 'GET', url: `/api/skill-alignment${query}` });
    return { status: response.statusCode, body: response.json() };
  };
  const agentsOf = async (query = '') => (await preview(query)).body.data.agents as AgentView[];
  const filesOf = async (agent: string, query = '') =>
    (await agentsOf(query)).find((entry) => entry.agent === agent)!.files;
  const statuses = async (agent: string, query = '') =>
    Object.fromEntries(
      (await filesOf(agent, query)).map((file) => [`${file.key}/${file.file}`, file.status]),
    );
  /**
   * Holds, for every apply of this file, what the fifth criterion says: the only paths that
   * changed are the files the answer names as created or replaced (with the folders made for
   * them) and backups; and nothing at all when nothing was answered as written.
   */
  async function expectOnlyNamedPathsChanged(
    before: Record<string, string>,
    files: Array<{ path: string; action: string }> | null,
  ) {
    const changed = await changedSince(before);
    if (!files) {
      expect(changed).toEqual([]);
      return;
    }
    const allowed = new Set<string>();
    for (const file of files) {
      if (file.action !== 'created' && file.action !== 'replaced') continue;
      // By its real place: the owner's skills folder may be kept elsewhere through a link.
      let at = path.relative(root, await fs.realpath(file.path));
      while (at !== '.' && at !== '') {
        allowed.add(at);
        at = path.dirname(at);
      }
    }
    const backupsAt = path.relative(root, path.dirname(backups));
    expect(changed.filter((name) => !allowed.has(name) && !name.startsWith(backupsAt))).toEqual([]);
    // Nothing is left beside a file that was written.
    expect(changed.filter((name) => name.includes('baymax-tmp'))).toEqual([]);
  }
  const apply = async (payload: unknown) => {
    const before = await snapshot();
    const response = await app.inject({
      method: 'POST',
      url: '/api/skill-alignment/apply',
      payload: payload as Record<string, unknown>,
    });
    const body = response.json();
    await expectOnlyNamedPathsChanged(before, response.statusCode === 200 ? body.data.files : null);
    return { status: response.statusCode, body };
  };
  /** The installer called as M8.6·2 will call it, held to the same rule. */
  const install = async (...args: Parameters<typeof applyAlignment>) => {
    const before = await snapshot();
    const result = await applyAlignment(...args);
    await expectOnlyNamedPathsChanged(before, result.files);
    return result;
  };

  /** The four built-in skills as they are installed today: by hand, with no marker. */
  async function installedByHand() {
    for (const key of BUILTINS) {
      await write(claude(key, 'SKILL.md'), BY_HAND(key, 'Claude'));
      await write(codex(key, 'SKILL.md'), BY_HAND(key, 'Codex'));
      await write(codex(key, 'agents', 'openai.yaml'), YAML_BY_HAND(key));
    }
    // Things in those folders that are not Baymax's: another skill, and a file beside SKILL.md.
    await write(claude('vision', 'SKILL.md'), BY_HAND('vision', 'Claude'));
    await write(codex('refine-report', 'notes.txt'), 'A note of the owner.\n');
  }

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-align-')));
    home = path.join(root, 'home');
    backups = path.join(root, 'baymax-home', 'skill-backups');
    outside = path.join(root, 'outside');
    await fs.mkdir(home);
    await fs.mkdir(outside);
    dbManager = new DatabaseManager({ dbPath: path.join(root, 'test.db') });
    const db = dbManager.getDatabase();
    new MigrationRunner(db, DEFAULT_MIGRATIONS).runPendingMigrations();
    seedDefaultSkills(db);
    store = new SkillStore(db);
    app = buildApp({
      db: dbManager,
      logger: false,
      skillAlignment: { homeDir: home, backupDir: backups },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  describe('preview', () => {
    it('shows a diff for each file that differs from today’s copies, and changes nothing on disk', async () => {
      await installedByHand();
      const before = await snapshot();
      const { status, body } = await preview();
      expect(status).toBe(200);
      const agents = body.data.agents as AgentView[];
      expect(agents.map((entry) => [entry.agent, entry.supported])).toEqual([
        ['claude', true],
        ['codex', true],
        ['agy', true],
        ['opencode', false],
        ['homelab', false],
      ]);
      expect(agents[0]!.skillsDir).toBe(claude());
      expect(agents[1]!.skillsDir).toBe(codex());

      // Claude: one file a skill, each one different from the hand-written copy.
      expect(agents[0]!.files.map((file) => [file.key, file.file, file.status])).toEqual(
        BUILTINS.map((key) => [key, 'SKILL.md', 'differs']),
      );
      // Codex: the same, and the yaml that is there is kept.
      expect(agents[1]!.files.map((file) => [file.key, file.file, file.status])).toEqual(
        BUILTINS.flatMap((key) => [
          [key, 'SKILL.md', 'differs'],
          [key, 'agents/openai.yaml', 'kept'],
        ]),
      );

      const review = agents[0]!.files.find((file) => file.key === 'review-report')!;
      expect(review.path).toBe(claude('review-report', 'SKILL.md'));
      expect(review.registryVersion).toBe(1);
      // A hand-written file has no marker.
      expect(review.installedVersion).toBeNull();
      expect(review.rendered).toBeUndefined();
      const stored = store.getSkill('review-report')!;
      const lines = review.diff!;
      // The installed file and the new one can both be read back from the diff, in order.
      const installed = lines.filter((line) => line.kind !== 'added').map((line) => line.text);
      const rendered = lines.filter((line) => line.kind !== 'removed').map((line) => line.text);
      expect(`${installed.join('\n')}\n`).toBe(BY_HAND('review-report', 'Claude'));
      expect(`${rendered.join('\n')}\n`).toBe(renderSkillFile(stored, 'claude'));
      expect(lines).toContainEqual({ kind: 'same', text: 'name: review-report' });
      expect(lines).toContainEqual({
        kind: 'removed',
        text: 'description: Written by hand for Claude.',
      });
      expect(lines).toContainEqual({ kind: 'removed', text: 'By hand.' });
      expect(lines).toContainEqual({
        kind: 'added',
        text: `<!-- baymax-skill: review-report version 1 hash ${stored.contentHash} -->`,
      });
      // A kept file is not compared: no diff, no text, no version.
      const kept = agents[1]!.files.find((file) => file.file === 'agents/openai.yaml')!;
      expect(kept).toEqual({
        key: 'address-report-review',
        file: 'agents/openai.yaml',
        path: codex('address-report-review', 'agents', 'openai.yaml'),
        status: 'kept',
        registryVersion: 1,
        installedVersion: null,
      });

      expect(await changedSince(before)).toEqual([]);
    });

    it('reports a file that is not there as missing, with the text that would be written', async () => {
      // Nothing is installed: not even the agents' folders exist.
      const before = await snapshot();
      const agents = await agentsOf();
      expect(agents[0]!.files.map((file) => file.status)).toEqual(Array(4).fill('missing'));
      expect(agents[1]!.files.map((file) => file.status)).toEqual(Array(8).fill('missing'));
      const stored = store.getSkill('refine-report')!;
      const files = agents[1]!.files.filter((file) => file.key === 'refine-report');
      expect(files.map((file) => file.rendered)).toEqual([
        renderSkillFile(stored, 'codex'),
        renderOpenAiYaml(stored),
      ]);
      expect(files.every((file) => file.diff === undefined)).toBe(true);
      expect(files.every((file) => file.installedVersion === null)).toBe(true);
      // The preview made no folder on its way.
      expect(await changedSince(before)).toEqual([]);
      expect(await exists(path.join(home, '.claude'))).toBe(false);
    });

    it('says why nothing is written for OpenCode and for a home-lab model', async () => {
      const agents = await agentsOf();
      expect(agents.filter((agent) => !agent.supported)).toEqual([
        {
          agent: 'opencode',
          supported: false,
          reason: 'OpenCode has no verified skill folder: nothing is written for it',
          files: [],
          skills: [],
        },
        {
          agent: 'homelab',
          supported: false,
          reason: 'A home-lab model has no skill folder: nothing is written for it',
          files: [],
          skills: [],
        },
      ]);
    });

    it('answers for one agent and for one skill when asked', async () => {
      await installedByHand();
      const one = await agentsOf('?agent=codex&key=review-report');
      expect(one.map((entry) => entry.agent)).toEqual(['codex']);
      expect(one[0]!.files.map((file) => [file.key, file.file])).toEqual([
        ['review-report', 'SKILL.md'],
        ['review-report', 'agents/openai.yaml'],
      ]);
      expect((await agentsOf('?agent=opencode')).map((entry) => entry.supported)).toEqual([false]);
      expect((await agentsOf('?key=refine-report')).map((entry) => entry.files.length)).toEqual([
        1, 2, 1, 0, 0,
      ]);
    });

    it('refuses an agent it does not know and a key that is none, and reads nothing for them', async () => {
      expect(await preview('?agent=gemini')).toMatchObject({
        status: 400,
        body: { error: { message: 'Unknown agent "gemini"' } },
      });
      expect(await preview(`?key=${encodeURIComponent('../outside')}`)).toMatchObject({
        status: 400,
        body: { error: { message: '"../outside" is not a skill key: it must be kebab-case' } },
      });
      expect(await preview('?key=no-such-skill')).toMatchObject({
        status: 404,
        body: { error: { message: 'No skill with key "no-such-skill"' } },
      });
    });
  });

  describe('apply', () => {
    it('writes the rendered files, backs up each one it replaces, and leaves a preview with nothing to do', async () => {
      await installedByHand();
      const before = await snapshot();
      const { status, body } = await apply({ agents: ['claude', 'codex'], keys: BUILTINS });
      expect(status).toBe(200);
      const files = body.data.files as Array<Record<string, string>>;
      const backupDir = body.data.backupDir as string;
      expect(path.dirname(backupDir)).toBe(backups);
      expect(path.basename(backupDir)).toMatch(/^\d{8}T\d{6}Z$/);

      expect(files.map((file) => [file.agent, file.key, file.file, file.action])).toEqual([
        ...BUILTINS.map((key) => ['claude', key, 'SKILL.md', 'replaced']),
        ...BUILTINS.flatMap((key) => [
          ['codex', key, 'SKILL.md', 'replaced'],
          ['codex', key, 'agents/openai.yaml', 'kept'],
        ]),
      ]);
      for (const key of BUILTINS) {
        const stored = store.getSkill(key)!;
        expect(await read(claude(key, 'SKILL.md'))).toBe(renderSkillFile(stored, 'claude'));
        expect(await read(codex(key, 'SKILL.md'))).toBe(renderSkillFile(stored, 'codex'));
        // The backup holds the bytes each replaced file had.
        expect(await read(path.join(backupDir, 'claude', key, 'SKILL.md'))).toBe(
          BY_HAND(key, 'Claude'),
        );
        expect(await read(path.join(backupDir, 'codex', key, 'SKILL.md'))).toBe(
          BY_HAND(key, 'Codex'),
        );
        // The yaml that was there has the bytes it had, and no backup: it was not replaced.
        expect(await read(codex(key, 'agents', 'openai.yaml'))).toBe(YAML_BY_HAND(key));
        expect(await exists(path.join(backupDir, 'codex', key, 'agents'))).toBe(false);
      }
      expect(files.find((file) => file.action === 'replaced')!.backup).toBe(
        path.join(backupDir, 'claude', 'address-report-review', 'SKILL.md'),
      );
      expect(files.find((file) => file.action === 'kept')!.backup).toBeUndefined();

      // Only the eight files named, and the backups: nothing else under the test's root moved.
      const changed = await changedSince(before);
      const written = BUILTINS.flatMap((key) => [
        path.relative(root, claude(key, 'SKILL.md')),
        path.relative(root, codex(key, 'SKILL.md')),
      ]);
      expect(changed.filter((name) => !name.startsWith('baymax-home')).sort()).toEqual(
        written.sort(),
      );
      expect(changed.some((name) => name.includes('baymax-tmp'))).toBe(false);
      expect(await read(claude('vision', 'SKILL.md'))).toBe(BY_HAND('vision', 'Claude'));
      expect(await read(codex('refine-report', 'notes.txt'))).toBe('A note of the owner.\n');

      // A second preview: every SKILL.md is what would be written; each yaml is kept.
      expect(Object.values(await statuses('claude'))).toEqual(Array(4).fill('same'));
      expect(await statuses('codex')).toEqual(
        Object.fromEntries(
          BUILTINS.flatMap((key) => [
            [`${key}/SKILL.md`, 'same'],
            [`${key}/agents/openai.yaml`, 'kept'],
          ]),
        ),
      );
      expect((await filesOf('claude')).map((file) => file.installedVersion)).toEqual([1, 1, 1, 1]);
    });

    it('creates what is missing, with its folders, and the yaml for Codex', async () => {
      const { status, body } = await apply({ agents: ['codex'], keys: ['review-report'] });
      expect(status).toBe(200);
      expect(body.data.backupDir).toBeNull();
      expect(
        (body.data.files as Array<Record<string, string>>).map((file) => [file.file, file.action]),
      ).toEqual([
        ['SKILL.md', 'created'],
        ['agents/openai.yaml', 'created'],
      ]);
      const stored = store.getSkill('review-report')!;
      expect(await read(codex('review-report', 'SKILL.md'))).toBe(renderSkillFile(stored, 'codex'));
      expect(await read(codex('review-report', 'agents', 'openai.yaml'))).toBe(
        renderOpenAiYaml(stored),
      );
      // Nothing was replaced, so no backup folder was made.
      expect(await exists(path.join(root, 'baymax-home'))).toBe(false);
      // The yaml Baymax made is kept from now on, like one written by hand.
      expect(await statuses('codex', '?key=review-report')).toEqual({
        'review-report/SKILL.md': 'same',
        'review-report/agents/openai.yaml': 'kept',
      });
    });

    it('writes only the agents and the skills the request names', async () => {
      await installedByHand();
      const before = await snapshot();
      expect((await apply({ agents: ['claude'], keys: ['refine-report'] })).status).toBe(200);
      const changed = (await changedSince(before)).filter(
        (name) => !name.startsWith('baymax-home'),
      );
      expect(changed).toEqual([path.relative(root, claude('refine-report', 'SKILL.md'))]);
      expect(await statuses('claude')).toMatchObject({
        'refine-report/SKILL.md': 'same',
        'review-report/SKILL.md': 'differs',
      });
      expect((await statuses('codex'))['refine-report/SKILL.md']).toBe('differs');
    });

    it('does not write a file again that is already what would be written', async () => {
      expect((await apply({ agents: ['claude'], keys: ['refine-report'] })).status).toBe(200);
      const before = await snapshot();
      const { status, body } = await apply({ agents: ['claude'], keys: ['refine-report'] });
      expect(status).toBe(200);
      expect(body.data).toEqual({
        files: [
          {
            agent: 'claude',
            key: 'refine-report',
            file: 'SKILL.md',
            path: claude('refine-report', 'SKILL.md'),
            action: 'unchanged',
          },
        ],
        backupDir: null,
      });
      // Not a byte and not a modification time moved, and no backup was made.
      expect(await changedSince(before)).toEqual([]);
    });

    it('reports the version an installed file came from once the skill has a newer one', async () => {
      await apply({ agents: ['claude'], keys: ['review-report'] });
      store.updateSkill('review-report', { body: '# Review report\n\nA second version.\n' });
      const [file] = await filesOf('claude', '?key=review-report');
      expect(file).toMatchObject({ status: 'differs', installedVersion: 1, registryVersion: 2 });

      const applied = await apply({ agents: ['claude'], keys: ['review-report'] });
      expect(applied.body.data.files[0]).toMatchObject({ action: 'replaced' });
      expect((await filesOf('claude', '?key=review-report'))[0]).toMatchObject({
        status: 'same',
        installedVersion: 2,
        registryVersion: 2,
      });
      // A copy edited by hand after an install keeps its marker and differs.
      const edited = `${await read(claude('review-report', 'SKILL.md'))}`.replace(
        'A second version.',
        'Edited by hand.',
      );
      await write(claude('review-report', 'SKILL.md'), edited);
      expect((await filesOf('claude', '?key=review-report'))[0]).toMatchObject({
        status: 'differs',
        installedVersion: 2,
      });
    });

    it('takes a marker that names another skill for none', async () => {
      // A folder copied from another skill's: both files carry that skill's marker.
      const hash = 'a'.repeat(64);
      await write(
        claude('review-report', 'SKILL.md'),
        `Copied.\n<!-- baymax-skill: refine-report version 9 hash ${hash} -->\n`,
      );
      await write(
        codex('review-report', 'agents', 'openai.yaml'),
        `# baymax-skill: refine-report version 7 hash ${hash}\ninterface:\n  display_name: "Copied"\n`,
      );
      expect((await filesOf('claude', '?key=review-report'))[0]).toMatchObject({
        status: 'differs',
        installedVersion: null,
      });
      expect((await filesOf('codex', '?key=review-report'))[1]).toMatchObject({
        file: 'agents/openai.yaml',
        status: 'kept',
        installedVersion: null,
      });
      // The same markers with this skill's own key count.
      await write(
        claude('review-report', 'SKILL.md'),
        `Edited.\n<!-- baymax-skill: review-report version 9 hash ${hash} -->\n`,
      );
      await write(
        codex('review-report', 'agents', 'openai.yaml'),
        `# baymax-skill: review-report version 7 hash ${hash}\ninterface:\n  display_name: "Kept"\n`,
      );
      expect((await filesOf('claude', '?key=review-report'))[0]!.installedVersion).toBe(9);
      expect((await filesOf('codex', '?key=review-report'))[1]!.installedVersion).toBe(7);
    });

    it('reports the version a yaml of its own came from, and none for one written by hand', async () => {
      // Written by hand: kept, and no version.
      await write(codex('refine-report', 'agents', 'openai.yaml'), YAML_BY_HAND('refine-report'));
      expect((await filesOf('codex', '?key=refine-report'))[1]).toMatchObject({
        file: 'agents/openai.yaml',
        status: 'kept',
        installedVersion: null,
      });

      // Created by Baymax: kept from then on, and its marker says which version it came from.
      await apply({ agents: ['codex'], keys: ['review-report'] });
      const yaml = codex('review-report', 'agents', 'openai.yaml');
      const created = await read(yaml);
      expect(created.split('\n')[0]).toMatch(/^# baymax-skill: review-report version 1 hash /);
      expect((await filesOf('codex', '?key=review-report'))[1]).toEqual({
        key: 'review-report',
        file: 'agents/openai.yaml',
        path: yaml,
        status: 'kept',
        registryVersion: 1,
        installedVersion: 1,
      });

      // The skill gets a new name: the yaml is still kept, and the preview says it is behind.
      store.updateSkill('review-report', { name: 'Review a report' });
      expect((await filesOf('codex', '?key=review-report'))[1]).toMatchObject({
        status: 'kept',
        registryVersion: 2,
        installedVersion: 1,
      });
      const applied = await apply({ agents: ['codex'], keys: ['review-report'] });
      expect(
        (applied.body.data.files as Array<Record<string, string>>).map((file) => file.action),
      ).toEqual(['replaced', 'kept']);
      expect(await read(yaml)).toBe(created);
    });

    it('writes a skill once, and backs it up once, when it or its agent is named twice', async () => {
      const OWNERS = 'The owner wrote this by hand.\n';
      const skill = store.getSkill('review-report')!;
      const rendered = renderSkillFile(skill, 'claude');

      // The installer, given the same skill twice.
      await write(claude('review-report', 'SKILL.md'), OWNERS);
      const twice = await install([skill, skill], {
        homeDir: home,
        agents: ['claude'],
        backupRoot: backups,
      });
      expect(twice.files.map((file) => file.action)).toEqual(['replaced']);
      expect(await read(twice.files[0]!.backup!)).toBe(OWNERS);
      expect(await read(claude('review-report', 'SKILL.md'))).toBe(rendered);

      // The installer, given the same agent twice.
      await write(codex('review-report', 'SKILL.md'), OWNERS);
      const agents = await install([skill], {
        homeDir: home,
        agents: ['codex', 'codex'],
        backupRoot: backups,
      });
      expect(agents.files.map((file) => [file.file, file.action])).toEqual([
        ['SKILL.md', 'replaced'],
        ['agents/openai.yaml', 'created'],
      ]);
      expect(await read(agents.files[0]!.backup!)).toBe(OWNERS);

      // The route, given a key and an agent twice.
      await write(claude('refine-report', 'SKILL.md'), OWNERS);
      const { status, body } = await apply({
        agents: ['claude', 'claude'],
        keys: ['refine-report', 'refine-report'],
      });
      expect(status).toBe(200);
      const files = body.data.files as Array<Record<string, string>>;
      expect(files.map((file) => [file.agent, file.key, file.action])).toEqual([
        ['claude', 'refine-report', 'replaced'],
      ]);
      expect(await read(files[0]!.backup!)).toBe(OWNERS);
    });

    it('replaces a file in one step, and leaves it the permissions it had', async () => {
      const file = claude('review-report', 'SKILL.md');
      await write(file, 'By hand.\n');
      await fs.chmod(file, 0o600);
      const before = await fs.stat(file);
      expect((await apply({ agents: ['claude'], keys: ['review-report'] })).status).toBe(200);
      const after = await fs.stat(file);
      // A new file renamed over the old one, not the old one written into.
      expect(after.ino).not.toBe(before.ino);
      expect(after.mode & 0o777).toBe(0o600);
      expect(await fs.readdir(claude('review-report'))).toEqual(['SKILL.md']);
    });

    it('is not stopped by a file an apply that died left beside the target, and leaves it alone', async () => {
      const file = claude('review-report', 'SKILL.md');
      await write(file, 'By hand.\n');
      // The name an apply of this process would use if it were named by the process.
      const left = `${file}.baymax-tmp-${process.pid}`;
      await write(left, 'Half a file.\n');
      const { status, body } = await apply({ agents: ['claude'], keys: ['review-report'] });
      expect(status).toBe(200);
      expect(body.data.files[0].action).toBe('replaced');
      expect(await read(left)).toBe('Half a file.\n');
      expect((await fs.readdir(claude('review-report'))).sort()).toEqual(
        ['SKILL.md', path.basename(left)].sort(),
      );
    });

    it('carries out applies sent at the same moment one at a time: one replaces, the others find it done', async () => {
      const rendered = renderSkillFile(store.getSkill('review-report')!, 'claude');
      const backupFolders = () => fs.readdir(backups).catch(() => [] as string[]);
      type Done = { path: string; action: string; backup?: string };
      /** Three applies started together, by `start`; what each answered for the one file. */
      const round = async (owners: string, start: () => Promise<Done[]>) => {
        await write(claude('review-report', 'SKILL.md'), owners);
        const foldersBefore = await backupFolders();
        const before = await snapshot();
        const answers = await Promise.all([start(), start(), start()]);
        const done = answers.map((files) => files[0]!);
        // Whatever the timing: the first to have its turn replaces, and the others find it done.
        expect(done.map((file) => file.action).sort()).toEqual([
          'replaced',
          'unchanged',
          'unchanged',
        ]);
        const replaced = done.find((file) => file.action === 'replaced')!;
        expect(await read(replaced.backup!)).toBe(owners);
        // One backup folder for the three, and in it the owner's text and nothing else.
        const made = (await backupFolders()).filter((name) => !foldersBefore.includes(name));
        expect(made).toHaveLength(1);
        expect(replaced.backup).toBe(
          path.join(backups, made[0]!, 'claude', 'review-report', 'SKILL.md'),
        );
        expect(await read(claude('review-report', 'SKILL.md'))).toBe(rendered);
        expect(await fs.readdir(claude('review-report'))).toEqual(['SKILL.md']);
        await expectOnlyNamedPathsChanged(before, done);
      };

      for (let turn = 0; turn < 5; turn += 1) {
        // Through the route.
        await round(`By hand, round ${turn}.\n`, async () => {
          const answer = await app.inject({
            method: 'POST',
            url: '/api/skill-alignment/apply',
            payload: { agents: ['claude'], keys: ['review-report'] },
          });
          expect(answer.statusCode).toBe(200);
          return answer.json().data.files as Done[];
        });
        // And the installer itself, as M8.6·2 will call it.
        await round(`By hand again, round ${turn}.\n`, async () => {
          const result = await applyAlignment([store.getSkill('review-report')!], {
            homeDir: home,
            agents: ['claude'],
            backupRoot: backups,
          });
          return result.files;
        });
      }
    });

    it('lets the next apply through when the one before it was refused', async () => {
      const skill = store.getSkill('review-report')!;
      await write(claude('review-report', 'SKILL.md'), 'By hand.\n');
      const before = await snapshot();
      const options = { homeDir: home, agents: ['claude' as const], backupRoot: backups };
      const [refused, carriedOut, refusedAgain] = await Promise.allSettled([
        applyAlignment([{ ...skill, key: '../outside' }], options),
        applyAlignment([skill], options),
        applyAlignment([skill], { ...options, agents: ['opencode' as never] }),
      ]);
      expect(refused).toMatchObject({
        status: 'rejected',
        reason: { message: '"../outside" is not a skill key: it must be kebab-case' },
      });
      expect(refusedAgain).toMatchObject({
        status: 'rejected',
        reason: { message: 'Skills cannot be written for "opencode"' },
      });
      expect(carriedOut.status).toBe('fulfilled');
      const { files } = (carriedOut as PromiseFulfilledResult<{ files: AppliedFile[] }>).value;
      expect(files.map((file) => file.action)).toEqual(['replaced']);
      expect(await read(files[0]!.backup!)).toBe('By hand.\n');
      await expectOnlyNamedPathsChanged(before, files);
      // And one after the refused ones is carried out too.
      const after = await install([skill], options);
      expect(after.files.map((file) => file.action)).toEqual(['unchanged']);
    });

    it('says what the difference is when it is only the line break at the end', async () => {
      const rendered = renderSkillFile(store.getSkill('review-report')!, 'claude');
      await write(claude('review-report', 'SKILL.md'), rendered.slice(0, -1));
      const [file] = await filesOf('claude', '?key=review-report');
      expect(file!.status).toBe('differs');
      expect(file!.diff!.every((line) => line.kind === 'same')).toBe(true);
      expect(file!.note).toBe('The two differ only in the line break at the end of the file');
      // A difference the diff does show has no such note.
      await write(claude('review-report', 'SKILL.md'), `${rendered}One more line.\n`);
      expect((await filesOf('claude', '?key=review-report'))[0]!.note).toBeUndefined();
    });

    it('keeps the backups of two applies apart, also within one second', async () => {
      const skills = [store.getSkill('review-report')!];
      const now = new Date('2026-10-08T18:52:26.431Z');
      const options = { homeDir: home, agents: ['claude' as const], backupRoot: backups, now };
      await write(claude('review-report', 'SKILL.md'), 'first\n');
      const first = await install(skills, options);
      await write(claude('review-report', 'SKILL.md'), 'second\n');
      const second = await install(skills, options);
      expect(first.backupDir).toBe(path.join(backups, '20261008T185226Z'));
      expect(second.backupDir).toBe(path.join(backups, '20261008T185226Z-2'));
      expect(await read(path.join(first.backupDir!, 'claude', 'review-report', 'SKILL.md'))).toBe(
        'first\n',
      );
      expect(await read(path.join(second.backupDir!, 'claude', 'review-report', 'SKILL.md'))).toBe(
        'second\n',
      );
    });
  });

  describe('what apply refuses, with nothing written anywhere', () => {
    const unchanged = async (payload: unknown, status: number, message: string) => {
      await installedByHand();
      await write(path.join(outside, 'SKILL.md'), 'Outside.\n');
      const before = await snapshot();
      const response = await apply(payload);
      expect(response.status).toBe(status);
      expect(response.body.error.message).toBe(message);
      expect(await changedSince(before)).toEqual([]);
    };

    it.each(['../outside', 'a/b', 'review-report/..', '..', 'Review-Report', 'a\\b', '/abs'])(
      'refuses the key %j: it is not a skill key',
      async (key) => {
        await unchanged(
          { agents: ['claude'], keys: [key] },
          400,
          `"${key}" is not a skill key: it must be kebab-case`,
        );
      },
    );

    it('refuses a key the registry does not hold', async () => {
      await unchanged({ agents: ['claude'], keys: ['vision'] }, 404, 'No skill with key "vision"');
    });

    it('refuses an agent it does not know, and one it writes nothing for', async () => {
      await unchanged(
        { agents: ['gemini'], keys: ['review-report'] },
        400,
        'Unknown agent "gemini"',
      );
      await unchanged(
        { agents: ['opencode'], keys: ['review-report'] },
        400,
        'OpenCode has no verified skill folder: nothing is written for it',
      );
    });

    it('writes nothing for the valid names of a request that also has an invalid one', async () => {
      await unchanged(
        { agents: ['claude', 'codex'], keys: ['review-report', 'no-such-skill'] },
        404,
        'No skill with key "no-such-skill"',
      );
      await unchanged(
        { agents: ['claude', 'homelab'], keys: ['review-report'] },
        400,
        'A home-lab model has no skill folder: nothing is written for it',
      );
    });

    it.each([
      [{}, 'agents: Required; keys: Required'],
      [{ agents: [], keys: ['review-report'] }, 'agents: Name at least one agent'],
      [{ agents: ['claude'], keys: [] }, 'keys: Name at least one skill key'],
      [
        { agents: ['claude'], keys: ['review-report'], all: true },
        "body: Unrecognized key(s) in object: 'all'",
      ],
    ])('refuses the request %j', async (payload, message) => {
      await unchanged(payload, 400, message);
    });

    it('refuses a skill folder that is a link to a place outside, and writes nothing through it', async () => {
      await installedByHand();
      await fs.rm(claude('review-report'), { recursive: true });
      await write(path.join(outside, 'SKILL.md'), 'Outside.\n');
      await fs.symlink(outside, claude('review-report'));
      const before = await snapshot();

      // The valid skill named with it is not written either.
      const response = await apply({
        agents: ['claude'],
        keys: ['refine-report', 'review-report'],
      });
      expect(response.status).toBe(409);
      expect(response.body.error.message).toBe(
        `Nothing was written: ${claude('review-report')} is a symbolic link`,
      );
      expect(await changedSince(before)).toEqual([]);
      expect(await read(path.join(outside, 'SKILL.md'))).toBe('Outside.\n');

      // The preview says so for that skill, without reading through the link, and answers the rest.
      const files = await filesOf('claude');
      expect(files.find((file) => file.key === 'review-report')).toEqual({
        key: 'review-report',
        file: 'SKILL.md',
        path: claude('review-report', 'SKILL.md'),
        status: 'refused',
        registryVersion: 1,
        installedVersion: null,
        reason: `${claude('review-report')} is a symbolic link`,
      });
      expect(files.filter((file) => file.status === 'differs')).toHaveLength(3);
    });

    it('refuses a SKILL.md that is a link', async () => {
      await installedByHand();
      await write(path.join(outside, 'elsewhere.md'), 'Outside.\n');
      await fs.rm(codex('review-report', 'SKILL.md'));
      await fs.symlink(path.join(outside, 'elsewhere.md'), codex('review-report', 'SKILL.md'));
      const before = await snapshot();
      const response = await apply({ agents: ['codex'], keys: ['review-report'] });
      expect(response.status).toBe(409);
      expect(response.body.error.message).toBe(
        `Nothing was written: ${codex('review-report', 'SKILL.md')} is a symbolic link`,
      );
      expect(await changedSince(before)).toEqual([]);
      expect(await read(path.join(outside, 'elsewhere.md'))).toBe('Outside.\n');
    });

    it('refuses an agents folder that is a link, or a file where a folder is expected', async () => {
      await fs.mkdir(codex('review-report'), { recursive: true });
      await fs.symlink(outside, codex('review-report', 'agents'));
      await write(claude('refine-report'), 'A file where the folder of a skill should be.\n');
      const before = await snapshot();

      const linked = await apply({ agents: ['codex'], keys: ['review-report'] });
      expect(linked.status).toBe(409);
      expect(linked.body.error.message).toBe(
        `Nothing was written: ${codex('review-report', 'agents')} is a symbolic link`,
      );
      const file = await apply({ agents: ['claude'], keys: ['refine-report'] });
      expect(file.status).toBe(409);
      expect(file.body.error.message).toBe(
        `Nothing was written: ${claude('refine-report')} is not a folder`,
      );
      expect(await changedSince(before)).toEqual([]);
      expect(await fs.readdir(outside)).toEqual([]);
    });

    it('refuses a file it cannot read, for that file alone, and answers the rest', async () => {
      await installedByHand();
      await fs.chmod(claude('review-report', 'SKILL.md'), 0o000);
      try {
        const files = await filesOf('claude');
        expect(files.find((file) => file.key === 'review-report')).toMatchObject({
          status: 'refused',
          reason: `${claude('review-report', 'SKILL.md')} cannot be read (EACCES)`,
        });
        expect(files.filter((file) => file.status === 'differs')).toHaveLength(3);
        const response = await apply({
          agents: ['claude'],
          keys: ['refine-report', 'review-report'],
        });
        expect(response.status).toBe(409);
        expect(response.body.error.message).toBe(
          `Nothing was written: ${claude('review-report', 'SKILL.md')} cannot be read (EACCES)`,
        );
      } finally {
        await fs.chmod(claude('review-report', 'SKILL.md'), 0o644);
      }
    });

    it('refuses a skills folder that is a file, or a link that leads nowhere', async () => {
      await write(
        path.join(home, '.claude', 'skills'),
        'A file where the skills folder should be.\n',
      );
      await fs.mkdir(path.join(home, '.codex'));
      await fs.symlink(path.join(root, 'nowhere'), codex());

      const agents = await agentsOf('?key=review-report');
      expect(agents[0]!.files.map((file) => [file.status, file.reason])).toEqual([
        ['refused', `${claude()} is not a folder`],
      ]);
      expect(agents[1]!.files.map((file) => [file.status, file.reason])).toEqual([
        ['refused', `${codex()} is a link that leads nowhere`],
        ['refused', `${codex()} is a link that leads nowhere`],
      ]);
      // An apply for both agents writes for neither: the second is not found out half-way.
      const response = await apply({ agents: ['claude', 'codex'], keys: ['review-report'] });
      expect(response.status).toBe(409);
      expect(response.body.error.message).toBe(`Nothing was written: ${claude()} is not a folder`);
      expect(await exists(path.join(root, 'nowhere'))).toBe(false);
    });

    it('refuses an agent’s own folder that is a file, or a link that leads nowhere, before anything is written', async () => {
      // Claude's file differs and could be written; Codex's own folder leads nowhere.
      await write(claude('review-report', 'SKILL.md'), 'By hand.\n');
      await fs.symlink(path.join(root, 'nowhere'), path.join(home, '.codex'));
      const reason = `${path.join(home, '.codex')} is a link that leads nowhere`;
      const agents = await agentsOf('?key=review-report');
      expect(agents[0]!.files.map((file) => file.status)).toEqual(['differs']);
      expect(agents[1]!.files.map((file) => [file.status, file.reason])).toEqual([
        ['refused', reason],
        ['refused', reason],
      ]);
      // An apply for both writes for neither: Claude's file is not replaced before Codex fails.
      const response = await apply({ agents: ['claude', 'codex'], keys: ['review-report'] });
      expect(response.status).toBe(409);
      expect(response.body.error.message).toBe(`Nothing was written: ${reason}`);
      expect(await read(claude('review-report', 'SKILL.md'))).toBe('By hand.\n');
      expect(await exists(path.join(root, 'nowhere'))).toBe(false);

      // A file where the agent's folder should be.
      await fs.rm(path.join(home, '.codex'));
      await write(path.join(home, '.codex'), 'A file where the folder of an agent should be.\n');
      const file = await apply({ agents: ['claude', 'codex'], keys: ['review-report'] });
      expect(file.status).toBe(409);
      expect(file.body.error.message).toBe(
        `Nothing was written: ${path.join(home, '.codex')} is not a folder`,
      );

      // An agent's folder that is a link to a folder is the owner's folder, and is used.
      await fs.rm(path.join(home, '.codex'));
      await fs.mkdir(path.join(root, 'dotfiles', 'codex'), { recursive: true });
      await fs.symlink(path.join(root, 'dotfiles', 'codex'), path.join(home, '.codex'));
      const linked = await apply({ agents: ['claude', 'codex'], keys: ['review-report'] });
      expect(linked.status).toBe(200);
      expect(
        (linked.body.data.files as Array<Record<string, string>>).map((done) => done.action),
      ).toEqual(['replaced', 'created', 'created']);
      expect(
        await exists(path.join(root, 'dotfiles', 'codex', 'skills', 'review-report', 'SKILL.md')),
      ).toBe(true);
    });

    it('takes a name every object has for an unknown agent', async () => {
      for (const agent of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        const response = await apply({ agents: [agent], keys: ['review-report'] });
        expect(response.status).toBe(400);
        expect(response.body.error.message).toBe(`Unknown agent "${agent}"`);
        await expect(
          previewAlignment([store.getSkill('review-report')!], { homeDir: home, agents: [agent] }),
        ).rejects.toThrow(`Unknown agent "${agent}"`);
      }
    });

    it('follows a skills folder that is itself a link, and still refuses a skill folder that leaves it', async () => {
      // The owner keeps the whole skills folder elsewhere: that is the folder, wherever it is.
      const kept = path.join(root, 'dotfiles', 'claude-skills');
      await fs.mkdir(kept, { recursive: true });
      await fs.mkdir(path.join(home, '.claude'));
      await fs.symlink(kept, claude());
      expect((await apply({ agents: ['claude'], keys: ['review-report'] })).status).toBe(200);
      expect(await read(path.join(kept, 'review-report', 'SKILL.md'))).toBe(
        renderSkillFile(store.getSkill('review-report')!, 'claude'),
      );
      expect(await statuses('claude', '?key=review-report')).toEqual({
        'review-report/SKILL.md': 'same',
      });
    });
  });

  describe('where align looks when it is told nothing', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('takes the home of the agents from BAYMAX_AGENTS_HOME, and the user’s home without it', () => {
      // The suite sets it (vitest.config.ts), so no test reaches the real folders by default.
      expect(getAgentsHomeDir()).toBe(path.join(os.tmpdir(), 'baymax-test-agents-home'));
      vi.stubEnv('BAYMAX_AGENTS_HOME', '  ');
      expect(getAgentsHomeDir()).toBe(os.homedir());
      vi.stubEnv('BAYMAX_AGENTS_HOME', path.join(root, 'elsewhere'));
      expect(getAgentsHomeDir()).toBe(path.join(root, 'elsewhere'));
    });

    it('previews under that home when the app is given no place of its own', async () => {
      vi.stubEnv('BAYMAX_AGENTS_HOME', path.join(root, 'agents-home'));
      const plain = buildApp({ db: dbManager, logger: false });
      await plain.ready();
      try {
        const response = await plain.inject({
          method: 'GET',
          url: '/api/skill-alignment?agent=claude&key=review-report',
        });
        expect(response.json().data.agents[0].skillsDir).toBe(
          path.join(root, 'agents-home', '.claude', 'skills'),
        );
      } finally {
        await plain.close();
      }
    });
  });

  describe('the installer itself', () => {
    it('refuses a key that is none before it builds a path, whoever calls it', async () => {
      const skill = { ...store.getSkill('review-report')!, key: '../outside' };
      const before = await snapshot();
      await expect(previewAlignment([skill], { homeDir: home })).rejects.toThrow(SkillAlignError);
      await expect(
        applyAlignment([skill], { homeDir: home, agents: ['claude'], backupRoot: backups }),
      ).rejects.toThrow('"../outside" is not a skill key: it must be kebab-case');
      expect(await changedSince(before)).toEqual([]);
    });

    it('refuses an agent it writes nothing for', async () => {
      const skill = store.getSkill('review-report')!;
      const before = await snapshot();
      await expect(
        applyAlignment([skill], {
          homeDir: home,
          agents: ['opencode' as never],
          backupRoot: backups,
        }),
      ).rejects.toThrow('Skills cannot be written for "opencode"');
      expect(await changedSince(before)).toEqual([]);
      await expect(
        previewAlignment([skill], { homeDir: home, agents: ['gemini'] }),
      ).rejects.toThrow('Unknown agent "gemini"');
    });
  });
});
