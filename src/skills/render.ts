import type { SkillRecord } from '../db/types.js';

/** The agents Baymax can write a skill for: each has a known folder and a known file format. */
export const ALIGN_AGENTS = ['claude', 'codex', 'agy', 'opencode'] as const;
export type AlignAgent = (typeof ALIGN_AGENTS)[number];

/** Agents Baymax runs but writes no skill for, each with the reason it gives. */
export const UNSUPPORTED_ALIGN_AGENTS: Record<string, string> = {
  homelab: 'Home-lab stages use the OpenCode skill folder; align the OpenCode agent',
};

/** The folder, under the home directory, that holds one folder for each of an agent's skills. */
export const AGENT_SKILLS_DIR: Record<AlignAgent, readonly string[]> = {
  claude: ['.claude', 'skills'],
  codex: ['.codex', 'skills'],
  agy: ['.gemini', 'antigravity-cli', 'skills'],
  opencode: ['.config', 'opencode', 'skills'],
};

/** What an agent writes before the name of a skill to call it. */
const SKILL_REFERENCE_PREFIX: Record<AlignAgent, string> = {
  claude: '/',
  codex: '$',
  agy: '/',
  opencode: '/',
};

export const SKILL_FILE = 'SKILL.md';
export const OPENAI_YAML_FILE = 'agents/openai.yaml';
const SHORT_DESCRIPTION_LIMIT = 60;

/** One file of a skill as Baymax would write it for an agent. */
export interface RenderedSkillFile {
  /** Its path inside the skill's own folder, with `/` between the parts. */
  file: typeof SKILL_FILE | typeof OPENAI_YAML_FILE;
  content: string;
  /**
   * Written only when it is missing. The registry holds no short description and no default
   * prompt, so a file that is there says more than Baymax could and is kept as it is.
   */
  keepExisting: boolean;
}

/** The skill version a rendered file came from, as its marker names it. */
export interface SkillMarker {
  key: string;
  version: number;
  hash: string;
}

type RenderableSkill = Pick<
  SkillRecord,
  'key' | 'name' | 'description' | 'body' | 'version' | 'contentHash'
>;

const MARKER_WORDS = 'baymax-skill: ([a-z0-9-]+) version (\\d+) hash ([0-9a-f]+)';
const MARKER_LINE = new RegExp(`^<!-- ${MARKER_WORDS} -->$`);
const YAML_MARKER_LINE = new RegExp(`^# ${MARKER_WORDS}$`);

/** The words of a marker: the skill, its version and the content hash of that version. */
export function skillMarker(skill: Pick<SkillRecord, 'key' | 'version' | 'contentHash'>): string {
  return `baymax-skill: ${skill.key} version ${skill.version} hash ${skill.contentHash}`;
}

function markerOf(line: string, pattern: RegExp): SkillMarker | null {
  const found = pattern.exec(line);
  return found ? { key: found[1]!, version: Number(found[2]), hash: found[3]! } : null;
}

/**
 * The marker of an installed `SKILL.md`, or null when it has none: a file Baymax did not write.
 * Only the last line counts, where Baymax puts it; the same words in a body are no marker.
 */
export function parseSkillMarker(content: string): SkillMarker | null {
  // Walked back from the end: the text may hold long runs of line breaks.
  let end = content.length;
  while (end > 0 && content[end - 1] === '\n') end -= 1;
  const start = content.lastIndexOf('\n', end - 1) + 1;
  return markerOf(content.slice(start, end), MARKER_LINE);
}

/** The marker of an installed `agents/openai.yaml`: its first line, where Baymax puts it. */
export function parseYamlMarker(content: string): SkillMarker | null {
  const end = content.indexOf('\n');
  return markerOf(end < 0 ? content : content.slice(0, end), YAML_MARKER_LINE);
}

/**
 * A text as a double-quoted YAML string. YAML reads every JSON string as that same string, so a
 * colon, a `#`, a quote or a line break in the text cannot end the value or the front matter.
 * JSON leaves U+007F to U+009F, U+FFFE and U+FFFF as they are, and a YAML 1.1 reader refuses a
 * file that holds one (U+0085 it reads as a break), so these are written as escapes too.
 */
function yamlString(text: string): string {
  return JSON.stringify(text).replace(
    /[\u007f-\u009f\ufffe\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The body with each `{{skill:<key>}}` written the way the agent calls a skill. */
export function renderSkillBody(body: string, agent: AlignAgent): string {
  return body.replace(
    /\{\{skill:([a-z0-9]+(?:-[a-z0-9]+)*)\}\}/g,
    (_reference, key: string) => `${SKILL_REFERENCE_PREFIX[agent]}${key}`,
  );
}

/**
 * `SKILL.md` for an agent: the front matter, the body, and the marker as the last line. The
 * `name` is the key: it is what an agent calls the skill by, and the name of its folder.
 */
export function renderSkillFile(skill: RenderableSkill, agent: AlignAgent): string {
  const body = renderSkillBody(skill.body, agent);
  return [
    '---',
    `name: ${skill.key}`,
    `description: ${yamlString(skill.description)}`,
    '---',
    '',
    body.endsWith('\n') ? body.slice(0, -1) : body,
    `<!-- ${skillMarker(skill)} -->`,
    '',
  ].join('\n');
}

/** A description cut to what fits a short line, at the end of a word when there is one. */
export function shortDescription(description: string): string {
  const oneLine = description.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= SHORT_DESCRIPTION_LIMIT) return oneLine;
  const cut = oneLine.slice(0, SHORT_DESCRIPTION_LIMIT + 1);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut.slice(0, SHORT_DESCRIPTION_LIMIT)).trim();
}

/** `agents/openai.yaml` for Codex, from the little the registry knows; the marker is line one. */
export function renderOpenAiYaml(skill: RenderableSkill): string {
  return [
    `# ${skillMarker(skill)}`,
    'interface:',
    `  display_name: ${yamlString(skill.name)}`,
    `  short_description: ${yamlString(shortDescription(skill.description))}`,
    `  default_prompt: ${yamlString(`Use $${skill.key}.`)}`,
    '',
  ].join('\n');
}

/** Every file of a skill for an agent, in the order they are written. */
export function renderSkill(skill: RenderableSkill, agent: AlignAgent): RenderedSkillFile[] {
  const files: RenderedSkillFile[] = [
    { file: SKILL_FILE, content: renderSkillFile(skill, agent), keepExisting: false },
  ];
  if (agent === 'codex') {
    files.push({ file: OPENAI_YAML_FILE, content: renderOpenAiYaml(skill), keepExisting: true });
  }
  return files;
}
