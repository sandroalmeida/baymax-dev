import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { resolveDbPath } from '../db/paths.js';
import { DEFAULT_PIPELINE_SEEDS } from '../db/seeds/pipelines.js';
import { DEFAULT_SKILL_SEEDS } from '../db/seeds/skills.js';
import { SkillStore, skillContentHash } from '../db/skills.js';
import type { PipelineStageConfig, SkillRecord } from '../db/types.js';
import { resolveHarnessAdapter } from '../orchestrator/phases/refine.js';
import { alignAgentOfHarness, previewAlignment, type SkillStanding } from '../skills/install.js';
import { AGENT_SKILLS_DIR, SKILL_FILE } from '../skills/render.js';
import { HarnessCompatibilityChecker, stageCommand } from './compatibility.js';
import { SUPPORTED_HARNESS_KINDS } from './detector.js';
import type { HarnessExecutionResult } from './types.js';

export const SMOKE_ENV_FLAG = 'BAYMAX_HARNESS_SMOKE';
export const SMOKE_TOKEN = 'BAYMAX_SMOKE_OK';
export const PROBE_TOKEN = 'BAYMAX_PROBE_OK';
export const PROBE_COMMAND = 'baymax-probe';
export const PHASE_SKILLS = [
  'refine-report',
  'implement-report',
  'review-report',
  'address-report-review',
];

const PHASES = ['refine', 'implement', 'review', 'rework'] as const;
const SMOKE_PROMPT = `Reply with exactly the word ${SMOKE_TOKEN} and nothing else. Do not use any tools.`;
const PROBE_SKILL = `---
name: ${PROBE_COMMAND}
description: Replies with the Baymax harness smoke token.
---

Reply with exactly the word ${PROBE_TOKEN} and nothing else. Do not use any tools.
`;

/** Refused before any CLI runs: the opt-in flag is missing or the directory is not the smoke repo. */
export class SmokeRefusedError extends Error {}

export type SmokeOutcome = 'working' | 'failing' | 'not-installed' | 'no-adapter';

export interface SmokeCell {
  phase: string;
  pipelines: string[];
  harness: string;
  model: string;
  effort?: string;
  outcome: SmokeOutcome;
  command?: string;
  exitCode?: number | null;
  durationMs?: number;
  evidence: string;
}

export interface SlashProbe {
  harness: string;
  binary: string;
  outcome: 'confirmed' | 'ruled-out' | 'inconclusive' | 'not-installed' | 'no-adapter';
  command?: string;
  evidence: string;
  /**
   * How the installed copy of each phase skill stands against what Baymax would write. Empty
   * for a CLI Baymax writes no skill for: nothing is compared.
   */
  skills: Array<{ name: string; path: string; status: SkillStanding }>;
}

/** The phase skills the installed copies are compared with, and where they were read from. */
export interface SmokeSkills {
  /** `database`: what the daemon stores. `seeds`: the seeded text, when there is no database. */
  source: 'database' | 'seeds';
  skills: SkillRecord[];
}

export interface SmokeMatrix {
  ranAt: string;
  platform: string;
  versions: Record<string, string>;
  cells: SmokeCell[];
  probes: SlashProbe[];
  /** What the phase skills were compared with. */
  skillSource: SmokeSkills['source'];
}

/** Runs one harness command; the default resolves the stage's real adapter. */
export type StageExecutor = (
  stage: PipelineStageConfig,
  prompt: string,
  cwd: string,
) => Promise<HarnessExecutionResult>;

export interface SmokeOptions {
  env?: NodeJS.ProcessEnv;
  /** The directory the operator runs from; the smoke never runs a command inside it. */
  cwd?: string;
  tmpRoot?: string;
  homeDir?: string;
  checker?: HarnessCompatibilityChecker;
  execute?: StageExecutor;
  timeoutMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
  /** Model per harness for the slash probe; unset, the CLI's own default model answers. */
  probeModels?: Record<string, string>;
  /** The phase skills to compare the installed copies with; the seeded text when left out. */
  skills?: SmokeSkills;
}

/** The phase skills as a first start stores them: the seeded text, at version 1. */
export function seededPhaseSkills(): SmokeSkills {
  return {
    source: 'seeds',
    skills: DEFAULT_SKILL_SEEDS.map((seed) => ({
      key: seed.key,
      name: seed.name,
      description: seed.description,
      body: seed.body,
      version: 1,
      contentHash: skillContentHash(seed.name, seed.description, seed.body),
      isBuiltin: true,
      createdAt: '',
      updatedAt: '',
    })),
  };
}

/** The database the daemon opens when it is told no other: `BAYMAX_DB_PATH`, or the default. */
export function daemonDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveDbPath(env.BAYMAX_DB_PATH);
}

/**
 * The phase skills at the version the daemon's database holds. The database is opened to read
 * only and is never created: without one, or with one from before skills were stored, the answer
 * is the seeded text, which is what a first start would store.
 */
export function storedPhaseSkills(dbPath: string): SmokeSkills {
  if (!existsSync(dbPath)) return seededPhaseSkills();
  let db: InstanceType<typeof Database> | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const store = new SkillStore(db);
    const skills = PHASE_SKILLS.map((key) => store.getSkill(key));
    return skills.every((skill): skill is SkillRecord => skill !== null)
      ? { source: 'database', skills }
      : seededPhaseSkills();
  } catch {
    return seededPhaseSkills();
  } finally {
    db?.close();
  }
}

const defaultExecutor =
  (timeoutMs: number): StageExecutor =>
  (stage, prompt, cwd) =>
    resolveHarnessAdapter(stage).execute(prompt, cwd, { timeoutMs });

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The end of the CLI's output, where replies and errors land, on one line. */
function excerpt(result: HarnessExecutionResult): string {
  const text = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim();
  return text.length > 400 ? `…${text.slice(-400)}` : text;
}

/** The command line the adapter emits, with the prompt elided, for the matrix. */
function commandLine(stage: PipelineStageConfig, prompt: string): string | undefined {
  const binary = stageCommand(stage)?.binary;
  if (!binary) return undefined;
  const adapter = resolveHarnessAdapter(stage) as { buildArgs?: (p: string) => string[] };
  if (!adapter.buildArgs) return undefined;
  const args = adapter.buildArgs(prompt).map((arg) => (arg === prompt ? '<prompt>' : arg));
  return [binary, ...args].join(' ');
}

/**
 * Creates the throwaway repository the smoke runs in: a fresh git repo under the system temp
 * directory with the probe skill for each CLI, refused if it would land inside `cwd`.
 */
async function createSmokeRepository(tmpRoot: string, cwd: string): Promise<string> {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(await fs.realpath(tmpRoot), 'baymax-harness-smoke-')),
  );
  if (isInside(root, await fs.realpath(cwd))) {
    await fs.rm(root, { recursive: true, force: true });
    throw new SmokeRefusedError(`Refusing to run the smoke inside ${cwd}`);
  }
  for (const dir of ['.claude/skills', '.codex/skills', '.agents/skills']) {
    await fs.mkdir(path.join(root, dir, PROBE_COMMAND), { recursive: true });
    await fs.writeFile(path.join(root, dir, PROBE_COMMAND, 'SKILL.md'), PROBE_SKILL);
  }
  await fs.writeFile(path.join(root, 'README.md'), '# Baymax harness smoke\n');
  const git = (args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Baymax Smoke',
        GIT_AUTHOR_EMAIL: 'smoke@baymax.invalid',
        GIT_COMMITTER_NAME: 'Baymax Smoke',
        GIT_COMMITTER_EMAIL: 'smoke@baymax.invalid',
      },
    });
  git(['init', '-q', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'smoke fixture']);
  return root;
}

/**
 * Runs every seeded pipeline stage's exact adapter command once, with a trivial prompt, plus one
 * slash-command probe per CLI, in a temp repository it creates and deletes. Opt-in only.
 */
export async function runHarnessSmoke(options: SmokeOptions = {}): Promise<SmokeMatrix> {
  const env = options.env ?? process.env;
  if (env[SMOKE_ENV_FLAG] !== '1') {
    throw new SmokeRefusedError(
      `The harness smoke runs installed CLIs and spends tokens; set ${SMOKE_ENV_FLAG}=1 to run it`,
    );
  }
  const log = options.log ?? (() => undefined);
  const checker = options.checker ?? new HarnessCompatibilityChecker();
  const execute = options.execute ?? defaultExecutor(options.timeoutMs ?? 180_000);
  const homeDir = options.homeDir ?? os.homedir();
  const phaseSkills = options.skills ?? seededPhaseSkills();
  const root = await createSmokeRepository(
    options.tmpRoot ?? os.tmpdir(),
    options.cwd ?? process.cwd(),
  );
  // Every command runs in the smoke repository and nowhere else.
  const run = (stage: PipelineStageConfig, prompt: string) => execute(stage, prompt, root);

  try {
    const versions: Record<string, string> = {};
    const cells: SmokeCell[] = [];
    const results = new Map<
      string,
      Omit<SmokeCell, 'phase' | 'pipelines' | 'harness' | 'model' | 'effort'>
    >();
    const rows = new Map<string, SmokeCell>();

    for (const pipeline of DEFAULT_PIPELINE_SEEDS) {
      for (const phase of PHASES) {
        const stage = pipeline[phase];
        const key = `${phase}\0${stage.harness}\0${stage.model}\0${stage.effort ?? ''}`;
        const existing = rows.get(key);
        if (existing) {
          existing.pipelines.push(pipeline.name);
          continue;
        }
        const command = commandLine(stage, SMOKE_PROMPT);
        const resultKey = command ?? `${stage.harness}\0${stage.model}`;
        let result = results.get(resultKey);
        if (!result) {
          // Keyed by command line: stages that differ only in what the adapter drops share a run.
          const base = { command };
          const [issue] = await checker.checkStage(phase, stage);
          if (issue?.kind === 'no-adapter' || issue?.kind === 'missing-binary') {
            result = {
              ...base,
              outcome: issue.kind === 'no-adapter' ? 'no-adapter' : 'not-installed',
              evidence: issue.message.replace(/^\w+: /, ''),
            };
          } else if (issue) {
            result = { ...base, outcome: 'failing', evidence: issue.message };
          } else {
            const binary = stageCommand(stage)!.binary;
            versions[binary] ??= (await checker.version(binary)) || 'unknown';
            log(`running ${command}`);
            const executed = await run(stage, SMOKE_PROMPT);
            result = {
              ...base,
              outcome:
                executed.exitCode === 0 && executed.stdout.includes(SMOKE_TOKEN)
                  ? 'working'
                  : 'failing',
              exitCode: executed.exitCode,
              durationMs: executed.durationMs,
              evidence: excerpt(executed),
            };
          }
          results.set(resultKey, result);
        }
        const cell: SmokeCell = {
          phase,
          pipelines: [pipeline.name],
          harness: stage.harness,
          model: stage.model,
          effort: stage.effort,
          ...result,
        };
        rows.set(key, cell);
        cells.push(cell);
      }
    }

    const probes: SlashProbe[] = [];
    for (const harness of SUPPORTED_HARNESS_KINDS) {
      if (!stageCommand({ harness, model: '' })) {
        // A harness Baymax detects but cannot run: say whether it is here; nothing is invoked.
        const installed = (await checker.locate(harness)) !== null;
        probes.push({
          harness,
          binary: harness,
          outcome: 'no-adapter',
          evidence: `${harness} is ${installed ? 'installed' : 'not installed'}; Baymax has no adapter for it, so no pipeline stage can use it`,
          skills: [],
        });
        continue;
      }
      const stage: PipelineStageConfig = {
        harness,
        model: options.probeModels?.[harness] ?? '',
        // Low effort keeps the probe cheap and exercises each adapter's effort flag on a live model.
        effort: 'low',
      };
      const binary = stageCommand(stage)!.binary;
      // The comparison the start check makes: the copy the agent reads against the stored skill.
      const agent = alignAgentOfHarness(harness);
      const skills = agent
        ? (await previewAlignment(phaseSkills.skills, { homeDir, agents: [agent] }))[0]!.skills.map(
            (skill) => ({
              name: skill.key,
              path: `~/${[...AGENT_SKILLS_DIR[agent], skill.key, SKILL_FILE].join('/')}`,
              status: skill.status,
            }),
          )
        : [];
      const [issue] = await checker.checkStage('probe', stage);
      if (issue?.kind === 'missing-binary') {
        probes.push({ harness, binary, outcome: 'not-installed', evidence: issue.message, skills });
        continue;
      }
      const prompt = `/${PROBE_COMMAND}`;
      log(`probing ${binary} ${prompt}`);
      const executed = await run(stage, prompt);
      probes.push({
        harness,
        binary,
        // A CLI that errors before its model replies says nothing about slash prompts.
        outcome:
          executed.exitCode !== 0
            ? 'inconclusive'
            : executed.stdout.includes(PROBE_TOKEN)
              ? 'confirmed'
              : 'ruled-out',
        command: commandLine(stage, prompt)?.replace('<prompt>', prompt),
        evidence: excerpt(executed),
        skills,
      });
    }

    return {
      ranAt: (options.now ?? (() => new Date()))().toISOString(),
      platform: `${process.platform} ${os.release()}`,
      versions,
      cells,
      probes,
      skillSource: phaseSkills.source,
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const OUTCOME_BADGE: Record<string, string> = {
  working: 'badge--good',
  confirmed: 'badge--good',
  failing: 'badge--bad',
  'ruled-out': 'badge--bad',
  inconclusive: 'badge--warn',
  'not-installed': 'badge--slate',
  'no-adapter': 'badge--slate',
};

/** Renders the matrix as the committed docs page. */
export function renderMatrixHtml(matrix: SmokeMatrix): string {
  const badge = (outcome: string) =>
    `<span class="badge ${OUTCOME_BADGE[outcome] ?? ''}">${escape(outcome)}</span>`;
  const versions = Object.entries(matrix.versions)
    .map(([binary, version]) => `<li><code>${escape(binary)}</code> — ${escape(version)}</li>`)
    .join('\n');
  const cells = matrix.cells
    .map(
      (cell) => `<tr>
  <td>${escape(cell.phase)}</td>
  <td>${escape(cell.harness)}</td>
  <td><code>${escape(cell.model)}</code>${cell.effort ? ` · ${escape(cell.effort)}` : ''}</td>
  <td>${escape(cell.pipelines.join(', '))}</td>
  <td>${badge(cell.outcome)}</td>
  <td>${cell.command ? `<code>${escape(cell.command)}</code><br />` : ''}${escape(cell.evidence)}</td>
</tr>`,
    )
    .join('\n');
  const probes = matrix.probes
    .map(
      (probe) => `<tr>
  <td>${escape(probe.harness)}</td>
  <td>${badge(probe.outcome)}</td>
  <td>${probe.command ? `<code>${escape(probe.command)}</code><br />` : ''}${escape(probe.evidence)}</td>
  <td>${
    probe.skills.length === 0
      ? 'not supported'
      : probe.skills
          .map((skill) => `${escape(skill.status)} — <code>${escape(skill.path)}</code>`)
          .join('<br />')
  }</td>
</tr>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Harness compatibility — Baymax</title>
<link rel="stylesheet" href="theme.css" />
<style>
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; vertical-align: top; padding: 6px 8px; border-bottom: 1px solid var(--rule); }
  td code { word-break: break-all; }
</style>
</head>
<body>
<main class="page">
<header>
  <div class="eyebrow">Baymax · Reference</div>
  <h1>Harness compatibility</h1>
  <p class="lede">Generated by <code>npm run smoke:harnesses</code> on ${escape(matrix.ranAt)} (${escape(matrix.platform)}). Each seeded pipeline stage ran its adapter's exact command once, with a trivial prompt, in a throwaway git repository. Regenerate after upgrading a CLI.</p>
</header>

<h2>CLI versions</h2>
<ul>
${versions || '<li>No harness CLI was run.</li>'}
</ul>

<h2>Phase matrix</h2>
<p>working — the command exited 0 and replied with <code>${SMOKE_TOKEN}</code>. failing — it did not; the evidence is the CLI's own output. not installed / no adapter — nothing ran.</p>
<div style="overflow-x:auto">
<table>
<thead><tr><th>Phase</th><th>Harness</th><th>Model · effort</th><th>Pipelines</th><th>Result</th><th>Command and evidence</th></tr></thead>
<tbody>
${cells}
</tbody>
</table>
</div>

<h2>Slash-command prompts and other harnesses</h2>
<p>Phase prompts are slash commands (<code>/refine-report …</code>). Each CLI got <code>/${PROBE_COMMAND}</code>, backed by a project-local skill that replies <code>${PROBE_TOKEN}</code>; the token is not in the prompt, so it appears only if the CLI loaded the skill. inconclusive — the CLI exited non-zero before its model replied (see the evidence), so slash support is neither confirmed nor ruled out; rerun with <code>BAYMAX_SMOKE_PROBE_MODEL_&lt;CLI&gt;</code> set to a model the account can use. no adapter — Baymax detects this harness but cannot run it, so no pipeline stage can use it; the evidence says whether it is installed. The last column compares the copy of each phase skill installed for that CLI with ${
    matrix.skillSource === 'database'
      ? 'the skill the daemon’s database stores'
      : 'the seeded text at version 1, since no database with stored skills was found'
  }: aligned — the installed <code>SKILL.md</code> is the one Baymax would write; differs; missing; refused — a path Baymax will not read. not supported — Baymax writes no skill for that CLI, so nothing is compared. A queue run starts only when the skills of its stages are aligned.</p>
<div style="overflow-x:auto">
<table>
<thead><tr><th>CLI</th><th>Slash prompt</th><th>Command and evidence</th><th>Phase skills</th></tr></thead>
<tbody>
${probes}
</tbody>
</table>
</div>
</main>
</body>
</html>
`;
}

/** Writes `harness-compatibility.html` and `.json` into `outDir`; returns both paths. */
export async function writeMatrix(matrix: SmokeMatrix, outDir: string): Promise<string[]> {
  const html = path.join(outDir, 'harness-compatibility.html');
  const json = path.join(outDir, 'harness-compatibility.json');
  await fs.writeFile(html, renderMatrixHtml(matrix));
  await fs.writeFile(json, `${JSON.stringify(matrix, null, 2)}\n`);
  return [html, json];
}
