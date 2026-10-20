import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  DEFAULT_SKILL_SEEDS,
  MigrationRunner,
  seedDefaultSkills,
  SkillStore,
} from '../src/db/index.js';
import { OUTCOME_KINDS } from '../src/orchestrator/outcomeReport.js';
import { extractReviewRounds } from '../src/catalog/reviewParser.js';
import { PHASE_SKILLS } from '../src/supervisor/smoke.js';

describe('Built-in skill seeding (#M8.5·1)', () => {
  let dbManager: DatabaseManager;
  let store: SkillStore;
  const bodyOf = (key: string) => store.getSkill(key)!.body;
  /** The text under one heading of a body, up to the next heading of the same or a higher level. */
  const section = (body: string, heading: string) => {
    const lines = body.split('\n');
    const start = lines.indexOf(heading);
    expect(start, `heading ${heading}`).toBeGreaterThanOrEqual(0);
    const level = heading.match(/^#+/)![0].length;
    const end = lines.findIndex(
      (line, index) => index > start && new RegExp(`^#{1,${level}} `).test(line),
    );
    return lines.slice(start, end < 0 ? undefined : end).join('\n');
  };

  beforeEach(() => {
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
    store = new SkillStore(dbManager.getDatabase());
    seedDefaultSkills(store);
  });

  afterEach(() => {
    dbManager.close();
  });

  it('seeds the four phase skills, each built-in at version 1 with its hash', () => {
    const listed = store.listSkills();
    expect(listed.map((skill) => skill.key).sort()).toEqual([...PHASE_SKILLS].sort());
    expect(DEFAULT_SKILL_SEEDS.map((seed) => seed.key)).toEqual(PHASE_SKILLS);
    for (const skill of listed) {
      const { name, description, body } = store.getSkill(skill.key)!;
      expect(skill).toMatchObject({ version: 1, isBuiltin: true, name: skill.key });
      expect(skill.contentHash).toBe(
        createHash('sha256').update(`${name}\n${description}\n${body}\n`, 'utf8').digest('hex'),
      );
      expect(store.listVersions(skill.key)).toHaveLength(1);
      expect(description).not.toContain('\n');
    }
    expect(new Set(listed.map((skill) => skill.contentHash)).size).toBe(4);
  });

  it('seeds once by key: an edited built-in keeps its edit, and seeding adds no version', () => {
    const edited = store.updateSkill('review-report', { body: '# Review\n\nThe owner’s text.\n' });
    expect(edited.version).toBe(2);

    const again = seedDefaultSkills(dbManager.getDatabase());
    expect(again.map((skill) => skill.key)).toEqual(PHASE_SKILLS);
    expect(store.getSkill('review-report')).toEqual(edited);
    expect(store.listVersions('review-report')).toHaveLength(2);
    for (const key of PHASE_SKILLS.filter((name) => name !== 'review-report')) {
      expect(store.listVersions(key)).toHaveLength(1);
    }
    expect(store.listSkills()).toHaveLength(4);
  });

  it('seeds a built-in that is missing beside the ones that are there', () => {
    const db = dbManager.getDatabase();
    db.prepare("DELETE FROM skill_versions WHERE skill_key = 'refine-report'").run();
    db.prepare("DELETE FROM skills WHERE key = 'refine-report'").run();
    const edited = store.updateSkill('implement-report', { name: 'Implement' });

    seedDefaultSkills(store);
    expect(store.getSkill('refine-report')).toMatchObject({ version: 1, isBuiltin: true });
    expect(store.getSkill('implement-report')).toEqual(edited);
  });

  it.each(PHASE_SKILLS)('holds %s as agent-neutral text', (key) => {
    const { body, description } = store.getSkill(key)!;
    // No agent's front matter: the text starts with its title.
    expect(body.startsWith('# ')).toBe(true);
    expect(body).not.toMatch(/^---$/m);
    expect(body.endsWith('\n')).toBe(true);
    // Launching through an agent's own subagent is left out: Baymax starts each phase itself.
    expect(body).not.toContain('report-reviewer');
    expect(body.toLowerCase()).not.toContain('subagent');
    // A skill is named in the neutral form, never with an agent's sigil.
    const sigil = new RegExp(
      `(^|[^A-Za-z0-9_./{:-])[/$](${[...PHASE_SKILLS, 'commit-push-task', 'vision'].join('|')})(?![A-Za-z0-9_-])`,
    );
    for (const text of [body, description]) expect(text).not.toMatch(sigil);
    const references = [...body.matchAll(/\{\{skill:([^}]*)\}\}/g)].map((match) => match[1]);
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) expect(reference).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(body.replace(/\{\{skill:[a-z0-9-]+\}\}/g, '')).not.toContain('{{');
  });

  it('carries the rules of both installed copies into the merged texts', () => {
    // From the Codex copies: the guard, first of the sections, in all four.
    for (const key of PHASE_SKILLS) {
      const headings = bodyOf(key)
        .split('\n')
        .filter((line) => line.startsWith('## '));
      expect(headings[0]).toBe('## Repository boundary guard — run first');
    }
    // From the Claude copies.
    expect(bodyOf('refine-report')).toContain(
      '**Scope check — is this defect a property of a set?**',
    );
    expect(bodyOf('implement-report')).toContain("**Also run the project's formatter check");
    expect(bodyOf('implement-report')).toContain('**Prove every assertion that locks a value.**');
    expect(bodyOf('review-report')).toContain(
      '### 2b) Out-of-scope findings — record them, never file them',
    );
    for (const key of PHASE_SKILLS) expect(bodyOf(key)).toContain('sub-pages');
  });

  it('tells a reviewer to stop, without scoring, when a required check cannot run', () => {
    expect(OUTCOME_KINDS).toContain('needs_owner_decision');
    const body = bodyOf('review-report');
    const rule = section(body, "### 2c) A required check that cannot run — stop, don't score");
    expect(rule).toContain('**not a finding about the code**');
    expect(rule).toContain('**Do not score the review**');
    expect(rule).toContain("**Leave the report's Status badge unchanged** (`In Review`)");
    expect(rule).toContain('Do not send the report to rework');
    expect(rule).toContain('**Report what access is missing**');
    expect(rule).toContain('the outcome is `needs_owner_decision`');
    // The rule is read before the score is made.
    expect(body.indexOf('### 2c)')).toBeLessThan(body.indexOf('### 3) Score confidence'));
    expect(section(body, '## Guardrails')).toContain(
      '**A check that cannot run is not a finding.**',
    );
  });

  it('tells the rework agent to stop when no review note asks for a code change', () => {
    const body = bodyOf('address-report-review');
    const rule = section(body, '### 1b) When no note asks for a code change — stop');
    expect(rule).toContain('**Do not hand the report back for re-review.**');
    expect(rule).toContain('Leave the Status badge unchanged (`In progress`)');
    expect(rule).toContain('say that no review note asks for a code change');
    expect(rule).toContain('the outcome is `needs_owner_decision`');
    // The rule is read before any note is addressed.
    expect(body.indexOf('### 1b)')).toBeLessThan(
      body.indexOf('### 2) Address each review note by its kind'),
    );
    expect(section(body, '## Guardrails')).toContain('**No code change asked for, no re-review.**');
  });

  it('has the reviewer answer each acceptance criterion apart from the score (#M9.4·1)', () => {
    const body = bodyOf('review-report');
    const rule = section(body, '### 2e) Acceptance criteria — one by one');
    for (const verdict of ['`met`', '`partly-met`', '`not-met`']) expect(rule).toContain(verdict);
    expect(rule).toContain(
      'Quote each criterion as the report words it, and name the evidence beside it.',
    );
    expect(rule).toContain('anything in the change the report did not ask for');
    // One verdict per checkbox, in the report's order: N criteria, N lines.
    expect(rule).toContain(
      "For each checkbox under **Acceptance criteria**, in the report's order, give one verdict:",
    );
    expect(rule).toContain('(one `li.criterion` with `data-verdict` per criterion)');
    expect(rule).toContain('`ul.review-unrequested` (empty when there is nothing)');
    expect(section(body, '### 3) Score confidence')).toContain(
      'The criteria of §2e are not an input to it',
    );
    // Goal alignment is scored apart from the criteria, or the criteria would be back in the score.
    expect(section(body, '### 3) Score confidence')).toContain(
      'goal alignment apart from the criteria, that is, staying inside scope',
    );
    expect(body.indexOf('### 2e)')).toBeLessThan(body.indexOf('### 3) Score confidence'));
    expect(section(body, '## Guardrails')).toContain(
      '**Answer every acceptance criterion** (§2e): one `li.criterion` per checkbox of the report',
    );
    // Every verdict callout template carries both lists, and the parser reads what they write.
    const templates = [
      ...body.matchAll(/<div class="callout callout--(?:good|bad)">[\s\S]*?\n\s*<\/div>/g),
    ].map((match) => match[0]);
    expect(templates).toHaveLength(4);
    for (const template of templates) {
      const [round] = extractReviewRounds(template);
      // A pass shows only criteria met (M9.4·2); a rework callout shows one not met.
      expect(round!.criteria!.map((criterion) => criterion.verdict)).toEqual(
        template.includes('callout--good') ? ['met', 'met'] : ['met', 'not-met'],
      );
      expect(round!.unrequested).toHaveLength(1);
      // The heading keeps its form: round counting and the gate read it as before.
      expect(round!.rawHeading).toMatch(/^Review YYYY-MM-DD — confidence NN/);
    }
  });

  it('promotes only at the threshold with every criterion met (#M9.4·2)', () => {
    const body = bodyOf('review-report');
    const score = section(body, '### 3) Score confidence');
    expect(score).toContain(
      '- `>= 90` **and** every criterion of §2e `met` → pass (transition flow).',
    );
    expect(score).toContain(
      '- Anything else — `< 90`, or any criterion `partly-met` or `not-met` — → rework flow.',
    );
    expect(score).toContain(
      'Baymax refuses a QA badge with a criterion not met (`REVIEW_GATE_FAILED`)',
    );
    expect(section(body, '## Guardrails')).toContain(
      '**Never promote to QA below the 90 threshold, or with a criterion not met.**',
    );
    // The flow headings say the same rule as §3.
    expect(body).toContain('### 5) Rework flow (confidence < 90, or a criterion not met)');
    expect(body).toContain('### 6) Transition flow (confidence >= 90 and every criterion met)');
    expect(body).not.toContain('### 6) Transition flow (confidence >= 90)\n');
  });

  it('has the reviewer run the documented live check and report the level (#M9.3·2)', () => {
    const body = bodyOf('review-report');
    const rule = section(body, '### 2d) Live check — run the product, not only its tests');
    expect(rule).toContain('`npm run build && npm run live-check`');
    expect(rule).toContain('The verification level is `live`.');
    expect(rule).toContain(
      'It **failed** → a **blocker**: a `review-note--blocker` under General comments that quotes the failed step',
    );
    expect(rule).toContain(
      'that is §2c: stop without scoring. The verification level is `could-not-run`.',
    );
    expect(rule).toContain(
      '**The project documents none** → review as before. The verification level is `ci-only`.',
    );
    expect(rule).toContain('The level never raises the confidence');
    expect(rule).toContain('put the level in its `verification` field');
    // Read after §2c's stop rule and before the score.
    expect(body.indexOf('### 2c)')).toBeLessThan(body.indexOf('### 2d)'));
    expect(body.indexOf('### 2d)')).toBeLessThan(body.indexOf('### 3) Score confidence'));
    expect(section(body, '## Guardrails')).toContain('**Run the documented live check** (§2d)');
  });

  it('limits rework to the review notes that ask for a change (#M9.1·2)', () => {
    const body = bodyOf('address-report-review');
    const rule = section(body, '### 2) Address each review note by its kind');
    // The four kinds of note, each with what rework does with it.
    expect(rule).toContain(
      '| **Blocker** | `review-note--blocker` | Fix it, or reply with a specific technical rebuttal. Never leave it silent. |',
    );
    expect(rule).toContain(
      "| **Nit or neutral question** | `review-note--nit`, or the base `review-note` when its text does not start with `FINDING:` | Reply. Change code only when the change is inside the report's scope. |",
    );
    expect(rule).toContain(
      '| **Finding** | text starts with `FINDING:` | **Never implemented in rework.** It stays in the writeup exactly as written, for the owner to decide on; neither edit nor answer it. |',
    );
    // A valid nit or question outside the report's scope gets a reply, not a change.
    expect(rule).toContain(
      "for a nit or a question, only when the change is inside the report's scope; otherwise reply without a change",
    );
    expect(rule).toContain('| **Praise** | `review-note--praise` | No reply, no change. |');
    // A finding or praise never counts as asking for a change, so it cannot keep §1b's stop away.
    expect(section(body, '### 1b) When no note asks for a code change — stop')).toContain(
      'A `FINDING:` note and a `review-note--praise` never count as asking for a change',
    );
    // "No note can go silent" now covers only the notes that need an answer.
    const guardrails = section(body, '## Guardrails');
    expect(body).not.toContain('No note can go silent');
    expect(guardrails).toContain('No blocker can go silent');
    expect(guardrails).toContain('**Never implement a `FINDING:` note in rework.**');
  });
});
