import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessCompatibilityChecker, type HelpRunner } from '../src/supervisor/compatibility.js';
import {
  PROBE_TOKEN,
  SMOKE_TOKEN,
  SmokeRefusedError,
  renderMatrixHtml,
  runHarnessSmoke,
  writeMatrix,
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
    expect(matrix.probes[0].skills.map((skill) => skill.present)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(matrix.ranAt).toBe('2026-09-28T12:00:00.000Z');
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
