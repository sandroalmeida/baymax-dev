import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseManager } from '../src/db/connection.js';
import { MigrationRunner } from '../src/db/migrator.js';
import { getDefaultDbPath } from '../src/db/paths.js';
import { seedDefaultSkills } from '../src/db/seeds/skills.js';
import { SkillStore } from '../src/db/skills.js';
import { applyAlignment } from '../src/skills/install.js';
import { HarnessCompatibilityChecker, type HelpRunner } from '../src/supervisor/compatibility.js';
import {
  PHASE_SKILLS,
  PROBE_TOKEN,
  SMOKE_TOKEN,
  SmokeRefusedError,
  daemonDbPath,
  renderMatrixHtml,
  runHarnessSmoke,
  seededPhaseSkills,
  storedPhaseSkills,
  writeMatrix,
  type SmokeMatrix,
  type StageExecutor,
} from '../src/supervisor/smoke.js';

const HELP =
  '  -m, --model <MODEL>\n  -c, --config <key=value>\n  --effort <level>\n  -p, --print\n  --json-schema <schema>\n  --output-format <format>\n  --verbose\n  --output-schema <FILE>\n  --json';

/** claude and codex are installed, opencode is not. */
const fakeCli: HelpRunner = async (binary, args) => {
  if (binary === 'opencode') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return args.includes('--version') ? `${binary} 1.2.3\n` : HELP;
};

/** What PATH resolves: every CLI but opencode. */
const fakePath = async (binary: string) => (binary === 'opencode' ? null : `/fake/${binary}`);

async function listTree(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { recursive: true });
  return entries.map(String).sort();
}

describe('harness smoke run', () => {
  let sandbox: string;
  let project: string;
  let tmpRoot: string;
  let home: string;

  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'baymax-smoke-test-')));
    project = path.join(sandbox, 'project');
    tmpRoot = path.join(sandbox, 'tmp');
    home = path.join(sandbox, 'home');
    await fs.mkdir(path.join(project, 'docs'), { recursive: true });
    await fs.writeFile(path.join(project, 'docs', 'keep.html'), 'untouched');
    await fs.mkdir(tmpRoot);
    await fs.mkdir(path.join(home, '.claude', 'skills', 'refine-report'), { recursive: true });
    await fs.writeFile(path.join(home, '.claude', 'skills', 'refine-report', 'SKILL.md'), 'x');
  });

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  it('refuses to run without the opt-in flag, before creating anything', async () => {
    const execute = vi.fn<StageExecutor>();
    await expect(
      runHarnessSmoke({ env: {}, cwd: project, tmpRoot, execute, homeDir: home }),
    ).rejects.toThrow(/BAYMAX_HARNESS_SMOKE=1/);
    await expect(
      runHarnessSmoke({ env: { BAYMAX_HARNESS_SMOKE: 'true' }, cwd: project, tmpRoot, execute }),
    ).rejects.toBeInstanceOf(SmokeRefusedError);
    expect(execute).not.toHaveBeenCalled();
    expect(await fs.readdir(tmpRoot)).toEqual([]);
  });

  it('refuses a temp directory inside the working tree', async () => {
    const execute = vi.fn<StageExecutor>();
    const inside = path.join(project, 'tmp');
    await fs.mkdir(inside);
    await expect(
      runHarnessSmoke({
        env: { BAYMAX_HARNESS_SMOKE: '1' },
        cwd: project,
        tmpRoot: inside,
        execute,
        checker: new HarnessCompatibilityChecker(fakeCli, fakePath),
      }),
    ).rejects.toThrow(/Refusing to run the smoke inside/);
    expect(execute).not.toHaveBeenCalled();
    expect(await fs.readdir(inside)).toEqual([]);
  });

  it('runs each stage command once in a temp repository it deletes, never in the working tree', async () => {
    const before = await listTree(project);
    const cwds = new Set<string>();
    let skill: string | undefined;
    const execute = vi.fn<StageExecutor>(async (stage, prompt, cwd) => {
      cwds.add(cwd);
      skill ??= readFileSync(
        path.join(cwd, '.codex', 'skills', 'baymax-probe', 'SKILL.md'),
        'utf8',
      );
      expect(existsSync(path.join(cwd, '.git'))).toBe(true);
      const probe = prompt === '/baymax-probe';
      const loaded = existsSync(path.join(cwd, '.claude', 'skills', 'baymax-probe', 'SKILL.md'));
      if (stage.harness === 'claude') {
        return {
          exitCode: 0,
          stdout: probe && loaded ? PROBE_TOKEN : SMOKE_TOKEN,
          stderr: '',
          durationMs: 5,
        };
      }
      // The error a CLI prints last must survive the evidence excerpt.
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${'banner '.repeat(100)}\nerror: unknown model <x>`,
        durationMs: 5,
      };
    });

    const matrix = await runHarnessSmoke({
      env: { BAYMAX_HARNESS_SMOKE: '1' },
      cwd: project,
      tmpRoot,
      homeDir: home,
      execute,
      checker: new HarnessCompatibilityChecker(fakeCli, fakePath),
      now: () => new Date('2026-09-28T12:00:00Z'),
    });

    // Like the real phase skills, the probe is found by its name, not a description naming /it.
    expect(skill).toMatch(/^name: baymax-probe$/m);
    expect(skill!.match(/^description: (.*)$/m)![1]).not.toContain('/');
    expect(cwds.size).toBe(1);
    const [repo] = [...cwds];
    expect(path.dirname(repo)).toBe(await fs.realpath(tmpRoot));
    expect(existsSync(repo)).toBe(false);
    expect(await listTree(project)).toEqual(before);
    expect(await fs.readFile(path.join(project, 'docs', 'keep.html'), 'utf8')).toBe('untouched');

    // Identical command lines run once: 2 claude (model, effort) pairs, 2 codex efforts, 2 probes.
    expect(execute).toHaveBeenCalledTimes(6);
    expect(matrix.versions).toEqual({ claude: 'claude 1.2.3', codex: 'codex 1.2.3' });
    const outcome = (phase: string, harness: string) =>
      matrix.cells.filter((cell) => cell.phase === phase && cell.harness === harness);
    expect(outcome('refine', 'claude').map((cell) => cell.outcome)).toEqual(['working', 'working']);
    expect(outcome('implement', 'codex')[0]).toMatchObject({
      outcome: 'failing',
      exitCode: 1,
      evidence: expect.stringMatching(/^….*banner error: unknown model <x>$/),
      command: 'codex exec --model gpt-6.1-sol -c model_reasoning_effort="high" --json <prompt>',
      pipelines: ['Triple-Check'],
    });
    expect(outcome('review', 'opencode')[0]).toMatchObject({ outcome: 'not-installed' });
    expect(outcome('refine', 'claude').map((cell) => [cell.model, cell.effort])).toEqual([
      ['claude-opus-5-5', 'high'],
      ['claude-sonnet-5-5', 'medium'],
    ]);
    // OpenCode drops effort, so these two stages share one result but keep their own effort.
    expect([outcome('implement', 'opencode')[0], outcome('review', 'opencode')[0]]).toEqual([
      expect.objectContaining({ model: 'qwen-3.8-27b', effort: 'medium' }),
      expect.objectContaining({ model: 'qwen-3.8-27b', effort: 'high' }),
    ]);
    expect(matrix.cells).toHaveLength(12);

    expect(matrix.probes.map((probe) => [probe.harness, probe.outcome])).toEqual([
      ['claude', 'confirmed'],
      ['codex', 'inconclusive'],
      ['opencode', 'not-installed'],
      ['agy', 'no-adapter'],
    ]);
    // Nothing runs for a harness without an adapter; the matrix says whether it is installed.
    expect(matrix.probes[3].evidence).toBe(
      'agy is installed; Baymax has no adapter for it, so no pipeline stage can use it',
    );
    expect(execute.mock.calls.some(([stage]) => stage.harness === 'agy')).toBe(false);
    expect(matrix.probes[0].command).toBe(
      'claude --effort low --output-format stream-json --verbose -p /baymax-probe',
    );
    // The one copy in the stand-in home is a file written by hand; nothing else is installed.
    expect(matrix.probes[0].skills).toEqual([
      { name: 'refine-report', path: '~/.claude/skills/refine-report/SKILL.md', status: 'differs' },
      {
        name: 'implement-report',
        path: '~/.claude/skills/implement-report/SKILL.md',
        status: 'missing',
      },
      { name: 'review-report', path: '~/.claude/skills/review-report/SKILL.md', status: 'missing' },
      {
        name: 'address-report-review',
        path: '~/.claude/skills/address-report-review/SKILL.md',
        status: 'missing',
      },
    ]);
    expect(matrix.probes[1].skills.map((skill) => [skill.path, skill.status])).toEqual(
      PHASE_SKILLS.map((name) => [`~/.codex/skills/${name}/SKILL.md`, 'missing']),
    );
    // Baymax writes no skill for OpenCode or for a CLI it has no adapter for: nothing is compared.
    expect(matrix.probes[2].skills).toEqual([]);
    expect(matrix.probes[3].skills).toEqual([]);
    expect(matrix.skillSource).toBe('seeds');
    expect(matrix.ranAt).toBe('2026-09-28T12:00:00.000Z');
  });

  describe('the phase skills column', () => {
    const smoke = (skills?: ReturnType<typeof seededPhaseSkills>) =>
      runHarnessSmoke({
        env: { BAYMAX_HARNESS_SMOKE: '1' },
        cwd: project,
        tmpRoot,
        homeDir: home,
        execute: async () => ({ exitCode: 0, stdout: SMOKE_TOKEN, stderr: '', durationMs: 1 }),
        checker: new HarnessCompatibilityChecker(fakeCli, fakePath),
        ...(skills ? { skills } : {}),
      });
    const statuses = (matrix: SmokeMatrix, harness: string) =>
      matrix.probes.find((probe) => probe.harness === harness)!.skills.map((skill) => skill.status);
    const install = (skills: ReturnType<typeof seededPhaseSkills>['skills']) =>
      applyAlignment(skills, {
        homeDir: home,
        agents: ['claude', 'codex'],
        backupRoot: path.join(sandbox, 'backups'),
      });

    it('says aligned for a copy that is the one Baymax would write, and refused for a link', async () => {
      await install(seededPhaseSkills().skills);
      expect(statuses(await smoke(), 'claude')).toEqual([
        'aligned',
        'aligned',
        'aligned',
        'aligned',
      ]);
      expect(statuses(await smoke(), 'codex')).toEqual([
        'aligned',
        'aligned',
        'aligned',
        'aligned',
      ]);

      const folder = path.join(home, '.codex', 'skills', 'review-report');
      await fs.rename(folder, `${folder}-elsewhere`);
      await fs.symlink(`${folder}-elsewhere`, folder);
      await fs.appendFile(
        path.join(home, '.codex', 'skills', 'refine-report', 'SKILL.md'),
        'mine\n',
      );
      const before = await listTree(home);
      const matrix = await smoke();
      expect(statuses(matrix, 'codex')).toEqual(['differs', 'aligned', 'refused', 'aligned']);
      expect(statuses(matrix, 'claude')).toEqual(['aligned', 'aligned', 'aligned', 'aligned']);
      // The comparison reads only.
      expect(await listTree(home)).toEqual(before);
    });

    it('compares with what the database stores, and with the seeds when there is no database', async () => {
      const dbPath = path.join(sandbox, 'data', 'baymax.db');
      // No database: the seeded text, and none is created by asking.
      expect(storedPhaseSkills(dbPath)).toEqual(seededPhaseSkills());
      expect(existsSync(path.dirname(dbPath))).toBe(false);

      await fs.mkdir(path.dirname(dbPath));
      const db = createDatabaseManager({ dbPath });
      new MigrationRunner(db.initialize()).runPendingMigrations();
      const store = new SkillStore(db.getDatabase());
      seedDefaultSkills(store);
      // What a first start stores is the seeded text: the two sources agree until a skill is saved.
      const strip = (skills: ReturnType<typeof seededPhaseSkills>['skills']) =>
        skills.map(({ key, name, description, body, version, contentHash }) => ({
          key,
          name,
          description,
          body,
          version,
          contentHash,
        }));
      expect(storedPhaseSkills(dbPath).source).toBe('database');
      expect(strip(storedPhaseSkills(dbPath).skills)).toEqual(strip(seededPhaseSkills().skills));

      store.updateSkill('review-report', { description: 'Reviews a report, as the owner has it.' });
      db.close();
      const stored = storedPhaseSkills(dbPath);
      expect(stored.source).toBe('database');
      expect(stored.skills.map((skill) => [skill.key, skill.version])).toEqual([
        ['refine-report', 1],
        ['implement-report', 1],
        ['review-report', 2],
        ['address-report-review', 1],
      ]);

      // Installed from the seeds, the copy of the saved skill is behind what the database stores.
      await install(seededPhaseSkills().skills);
      expect(statuses(await smoke(stored), 'claude')).toEqual([
        'aligned',
        'aligned',
        'differs',
        'aligned',
      ]);
      expect((await smoke(stored)).skillSource).toBe('database');
      expect(statuses(await smoke(), 'claude')).toEqual([
        'aligned',
        'aligned',
        'aligned',
        'aligned',
      ]);
    });

    it('looks for the database where the daemon does: BAYMAX_DB_PATH, or the default', () => {
      expect(daemonDbPath({ BAYMAX_DB_PATH: '/data/mine.db' })).toBe('/data/mine.db');
      expect(daemonDbPath({ BAYMAX_DB_PATH: '~/mine.db' })).toBe(
        path.join(os.homedir(), 'mine.db'),
      );
      for (const unset of [{}, { BAYMAX_DB_PATH: '' }]) {
        expect(daemonDbPath(unset)).toBe(getDefaultDbPath());
      }
    });

    it('takes the seeds for a database that stores no skills, and leaves the file as it is', async () => {
      const dbPath = path.join(sandbox, 'old.db');
      await fs.writeFile(dbPath, '');
      expect(storedPhaseSkills(dbPath).source).toBe('seeds');
      expect(await fs.readFile(dbPath, 'utf8')).toBe('');
      await fs.writeFile(dbPath, 'not a database');
      expect(storedPhaseSkills(dbPath).source).toBe('seeds');
      expect(await fs.readFile(dbPath, 'utf8')).toBe('not a database');
    });

    it('writes each status, the source and “not supported” into the page', async () => {
      await install(seededPhaseSkills().skills);
      await fs.rm(path.join(home, '.claude', 'skills', 'review-report'), { recursive: true });
      const matrix = await smoke();
      const page = renderMatrixHtml(matrix);
      expect(page).toContain('aligned — <code>~/.claude/skills/refine-report/SKILL.md</code>');
      expect(page).toContain('missing — <code>~/.claude/skills/review-report/SKILL.md</code>');
      expect(page).toContain('<td>not supported</td>');
      expect(page).toContain('the seeded text at version 1, since no database');
      expect(renderMatrixHtml({ ...matrix, skillSource: 'database' })).toContain(
        'the skill the daemon’s database stores',
      );
    });
  });

  it('rules out slash prompts only when the CLI answered without the probe token', async () => {
    const execute = vi.fn<StageExecutor>(async (_stage, prompt) => ({
      exitCode: 0,
      stdout: prompt === '/baymax-probe' ? 'Unknown command /baymax-probe' : SMOKE_TOKEN,
      stderr: '',
      durationMs: 1,
    }));
    const matrix = await runHarnessSmoke({
      env: { BAYMAX_HARNESS_SMOKE: '1' },
      cwd: project,
      tmpRoot,
      homeDir: home,
      execute,
      checker: new HarnessCompatibilityChecker(fakeCli, fakePath),
      probeModels: { codex: 'gpt-5.5' },
    });
    const codex = matrix.probes.find((probe) => probe.harness === 'codex')!;
    expect(codex).toMatchObject({
      outcome: 'ruled-out',
      command: 'codex exec --model gpt-5.5 -c model_reasoning_effort="low" --json /baymax-probe',
      evidence: 'Unknown command /baymax-probe',
    });
    expect(matrix.cells.find((cell) => cell.harness === 'codex')!.outcome).toBe('working');
  });

  it('writes the matrix as an escaped HTML page and JSON', async () => {
    const matrix = {
      ranAt: '2026-09-28T12:00:00.000Z',
      platform: 'darwin',
      versions: { codex: 'codex-cli 0.144.1' },
      cells: [
        {
          phase: 'implement',
          pipelines: ['Triple-Check'],
          harness: 'codex',
          model: 'gpt-5-codex',
          effort: 'high',
          outcome: 'failing' as const,
          evidence: 'error: <script>',
        },
      ],
      probes: [],
      skillSource: 'seeds' as const,
    };
    const [html, json] = await writeMatrix(matrix, project);
    expect(html).toBe(path.join(project, 'harness-compatibility.html'));
    const page = await fs.readFile(html, 'utf8');
    expect(page).toContain('codex-cli 0.144.1');
    expect(page).toContain('error: &lt;script&gt;');
    expect(page).not.toContain('<script>');
    expect(JSON.parse(await fs.readFile(json, 'utf8'))).toEqual(matrix);
    expect(renderMatrixHtml(matrix)).toContain('badge--bad');
  });
});
