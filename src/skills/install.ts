import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SKILL_KEY_MAX_LENGTH, SKILL_KEY_PATTERN } from '../db/skills.js';
import type { SkillRecord } from '../db/types.js';
import { diffLines, type DiffLine } from './lineDiff.js';
import {
  AGENT_SKILLS_DIR,
  ALIGN_AGENTS,
  SKILL_FILE,
  UNSUPPORTED_ALIGN_AGENTS,
  parseSkillMarker,
  parseYamlMarker,
  renderSkill,
  type AlignAgent,
  type RenderedSkillFile,
  type SkillMarker,
} from './render.js';

/**
 * How an installed file stands against what Baymax would write. `kept` is a file that is there
 * and is never replaced; `refused` is a path Baymax will not read or write.
 */
export type AlignmentStatus = 'missing' | 'same' | 'differs' | 'kept' | 'refused';

export interface AlignmentFile {
  key: string;
  /** The file inside the skill's folder, with `/` between the parts. */
  file: string;
  /** Where the file is, or would be, on this machine. */
  path: string;
  status: AlignmentStatus;
  /** The version the registry holds, which is the one that would be written. */
  registryVersion: number;
  /** The version the installed file's marker names; null without a file or without a marker. */
  installedVersion: number | null;
  /** For `differs`: `removed` is a line only the installed file has, `added` only the new one. */
  diff?: DiffLine[];
  /** For `missing`: the text that would be written. */
  rendered?: string;
  /** For `refused`: why. */
  reason?: string;
  /** For a `differs` whose diff marks no line: what the difference is. */
  note?: string;
}

/**
 * How one skill stands for one agent: whether the `SKILL.md` the agent reads when a phase runs is
 * the one Baymax would write. `refused` is a copy Baymax cannot look at, so cannot call aligned.
 */
export type SkillStanding = 'aligned' | 'differs' | 'missing' | 'refused';

export interface SkillAlignment {
  key: string;
  status: SkillStanding;
  registryVersion: number;
  /** The version the installed copy's marker names; null without a copy or without a marker. */
  installedVersion: number | null;
  /** For `refused`: why. */
  reason?: string;
}

export interface AgentAlignment {
  agent: string;
  supported: boolean;
  /** For an agent that is not supported: why nothing is written for it. */
  reason?: string;
  /** The folder that holds the agent's skills, when it is supported. */
  skillsDir?: string;
  files: AlignmentFile[];
  /** Each skill's standing for the agent; none for an agent that is not supported. */
  skills: SkillAlignment[];
}

export type AppliedAction = 'created' | 'replaced' | 'unchanged' | 'kept';

export interface AppliedFile {
  agent: AlignAgent;
  key: string;
  file: string;
  path: string;
  action: AppliedAction;
  /** Where the bytes the file had before were copied, for a replaced file. */
  backup?: string;
}

/** A request the installer will not carry out; nothing was written when it is thrown. */
export class SkillAlignError extends Error {
  constructor(
    message: string,
    public readonly code: 'invalid' | 'unsafe',
  ) {
    super(message);
    this.name = 'SkillAlignError';
  }
}

export interface AlignmentLocation {
  /** The home directory the agents' folders are under. */
  homeDir: string;
}

export interface PreviewOptions extends AlignmentLocation {
  /** The agents to answer for; every known one when left out. */
  agents?: string[];
}

export interface ApplyOptions extends AlignmentLocation {
  agents: AlignAgent[];
  /** The folder that gets one dated folder for each apply that replaces a file. */
  backupRoot: string;
  now?: Date;
}

/** Every agent a preview can be asked about, supported or not. */
export const KNOWN_ALIGN_AGENTS: readonly string[] = [
  ...ALIGN_AGENTS,
  ...Object.keys(UNSUPPORTED_ALIGN_AGENTS),
];

export function isAlignAgent(agent: string): agent is AlignAgent {
  return (ALIGN_AGENTS as readonly string[]).includes(agent);
}

/**
 * The agent whose folder a pipeline stage's harness reads its skills from, or null for a harness
 * Baymax writes no skill for (OpenCode, home-lab): such a stage is not checked.
 */
export function alignAgentOfHarness(harness: string): AlignAgent | null {
  const name = harness.trim().toLowerCase();
  if (name === 'claude' || name === 'claude-code') return 'claude';
  if (name === 'agy') return 'agy';
  if (name === 'opencode' || name === 'homelab') return 'opencode';
  return name === 'codex' ? 'codex' : null;
}

/**
 * A skill's standing from the files of its preview. Only `SKILL.md` counts: it is what the agent
 * reads. Codex's `agents/openai.yaml` is never compared or replaced, and a phase runs without it.
 */
export function skillStanding(files: AlignmentFile[], key: string): SkillAlignment | null {
  const file = files.find((entry) => entry.key === key && entry.file === SKILL_FILE);
  if (!file) return null;
  return {
    key,
    status: file.status === 'same' ? 'aligned' : (file.status as SkillStanding),
    registryVersion: file.registryVersion,
    installedVersion: file.installedVersion,
    ...(file.reason === undefined ? {} : { reason: file.reason }),
  };
}

/** Refuses anything that is not a skill key before a path is built from it, whoever calls. */
function assertKey(key: string): void {
  if (key.length > SKILL_KEY_MAX_LENGTH || !SKILL_KEY_PATTERN.test(key)) {
    throw new SkillAlignError(`"${key}" is not a skill key: it must be kebab-case`, 'invalid');
  }
}

async function lstatOrNull(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Why Baymax will not use a path under the skill's folder, or null when it may. A link is never
 * followed: what it points at may be anywhere. The key is kebab-case and the file names are
 * Baymax's own, so with no link on the way the path cannot leave the agent's skills folder. That
 * folder and the ones above it may be links: they are the owner's folders wherever they are kept.
 * But each must lead to a folder, or an apply would find it out half-way. Only the paths Baymax
 * itself writes are looked at; nothing else in the folder is read.
 */
async function refusal(agentFolders: string[], key: string, file: string): Promise<string | null> {
  for (const folder of agentFolders) {
    // Not there yet: Baymax creates it, and everything below it.
    if (!(await lstatOrNull(folder))) break;
    const real = await fs.stat(folder).catch(() => null);
    if (!real) return `${folder} is a link that leads nowhere`;
    if (!real.isDirectory()) return `${folder} is not a folder`;
  }
  const skillsDir = agentFolders.at(-1)!;
  const skillDir = path.join(skillsDir, key);
  const folder = await lstatOrNull(skillDir);
  // No folder yet: Baymax creates it, inside the skills folder.
  if (!folder) return null;
  if (folder.isSymbolicLink()) return `${skillDir} is a symbolic link`;
  if (!folder.isDirectory()) return `${skillDir} is not a folder`;
  for (const inner of parentFolders(skillDir, file)) {
    const stat = await lstatOrNull(inner);
    if (!stat) return null;
    if (stat.isSymbolicLink()) return `${inner} is a symbolic link`;
    if (!stat.isDirectory()) return `${inner} is not a folder`;
  }
  const target = path.join(skillDir, ...file.split('/'));
  const stat = await lstatOrNull(target);
  if (stat?.isSymbolicLink()) return `${target} is a symbolic link`;
  if (stat && !stat.isFile()) return `${target} is not a file`;
  return null;
}

/** The folders between a skill's folder and one of its files, outermost first. */
function parentFolders(skillDir: string, file: string): string[] {
  const parts = file.split('/').slice(0, -1);
  return parts.map((_part, index) => path.join(skillDir, ...parts.slice(0, index + 1)));
}

async function inspect(
  agentFolders: string[],
  skill: SkillRecord,
  rendered: RenderedSkillFile,
): Promise<AlignmentFile> {
  const target = path.join(agentFolders.at(-1)!, skill.key, ...rendered.file.split('/'));
  // A marker that names another skill is not this one's: the file was copied from that skill's.
  const versionOf = (marker: SkillMarker | null) =>
    marker?.key === skill.key ? marker.version : null;
  const base = {
    key: skill.key,
    file: rendered.file,
    path: target,
    registryVersion: skill.version,
    installedVersion: null,
  };
  try {
    const reason = await refusal(agentFolders, skill.key, rendered.file);
    if (reason) return { ...base, status: 'refused', reason };
    if (!(await lstatOrNull(target))) {
      return { ...base, status: 'missing', rendered: rendered.content };
    }
    const installed = await fs.readFile(target, 'utf8');
    if (rendered.keepExisting) {
      // Kept whatever it says: only its first line is looked at, for the marker Baymax puts there.
      return {
        ...base,
        status: 'kept',
        installedVersion: versionOf(parseYamlMarker(installed)),
      };
    }
    const installedVersion = versionOf(parseSkillMarker(installed));
    if (installed === rendered.content) return { ...base, status: 'same', installedVersion };
    const diff = diffLines(installed, rendered.content);
    return {
      ...base,
      status: 'differs',
      installedVersion,
      diff,
      ...(diff.some((line) => line.kind !== 'same')
        ? {}
        : { note: 'The two differ only in the line break at the end of the file' }),
    };
  } catch (error) {
    // A path that cannot be looked at or read is that path's trouble, not the whole preview's.
    const code = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
    return { ...base, status: 'refused', reason: `${target} cannot be read (${code})` };
  }
}

/**
 * How the installed copy of each skill stands against what Baymax would write, for each agent.
 * It reads the files it would write and nothing else, and writes nothing.
 */
export async function previewAlignment(
  skills: SkillRecord[],
  options: PreviewOptions,
): Promise<AgentAlignment[]> {
  for (const skill of skills) assertKey(skill.key);
  const agents = options.agents ?? KNOWN_ALIGN_AGENTS;
  const result: AgentAlignment[] = [];
  for (const agent of agents) {
    if (!isAlignAgent(agent)) {
      if (!Object.hasOwn(UNSUPPORTED_ALIGN_AGENTS, agent)) {
        throw new SkillAlignError(`Unknown agent "${agent}"`, 'invalid');
      }
      result.push({
        agent,
        supported: false,
        reason: UNSUPPORTED_ALIGN_AGENTS[agent]!,
        files: [],
        skills: [],
      });
      continue;
    }
    // The home, the agent's own folder and its skills folder, outermost first.
    const agentFolders = [options.homeDir];
    for (const part of AGENT_SKILLS_DIR[agent]) {
      agentFolders.push(path.join(agentFolders.at(-1)!, part));
    }
    const skillsDir = agentFolders.at(-1)!;
    const files: AlignmentFile[] = [];
    for (const skill of skills) {
      for (const rendered of renderSkill(skill, agent)) {
        files.push(await inspect(agentFolders, skill, rendered));
      }
    }
    const standings = skills.map((skill) => skillStanding(files, skill.key)!);
    result.push({ agent, supported: true, skillsDir, files, skills: standings });
  }
  return result;
}

/** A name for the folder of one apply: the UTC time to the second, as `20261008T185226Z`. */
function backupStamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** A folder of its own for this apply's backups; two applies in one second do not share one. */
async function newBackupDir(backupRoot: string, now: Date): Promise<string> {
  await fs.mkdir(backupRoot, { recursive: true });
  const stamp = backupStamp(now);
  for (let attempt = 1; ; attempt += 1) {
    const dir = path.join(backupRoot, attempt === 1 ? stamp : `${stamp}-${attempt}`);
    try {
      await fs.mkdir(dir);
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/**
 * Puts a file in place in one step, so an agent never reads half of one: it is written beside
 * the target under a name of its own and renamed over it. A file that is replaced keeps the
 * permissions it had.
 */
async function writeWhole(target: string, content: string): Promise<void> {
  const beside = `${target}.baymax-tmp-${randomUUID()}`;
  try {
    const previous = await lstatOrNull(target);
    await fs.writeFile(beside, content, { encoding: 'utf8', flag: 'wx' });
    if (previous) await fs.chmod(beside, previous.mode & 0o777);
    await fs.rename(beside, target);
  } catch (error) {
    await fs.rm(beside, { force: true });
    throw error;
  }
}

export interface AppliedAlignment {
  files: AppliedFile[];
  backupDir: string | null;
}

/** The apply that is being carried out, or the last one, whatever its end was. */
let applying: Promise<unknown> = Promise.resolve();

/**
 * Writes the named skills for the named agents. A file that is already what would be written is
 * not touched; one that differs is first copied, byte for byte, into this apply's backup folder.
 * Everything is looked at before anything is written: one path that is refused stops it all.
 * A skill or an agent named twice is written once: a second turn would find the new file and
 * take it for the owner's.
 *
 * One apply is carried out at a time, whoever calls. An apply takes what it will do from a look
 * made before its first write, so one that started while another was writing would find the new
 * file, copy it as the owner's and answer `replaced`. It waits, and then finds the file the same.
 */
export async function applyAlignment(
  skills: SkillRecord[],
  options: ApplyOptions,
): Promise<AppliedAlignment> {
  const turn = applying.then(() => applyInTurn(skills, options));
  // An apply that is refused or fails does not hold up the ones behind it.
  applying = turn.catch(() => undefined);
  return turn;
}

async function applyInTurn(
  skills: SkillRecord[],
  options: ApplyOptions,
): Promise<AppliedAlignment> {
  const agents = [...new Set(options.agents)];
  for (const agent of agents) {
    if (!isAlignAgent(agent)) {
      throw new SkillAlignError(`Skills cannot be written for "${String(agent)}"`, 'invalid');
    }
  }
  const named = new Set<string>();
  skills = skills.filter((skill) => !named.has(skill.key) && named.add(skill.key));
  const preview = await previewAlignment(skills, { homeDir: options.homeDir, agents });
  const refused = preview.flatMap((agent) => agent.files).find((file) => file.status === 'refused');
  if (refused) {
    throw new SkillAlignError(`Nothing was written: ${refused.reason}`, 'unsafe');
  }

  const contents = new Map<string, string>();
  for (const agent of agents) {
    for (const skill of skills) {
      for (const rendered of renderSkill(skill, agent)) {
        contents.set(`${agent}\n${skill.key}\n${rendered.file}`, rendered.content);
      }
    }
  }

  const applied: AppliedFile[] = [];
  let backupDir: string | null = null;
  for (const agent of preview) {
    const name = agent.agent as AlignAgent;
    for (const file of agent.files) {
      const done = { agent: name, key: file.key, file: file.file, path: file.path };
      if (file.status === 'same' || file.status === 'kept') {
        applied.push({ ...done, action: file.status === 'same' ? 'unchanged' : 'kept' });
        continue;
      }
      const content = contents.get(`${name}\n${file.key}\n${file.file}`)!;
      await fs.mkdir(path.dirname(file.path), { recursive: true });
      if (file.status === 'missing') {
        await writeWhole(file.path, content);
        applied.push({ ...done, action: 'created' });
        continue;
      }
      backupDir ??= await newBackupDir(options.backupRoot, options.now ?? new Date());
      const backup = path.join(backupDir, name, file.key, ...file.file.split('/'));
      await fs.mkdir(path.dirname(backup), { recursive: true });
      // Never over a backup that is there: it is the only copy of what the owner had.
      await fs.copyFile(file.path, backup, fsConstants.COPYFILE_EXCL);
      await writeWhole(file.path, content);
      applied.push({ ...done, action: 'replaced', backup });
    }
  }
  return { files: applied, backupDir };
}
