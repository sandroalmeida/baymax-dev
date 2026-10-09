import { describe, expect, it } from 'vitest';
import { diffLines as cockpitDiffLines } from '../ui/src/skillDiff.js';
import { diffLines } from '../src/skills/lineDiff.js';
import {
  ALIGN_AGENTS,
  OPENAI_YAML_FILE,
  SKILL_FILE,
  parseSkillMarker,
  parseYamlMarker,
  renderOpenAiYaml,
  renderSkill,
  renderSkillBody,
  renderSkillFile,
  shortDescription,
  skillMarker,
} from '../src/skills/render.js';

const HASH = 'a'.repeat(64);
const skill = (overrides: Record<string, unknown> = {}) => ({
  key: 'strict-review',
  name: 'Strict review',
  description: 'Reviews strictly.',
  body: '# Strict review\n\nRun `{{skill:review-report}} <file>` first, then `{{skill:commit-push-task}}`.\n',
  version: 3,
  contentHash: HASH,
  ...overrides,
});

/** The front matter of a rendered `SKILL.md`: the lines between its two `---` lines. */
function frontMatter(file: string): string[] {
  const lines = file.split('\n');
  expect(lines[0]).toBe('---');
  return lines.slice(1, lines.indexOf('---', 1));
}

describe('a stored skill rendered for an agent (#M8.6·1)', () => {
  it('writes each reference to another skill the way the agent calls a skill', () => {
    // One reference is to a stored skill; the other to a key no registry holds.
    expect(renderSkillBody(skill().body, 'claude')).toBe(
      '# Strict review\n\nRun `/review-report <file>` first, then `/commit-push-task`.\n',
    );
    expect(renderSkillBody(skill().body, 'codex')).toBe(
      '# Strict review\n\nRun `$review-report <file>` first, then `$commit-push-task`.\n',
    );
    expect(renderSkillFile(skill(), 'claude')).not.toContain('$review-report');
    expect(renderSkillFile(skill(), 'codex')).not.toContain('/review-report');
    for (const agent of ALIGN_AGENTS) {
      expect(renderSkillFile(skill(), agent)).not.toContain('{{skill:');
    }
  });

  it('leaves alone what is not a reference to a skill key', () => {
    const body = 'Braces {{skill:Not A Key}} and {{other:review-report}} and {{skill:}} stay.\n';
    expect(renderSkillBody(body, 'claude')).toBe(body);
    expect(renderSkillBody(body, 'codex')).toBe(body);
  });

  it('puts the front matter, the body and the marker in a SKILL.md, in that order', () => {
    expect(renderSkillFile(skill(), 'claude')).toBe(
      [
        '---',
        'name: strict-review',
        'description: "Reviews strictly."',
        '---',
        '',
        '# Strict review',
        '',
        'Run `/review-report <file>` first, then `/commit-push-task`.',
        `<!-- baymax-skill: strict-review version 3 hash ${HASH} -->`,
        '',
      ].join('\n'),
    );
  });

  it('names the skill by its key, not by its stored name', () => {
    const file = renderSkillFile(skill({ name: 'A Name With Spaces: and a colon' }), 'codex');
    expect(frontMatter(file)[0]).toBe('name: strict-review');
    expect(file).not.toContain('A Name With Spaces');
  });

  it.each([
    'Reviews: strictly, with a # sign and "quotes" and a \\ backslash.',
    'First line.\nSecond line: after a line break.',
    '--- three dashes at the start',
    "It's — an em dash, a tab\there, and émojis 🙂.",
  ])('writes the description %j as one line that reads back as that text', (description) => {
    for (const agent of ALIGN_AGENTS) {
      const lines = frontMatter(renderSkillFile(skill({ description }), agent));
      // Two lines whatever the description holds: it cannot end the front matter or add a key.
      expect(lines).toHaveLength(2);
      expect(lines[1]!.startsWith('description: "')).toBe(true);
      // A double-quoted YAML string with JSON's escapes is a JSON string: YAML 1.2 reads every
      // JSON string as that same string.
      expect(JSON.parse(lines[1]!.slice('description: '.length))).toBe(description);
    }
  });

  it('writes the characters a YAML 1.1 reader refuses as escapes, in every quoted value', () => {
    // JSON leaves these as they are; libyaml refuses a file that holds one, or reads U+0085 as a break.
    const refused = [0xfffe, 0xffff];
    for (let code = 0x7f; code <= 0x9f; code += 1) refused.push(code);
    for (const code of refused) {
      const character = String.fromCharCode(code);
      const escape = `\\u${code.toString(16).padStart(4, '0')}`;
      const text = `It${character}s decoded wrongly`;
      for (const agent of ALIGN_AGENTS) {
        const line = frontMatter(renderSkillFile(skill({ description: text }), agent))[1]!;
        expect(line).toBe(`description: "It${escape}s decoded wrongly"`);
        expect(JSON.parse(line.slice('description: '.length))).toBe(text);
      }
      const yaml = renderOpenAiYaml(skill({ name: text, description: text }));
      expect(yaml).not.toContain(character);
      expect(yaml).toContain(`  display_name: "It${escape}s decoded wrongly"\n`);
      expect(yaml).toContain(`  short_description: "It${escape}s decoded wrongly"\n`);
    }
    // What a YAML reader of either version takes as it is stays as it is.
    const kept = 'A no-break space\u00a0and a line separator\u2028 and é.';
    expect(frontMatter(renderSkillFile(skill({ description: kept }), 'claude'))[1]).toBe(
      `description: ${JSON.stringify(kept)}`,
    );
  });

  it('ends the body with one line break before the marker, however the body ends', () => {
    const marker = `<!-- baymax-skill: strict-review version 3 hash ${HASH} -->`;
    expect(
      renderSkillFile(skill({ body: 'Body.' }), 'claude').endsWith(`\nBody.\n${marker}\n`),
    ).toBe(true);
    expect(
      renderSkillFile(skill({ body: 'Body.\n' }), 'claude').endsWith(`\nBody.\n${marker}\n`),
    ).toBe(true);
    // A blank line the body ends with is the body's own and stays.
    expect(
      renderSkillFile(skill({ body: 'Body.\n\n' }), 'claude').endsWith(`\nBody.\n\n${marker}\n`),
    ).toBe(true);
  });

  it('records the key, the version and the content hash in the marker, and reads them back', () => {
    expect(skillMarker(skill())).toBe(`baymax-skill: strict-review version 3 hash ${HASH}`);
    for (const agent of ALIGN_AGENTS) {
      expect(parseSkillMarker(renderSkillFile(skill({ version: 12 }), agent))).toEqual({
        key: 'strict-review',
        version: 12,
        hash: HASH,
      });
    }
  });

  it('takes only the last line for a marker: a file written by hand has none', () => {
    expect(parseSkillMarker('---\nname: x\n---\n\n# By hand\n')).toBeNull();
    expect(parseSkillMarker('')).toBeNull();
    // The same words inside a body are text, not a marker.
    const quoted = `# Notes\n\n<!-- baymax-skill: other version 9 hash ${HASH} -->\n\nMore text.\n`;
    expect(parseSkillMarker(quoted)).toBeNull();
    expect(parseSkillMarker(renderSkillFile(skill({ body: quoted }), 'claude'))).toEqual({
      key: 'strict-review',
      version: 3,
      hash: HASH,
    });
  });

  it('finds the marker of a long text with long runs of line breaks at once', () => {
    const body = `Top.${'\n'.repeat(60_000)}Bottom.\n`;
    const file = renderSkillFile(skill({ body }), 'claude');
    const started = performance.now();
    expect(parseSkillMarker(file)).toEqual({ key: 'strict-review', version: 3, hash: HASH });
    expect(parseSkillMarker(`${file}${'\n'.repeat(60_000)}`)).toEqual({
      key: 'strict-review',
      version: 3,
      hash: HASH,
    });
    expect(parseSkillMarker(`Top.${'\n'.repeat(60_000)}Bottom.\n`)).toBeNull();
    // The whole text is not searched from every line break: this took seconds when it was.
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('reads the marker of an agents/openai.yaml from its first line only', () => {
    expect(parseYamlMarker(renderOpenAiYaml(skill({ version: 7 })))).toEqual({
      key: 'strict-review',
      version: 7,
      hash: HASH,
    });
    expect(parseYamlMarker('interface:\n  display_name: "By hand"\n')).toBeNull();
    expect(parseYamlMarker('')).toBeNull();
    // The same words further down are a comment of the owner's, not the marker.
    expect(
      parseYamlMarker(`interface:\n# baymax-skill: strict-review version 7 hash ${HASH}\n`),
    ).toBeNull();
    // And a SKILL.md marker is none for a yaml, nor the other way round.
    expect(
      parseYamlMarker(`<!-- baymax-skill: strict-review version 7 hash ${HASH} -->\n`),
    ).toBeNull();
    expect(parseSkillMarker(renderOpenAiYaml(skill()))).toBeNull();
  });

  it('cuts a long description for the short line at the end of a word', () => {
    expect(shortDescription('Reviews strictly.')).toBe('Reviews strictly.');
    expect(shortDescription('  Two\nlines   and spaces.  ')).toBe('Two lines and spaces.');
    const long =
      'Review a single report implementation end to end, on main, and score the confidence.';
    expect(shortDescription(long)).toBe(
      'Review a single report implementation end to end, on main,',
    );
    expect(shortDescription(long).length).toBeLessThanOrEqual(60);
    expect(shortDescription('x'.repeat(80))).toBe('x'.repeat(60));
    expect(shortDescription('a'.repeat(60))).toBe('a'.repeat(60));
  });

  it('writes agents/openai.yaml from what the registry knows, with the marker first', () => {
    expect(renderOpenAiYaml(skill({ name: 'Strict "review"' }))).toBe(
      [
        `# baymax-skill: strict-review version 3 hash ${HASH}`,
        'interface:',
        '  display_name: "Strict \\"review\\""',
        '  short_description: "Reviews strictly."',
        '  default_prompt: "Use $strict-review."',
        '',
      ].join('\n'),
    );
  });

  it('renders one file for Claude and two for Codex; only the yaml is kept when it is there', () => {
    expect(renderSkill(skill(), 'claude').map((file) => [file.file, file.keepExisting])).toEqual([
      [SKILL_FILE, false],
    ]);
    expect(renderSkill(skill(), 'codex').map((file) => [file.file, file.keepExisting])).toEqual([
      [SKILL_FILE, false],
      [OPENAI_YAML_FILE, true],
    ]);
    expect(renderSkill(skill(), 'codex')[0]!.content).toBe(renderSkillFile(skill(), 'codex'));
    expect(renderSkill(skill(), 'codex')[1]!.content).toBe(renderOpenAiYaml(skill()));
  });
});

describe('the daemon’s comparison of two texts by line (#M8.6·1)', () => {
  const pairs: Array<[string, string]> = [
    ['', ''],
    ['a\nb\n', 'a\nb\n'],
    ['# Title\n\nKeep.\nOld.\nGone.\nLast.\n', '# Title\n\nKeep.\nNew.\nLast.\nAdded.\n'],
    ['', 'a\nb\n'],
    ['a\nb\n', ''],
    ['a\nb\na\nb\n', 'b\na\nb\na\n'],
    ['a\nb', 'a\nb\n'],
  ];

  it('marks a line only the first text has as removed, and one only the second has as added', () => {
    expect(diffLines('same\nold\n', 'same\nnew\n')).toEqual([
      { kind: 'same', text: 'same' },
      { kind: 'removed', text: 'old' },
      { kind: 'added', text: 'new' },
    ]);
  });

  it.each(pairs)('gives what the cockpit’s comparison gives for %j and %j', (older, newer) => {
    expect(diffLines(older, newer)).toEqual(cockpitDiffLines(older, newer));
  });
});
