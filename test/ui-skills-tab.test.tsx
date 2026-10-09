// @vitest-environment happy-dom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NAV_TABS } from '../ui/src/components/Header.js';
import { skillUsage } from '../ui/src/components/SkillListView.js';
import { changedFields, savedAt } from '../ui/src/components/SkillPage.js';
import {
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  type FakeDaemon,
} from './helpers/fakeDaemon.js';

const BODY_1 = '# Review\n\nKeep this.\nOld wording.\nGoes away.\nLast line.\n';
const BODY_2 = '# Review\n\nKeep this.\nNew wording.\nLast line.\nBrand new.\n';

const stage = (skill: string) => ({ harness: 'claude', model: 'claude-opus-5-5', skill });
const STANDARD = {
  id: 'standard',
  name: 'Standard Drain',
  isDefault: true,
  refine: stage('refine-report'),
  implement: stage('implement-report'),
  review: stage('review-report'),
  rework: stage('address-report-review'),
};
const CHECKED = {
  id: 'checked',
  name: 'Checked',
  isDefault: false,
  refine: stage('refine-report'),
  implement: stage('implement-report'),
  review: stage('strict-review'),
  rework: stage('strict-review'),
};
const RETIRED = {
  id: 'retired',
  name: 'Retired',
  isDefault: false,
  archivedAt: '2026-09-30 10:00:00',
  refine: stage('refine-report'),
  implement: stage('implement-report'),
  review: stage('strict-review'),
  rework: stage('address-report-review'),
};

/** A daemon with three stored skills: a built-in, one with two versions, and one nothing uses. */
function daemonWithSkills(overrides: Partial<FakeDaemon> = {}): FakeDaemon {
  return installFakeDaemon({
    skills: [
      { key: 'review-report', name: 'review-report', isBuiltin: true },
      { key: 'strict-review', name: 'Strict review' },
      { key: 'spare', name: 'Spare' },
    ],
    skillVersions: {
      'review-report': [
        {
          version: 1,
          name: 'review-report',
          description: 'Reviews a report.',
          body: '# Review a report\n',
          createdAt: '2026-10-06 09:15:00',
        },
      ],
      'strict-review': [
        {
          version: 1,
          name: 'Strict',
          description: 'Reviews strictly.',
          body: BODY_1,
          createdAt: '2026-10-07 10:00:00',
        },
        {
          version: 2,
          name: 'Strict review',
          description: 'Reviews strictly.',
          body: BODY_2,
          createdAt: '2026-10-07T11:30:45.000Z',
        },
      ],
      spare: [
        {
          version: 1,
          name: 'Spare',
          description: 'Used by nothing.',
          body: '# Spare\n',
          createdAt: '2026-10-07 12:00:00',
        },
      ],
    },
    pipelines: [STANDARD, CHECKED, RETIRED],
    ...overrides,
  });
}

const type = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
const valueOf = (testId: string) =>
  (screen.getByTestId(testId) as HTMLInputElement | HTMLTextAreaElement).value;
const textOf = (testId: string) => screen.getByTestId(testId).textContent;
const usageOf = (key: string) =>
  Array.from(screen.getByTestId(`skill-usage-${key}`).querySelectorAll('li')).map(
    (item) => item.textContent,
  );

/** Shows the Skills tab and opens one skill's page. */
async function openSkill(daemon: FakeDaemon, key: string) {
  await renderLiveApp(daemon, { initialTab: 'skills' });
  fireEvent.click(await screen.findByTestId(`skill-open-${key}`));
  await screen.findByTestId('skill-form');
}

/** The lines of the comparison on screen, each as its kind and its text. */
const comparedLines = () =>
  Array.from(screen.getByTestId('skill-diff').querySelectorAll('span')).map((line) => [
    line.getAttribute('data-kind'),
    line.textContent,
  ]);

describe('Skills tab (#M8.5·3)', () => {
  afterEach(() => {
    resetFakeDaemon();
  });

  describe('helpers', () => {
    it('lists, for each skill, every stage that names it: all four phases, in pipeline order', () => {
      const all = { id: 'one', name: 'One' };
      const usage = skillUsage([
        {
          ...all,
          refine: stage('x'),
          implement: stage('x'),
          review: stage('x'),
          rework: stage('x'),
        },
        { ...RETIRED, review: stage('x') },
      ]);
      expect(usage.x).toEqual([
        { pipelineId: 'one', pipeline: 'One', phase: 'refine', archived: false },
        { pipelineId: 'one', pipeline: 'One', phase: 'implement', archived: false },
        { pipelineId: 'one', pipeline: 'One', phase: 'review', archived: false },
        { pipelineId: 'one', pipeline: 'One', phase: 'rework', archived: false },
        { pipelineId: 'retired', pipeline: 'Retired', phase: 'review', archived: true },
      ]);
      expect(usage['refine-report']).toEqual([
        { pipelineId: 'retired', pipeline: 'Retired', phase: 'refine', archived: true },
      ]);
      expect(usage['nothing-names-this']).toBeUndefined();
      // A stage without a skill, or a pipeline without a stage, is no use of anything.
      expect(skillUsage([{ id: 'bare', name: 'Bare', review: {} }])).toEqual({});
    });

    it('shows a stored time to the minute, as UTC', () => {
      expect(savedAt('2026-10-07 10:00:59')).toBe('2026-10-07 10:00 UTC');
      expect(savedAt('2026-10-07T11:30:45.000Z')).toBe('2026-10-07 11:30 UTC');
      expect(savedAt('some other text')).toBe('some other text');
    });

    it('sends only the fields of a form that differ from the saved skill', () => {
      const saved = { name: 'Strict', description: 'Reviews strictly.', body: 'a\n' };
      expect(changedFields(saved, saved)).toEqual({});
      // Spaces around a name or a description are not a change; in a body they are.
      expect(
        changedFields(saved, { ...saved, name: ' Strict ', description: saved.description }),
      ).toEqual({});
      expect(changedFields(saved, { ...saved, body: 'a\n\n' })).toEqual({ body: 'a\n\n' });
      expect(changedFields(saved, { ...saved, name: 'Stricter ' })).toEqual({ name: 'Stricter' });
      expect(changedFields(saved, { name: 'N', description: 'D', body: 'B' })).toEqual({
        name: 'N',
        description: 'D',
        body: 'B',
      });
    });
  });

  describe('the tab and its list', () => {
    it('stands between Pipelines and Costs', async () => {
      expect(NAV_TABS.map((tab) => tab.id)).toEqual([
        'cockpit',
        'queue',
        'pipelines',
        'skills',
        'costs',
        'settings',
      ]);
      const daemon = daemonWithSkills();
      await renderLiveApp(daemon);
      expect(screen.queryByTestId('view-skills')).toBeNull();
      fireEvent.click(screen.getByTestId('nav-tab-skills'));
      expect(screen.getByTestId('nav-tab-skills').textContent).toBe('Skills');
      expect(screen.getByTestId('view-skills').getAttribute('aria-labelledby')).toBe('tab-skills');
      await screen.findByTestId('skill-card-strict-review');
    });

    it('lists every stored skill with its version, its last change and where it is used', async () => {
      const daemon = daemonWithSkills();
      await renderLiveApp(daemon, { initialTab: 'skills' });
      const strict = await screen.findByTestId('skill-card-strict-review');
      expect(within(strict).getByRole('heading').textContent).toBe('Strict review');
      expect(textOf('skill-key-strict-review')).toBe('strict-review');
      expect(within(strict).getByText('Reviews strictly.')).toBeTruthy();
      expect(textOf('skill-version-strict-review')).toBe(
        'version 2 · last change 2026-10-07 11:30 UTC',
      );
      // One entry for each stage that names it; an archived pipeline is marked.
      expect(usageOf('strict-review')).toEqual([
        'Checked · review',
        'Checked · rework',
        'Retired · review · archived',
      ]);

      expect(textOf('skill-key-review-report')).toBe('review-report Built-in');
      expect(textOf('skill-version-review-report')).toBe(
        'version 1 · last change 2026-10-06 09:15 UTC',
      );
      expect(usageOf('review-report')).toEqual(['Standard Drain · review']);

      expect(textOf('skill-unused-spare')).toBe('Not used by any pipeline.');
      expect(screen.queryByTestId('skill-usage-spare')).toBeNull();
      expect(screen.queryByTestId('skills-empty')).toBeNull();
      expect(screen.queryByTestId('skills-usage-unread')).toBeNull();
      // Skills are global: neither request names a project.
      expect(daemon.calls).toContain('GET /api/skills');
      expect(daemon.calls).toContain('GET /api/pipelines?includeArchived=true');
    });

    it('is the same list after another project is selected', async () => {
      const daemon = daemonWithSkills({
        projects: [
          { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true },
          { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: false },
        ],
      });
      await renderLiveApp(daemon, { initialTab: 'skills' });
      await screen.findByTestId('skill-card-strict-review');
      fireEvent.change(screen.getByTestId('project-selector'), { target: { value: 'p2' } });
      await waitFor(() => expect(daemon.activeProjectId).toBe('p2'));
      expect(screen.getByTestId('view-skills')).toBeTruthy();
      expect(usageOf('strict-review')).toHaveLength(3);
      expect(daemon.calls.filter((call) => call.includes('/api/skills'))).toEqual([
        'GET /api/skills',
      ]);
    });

    it('says so when no skill is stored, and still offers a new one', async () => {
      const daemon = daemonWithSkills({ skills: [], skillVersions: {} });
      await renderLiveApp(daemon, { initialTab: 'skills' });
      expect((await screen.findByTestId('skills-empty')).textContent).toBe('No skills are stored.');
      expect(screen.queryByTestId('skills-error')).toBeNull();
      expect(screen.getByTestId('skill-new')).toBeTruthy();
    });

    it('shows the daemon’s message when the list cannot be read, and reads it on a retry', async () => {
      const daemon = daemonWithSkills({ skills: null });
      await renderLiveApp(daemon, { initialTab: 'skills' });
      const alert = await screen.findByTestId('skills-error');
      expect(alert.textContent).toContain(
        'Skills: The daemon answered with an error: skills could not be read',
      );
      expect(screen.queryByTestId('skills-empty')).toBeNull();

      daemon.skills = [{ key: 'spare', name: 'Spare' }];
      fireEvent.click(screen.getByTestId('skills-retry'));
      await screen.findByTestId('skill-card-spare');
      expect(screen.queryByTestId('skills-error')).toBeNull();
    });

    it('still lists the skills when the pipelines cannot be read, and says the use is unknown', async () => {
      const daemon = daemonWithSkills();
      const answered = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
        url === '/api/pipelines?includeArchived=true'
          ? new Response(JSON.stringify({ error: { message: 'no pipelines' } }), { status: 500 })
          : answered(url, init),
      );
      await renderLiveApp(daemon, { initialTab: 'skills' });
      await screen.findByTestId('skill-card-strict-review');
      expect((await screen.findByTestId('skills-usage-unread')).textContent).toBe(
        'Where the skills are used could not be read: the pipelines did not load.',
      );
      expect(screen.queryByTestId('skill-usage-strict-review')).toBeNull();
      // Unknown is not the same as unused.
      expect(screen.queryByTestId('skill-unused-spare')).toBeNull();
    });
  });

  describe('one skill', () => {
    it('shows the skill with its body, and offers no save while nothing has changed', async () => {
      await openSkill(daemonWithSkills(), 'strict-review');
      expect(textOf('skill-page-title')).toBe('Strict review');
      expect(textOf('skill-page-meta')).toBe(
        'strict-review · version 2 · saved 2026-10-07 11:30 UTC',
      );
      expect(valueOf('skill-name')).toBe('Strict review');
      expect(valueOf('skill-description')).toBe('Reviews strictly.');
      expect(valueOf('skill-body')).toBe(BODY_2);
      expect((screen.getByTestId('skill-save') as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId('skill-close').textContent).toBe('Close');
      // The history is newest first.
      expect(
        Array.from(screen.getByTestId('skill-history').querySelectorAll('li')).map((item) =>
          item.textContent?.trim(),
        ),
      ).toEqual([
        'version 2 · 2026-10-07 11:30 UTC · Strict review · current Edit',
        'version 1 · 2026-10-07 10:00 UTC · Strict Open',
      ]);
    });

    it('puts focus on the heading of what opens, and brings its card to the top of the view', async () => {
      // happy-dom lays nothing out: the test holds that the card is asked into view, and where
      // focus is. Where the card then stands was measured in a browser (see the PR writeup).
      const scrolled: Array<[Element, unknown]> = [];
      Element.prototype.scrollIntoView = function (this: Element, how?: unknown) {
        scrolled.push([this, how]);
      };
      const daemon = daemonWithSkills();
      await renderLiveApp(daemon, { initialTab: 'skills' });
      await screen.findByTestId('skill-card-spare');
      expect(document.activeElement).toBe(document.body);

      // A skill: focus is on its heading from the moment the page is there, and stays there.
      fireEvent.click(screen.getByTestId('skill-open-spare'));
      expect(document.activeElement).toBe(screen.getByTestId('skill-page-title'));
      expect(scrolled).toEqual([[screen.getByTestId('skill-page'), { block: 'start' }]]);
      await screen.findByTestId('skill-form');
      expect(textOf('skill-page-title')).toBe('Spare');
      expect(document.activeElement).toBe(screen.getByTestId('skill-page-title'));
      // The button that opened it is not offered again while its skill is open.
      expect((screen.getByTestId('skill-open-spare') as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByTestId('skill-open-strict-review') as HTMLButtonElement).disabled).toBe(
        false,
      );

      // Another skill: its own page, its own heading.
      fireEvent.click(screen.getByTestId('skill-open-strict-review'));
      await waitFor(() => expect(textOf('skill-page-title')).toBe('Strict review'));
      expect(document.activeElement).toBe(screen.getByTestId('skill-page-title'));
      expect(scrolled).toHaveLength(2);
      expect(scrolled[1]).toEqual([screen.getByTestId('skill-page'), { block: 'start' }]);
      expect((screen.getByTestId('skill-open-spare') as HTMLButtonElement).disabled).toBe(false);

      // The form of a new skill.
      fireEvent.click(screen.getByTestId('skill-new'));
      expect(document.activeElement).toBe(screen.getByTestId('skill-new-title'));
      expect(scrolled).toHaveLength(3);
      expect(scrolled[2]).toEqual([screen.getByTestId('skill-new-form'), { block: 'start' }]);
    });

    it('opens an older version with its own name and description', async () => {
      await openSkill(daemonWithSkills(), 'strict-review');
      fireEvent.click(screen.getByTestId('skill-history-open-1'));
      await screen.findByTestId('skill-version-view');
      // Version 1 was named “Strict”; the skill is “Strict review” now.
      expect(textOf('skill-version-name')).toBe('Name: Strict');
      expect(textOf('skill-version-description')).toBe('Description: Reviews strictly.');
      expect(textOf('skill-version-body')).toBe(BODY_1);
      expect(textOf('skill-page-title')).toBe('Strict review');
    });

    it('takes no typing while a save is on its way', async () => {
      const daemon = daemonWithSkills();
      await openSkill(daemon, 'strict-review');
      const fields = ['skill-name', 'skill-description', 'skill-body'].map(
        (testId) => screen.getByTestId(testId) as HTMLInputElement,
      );
      expect(fields.map((field) => field.readOnly)).toEqual([false, false, false]);
      type('skill-body', `${BODY_2}One more line.\n`);
      daemon.hold('/api/skills/strict-review');
      fireEvent.click(screen.getByTestId('skill-save'));
      await waitFor(() =>
        expect(fields.map((field) => field.readOnly)).toEqual([true, true, true]),
      );
      expect((screen.getByTestId('skill-save') as HTMLButtonElement).disabled).toBe(true);

      daemon.release('/api/skills/strict-review');
      await screen.findByTestId('skill-save-notice');
      expect(fields.map((field) => field.readOnly)).toEqual([false, false, false]);
      expect(valueOf('skill-body')).toBe(`${BODY_2}One more line.\n`);
    });

    it('marks a built-in skill on its page', async () => {
      await openSkill(daemonWithSkills(), 'review-report');
      expect(textOf('skill-page-meta')).toBe(
        'review-report · built-in · version 1 · saved 2026-10-06 09:15 UTC',
      );
      // One version: there is nothing to compare.
      expect(screen.queryByTestId('skill-compare-run')).toBeNull();
    });

    it('saves an edited body as a new version, and keeps the previous one in the history', async () => {
      const daemon = daemonWithSkills();
      await openSkill(daemon, 'strict-review');
      type('skill-body', `${BODY_2}One more line.\n`);
      const save = screen.getByTestId('skill-save') as HTMLButtonElement;
      expect(save.disabled).toBe(false);
      expect(save.textContent).toBe('Save as version 3');
      fireEvent.click(save);

      expect((await screen.findByTestId('skill-save-notice')).textContent).toBe(
        'Saved as version 3.',
      );
      // Only what changed is sent.
      expect(daemon.bodies['PUT /api/skills/strict-review']).toEqual([
        { body: `${BODY_2}One more line.\n` },
      ]);
      expect(textOf('skill-page-meta')).toBe(
        'strict-review · version 3 · saved 2026-10-08 12:04 UTC',
      );
      expect(valueOf('skill-body')).toBe(`${BODY_2}One more line.\n`);
      expect((screen.getByTestId('skill-save') as HTMLButtonElement).disabled).toBe(true);
      expect(textOf('skill-history-3')).toContain('version 3 · 2026-10-08 12:04 UTC');
      expect(textOf('skill-history-3')).toContain('current');
      expect(textOf('skill-history-2')).not.toContain('current');
      // The list shows the new version as well.
      await waitFor(() =>
        expect(textOf('skill-version-strict-review')).toBe(
          'version 3 · last change 2026-10-08 12:04 UTC',
        ),
      );

      // The previous version is still there, with its own text, read only.
      fireEvent.click(screen.getByTestId('skill-history-open-2'));
      const old = await screen.findByTestId('skill-version-view');
      expect(within(old).getByRole('heading').textContent).toBe(
        'Version 2, saved 2026-10-07 11:30 UTC (read only)',
      );
      expect(textOf('skill-version-body')).toBe(BODY_2);
      expect(textOf('skill-version-name')).toBe('Name: Strict review');
      expect(screen.queryByTestId('skill-form')).toBeNull();
      expect(old.querySelector('textarea, input')).toBeNull();

      fireEvent.click(screen.getByTestId('skill-back-to-edit'));
      expect(valueOf('skill-body')).toBe(`${BODY_2}One more line.\n`);
    });

    it.each([
      ['name', 'skill-name', 'Stricter review'],
      ['description', 'skill-description', 'Reviews more strictly.'],
    ])('saves a changed %s alone the same way, as a new version', async (field, testId, value) => {
      const daemon = daemonWithSkills();
      await openSkill(daemon, 'strict-review');
      type(testId, value);
      fireEvent.click(screen.getByTestId('skill-save'));
      await screen.findByTestId('skill-save-notice');
      expect(daemon.bodies['PUT /api/skills/strict-review']).toEqual([{ [field]: value }]);
      expect(textOf('skill-page-meta')).toContain('version 3');
      expect(daemon.skillVersions['strict-review']).toHaveLength(3);
      expect(valueOf(testId)).toBe(value);
      // The body was not sent and is as it was.
      expect(daemon.skillVersions['strict-review']![2]!.body).toBe(BODY_2);
    });

    it('says that the skill cannot be read, and reads it on a retry', async () => {
      const daemon = daemonWithSkills();
      const versions = daemon.skillVersions.spare!;
      delete daemon.skillVersions.spare;
      await renderLiveApp(daemon, { initialTab: 'skills' });
      fireEvent.click(await screen.findByTestId('skill-open-spare'));
      expect((await screen.findByTestId('skill-load-error')).textContent).toBe(
        'Skill “spare”: The daemon answered with an error: No skill with key "spare"',
      );
      expect(screen.queryByTestId('skill-form')).toBeNull();

      daemon.skillVersions.spare = versions;
      fireEvent.click(screen.getByTestId('skill-load-retry'));
      await screen.findByTestId('skill-form');
      expect(valueOf('skill-body')).toBe('# Spare\n');
    });
  });

  describe('two versions compared', () => {
    it('marks the removed and the added lines, and leaves the lines both have unmarked, in order', async () => {
      await openSkill(daemonWithSkills(), 'strict-review');
      // The two newest versions are chosen to begin with.
      expect(valueOf('skill-compare-from')).toBe('1');
      expect(valueOf('skill-compare-to')).toBe('2');
      fireEvent.click(screen.getByTestId('skill-compare-run'));

      const comparison = await screen.findByTestId('skill-compare');
      expect(within(comparison).getByRole('heading').textContent).toBe('Version 1 → version 2');
      expect(comparedLines()).toEqual([
        ['same', '  # Review\n'],
        ['same', '  \n'],
        ['same', '  Keep this.\n'],
        ['removed', '- Old wording.\n'],
        ['removed', '- Goes away.\n'],
        ['added', '+ New wording.\n'],
        ['same', '  Last line.\n'],
        ['added', '+ Brand new.\n'],
      ]);
      // The name differs between the two; the description does not.
      expect(textOf('skill-compare-name')).toBe('Name: Strict Strict review');
      expect(screen.getByTestId('skill-compare-name').querySelector('del')!.textContent).toBe(
        'Strict',
      );
      expect(screen.getByTestId('skill-compare-name').querySelector('ins')!.textContent).toBe(
        'Strict review',
      );
      expect(screen.queryByTestId('skill-compare-description')).toBeNull();
      expect(screen.queryByTestId('skill-compare-same')).toBeNull();
    });

    it('compares the older with the newer whichever way round they are chosen', async () => {
      await openSkill(daemonWithSkills(), 'strict-review');
      type('skill-compare-from', '2');
      expect((screen.getByTestId('skill-compare-run') as HTMLButtonElement).disabled).toBe(true);
      type('skill-compare-to', '1');
      fireEvent.click(screen.getByTestId('skill-compare-run'));
      const comparison = await screen.findByTestId('skill-compare');
      expect(within(comparison).getByRole('heading').textContent).toBe('Version 1 → version 2');
      expect(comparedLines()[3]).toEqual(['removed', '- Old wording.\n']);
    });

    it('says so when two versions have the same body', async () => {
      const daemon = daemonWithSkills();
      await openSkill(daemon, 'strict-review');
      type('skill-description', 'Reviews more strictly.');
      fireEvent.click(screen.getByTestId('skill-save'));
      await screen.findByTestId('skill-save-notice');
      // Versions 2 and 3 are chosen now.
      fireEvent.click(screen.getByTestId('skill-compare-run'));
      expect((await screen.findByTestId('skill-compare-same')).textContent).toBe(
        'The two bodies are the same.',
      );
      expect(textOf('skill-compare-description')).toBe(
        'Description: Reviews strictly. Reviews more strictly.',
      );
      expect(comparedLines().every(([kind]) => kind === 'same')).toBe(true);
    });
  });

  describe('a new skill', () => {
    it('creates a skill, which then stands in the list at version 1', async () => {
      const daemon = daemonWithSkills();
      await renderLiveApp(daemon, { initialTab: 'skills' });
      fireEvent.click(await screen.findByTestId('skill-new'));
      type('skill-new-key', 'gentle-rework');
      type('skill-new-name', 'Gentle rework');
      type('skill-new-description', 'Reworks gently.');
      type('skill-new-body', '# Gentle rework\n');
      fireEvent.click(screen.getByTestId('skill-new-create'));

      await screen.findByTestId('skill-form');
      expect(daemon.bodies['POST /api/skills']).toEqual([
        {
          key: 'gentle-rework',
          name: 'Gentle rework',
          description: 'Reworks gently.',
          body: '# Gentle rework\n',
        },
      ]);
      expect(textOf('skill-page-meta')).toContain('gentle-rework · version 1');
      expect(valueOf('skill-body')).toBe('# Gentle rework\n');
      expect(screen.queryByTestId('skill-new-form')).toBeNull();
      const card = await screen.findByTestId('skill-card-gentle-rework');
      expect(within(card).getByRole('heading').textContent).toBe('Gentle rework');
      expect(textOf('skill-version-gentle-rework')).toContain('version 1 ·');
      expect(textOf('skill-unused-gentle-rework')).toBe('Not used by any pipeline.');
    });

    it.each([
      [
        'Not Kebab',
        'The daemon answered with an error: key: Skill key must be kebab-case: lowercase letters, digits and single hyphens',
      ],
      ['spare', 'The daemon answered with an error: A skill with key "spare" already exists'],
    ])('shows the daemon’s message for the key “%s” and keeps the form', async (key, message) => {
      const daemon = daemonWithSkills();
      await renderLiveApp(daemon, { initialTab: 'skills' });
      fireEvent.click(await screen.findByTestId('skill-new'));
      type('skill-new-key', key);
      type('skill-new-name', 'Gentle rework');
      type('skill-new-description', 'Reworks gently.');
      type('skill-new-body', '# Gentle rework\n');
      fireEvent.click(screen.getByTestId('skill-new-create'));

      expect((await screen.findByTestId('skill-new-error')).textContent).toBe(message);
      expect(valueOf('skill-new-key')).toBe(key);
      expect(valueOf('skill-new-name')).toBe('Gentle rework');
      expect(valueOf('skill-new-description')).toBe('Reworks gently.');
      expect(valueOf('skill-new-body')).toBe('# Gentle rework\n');
      expect(Object.keys(daemon.skillVersions)).toHaveLength(3);

      // Corrected, it is created.
      type('skill-new-key', 'gentle-rework');
      fireEvent.click(screen.getByTestId('skill-new-create'));
      await screen.findByTestId('skill-card-gentle-rework');
    });

    it('takes no typing while a create is on its way', async () => {
      const daemon = daemonWithSkills();
      await renderLiveApp(daemon, { initialTab: 'skills' });
      fireEvent.click(await screen.findByTestId('skill-new'));
      type('skill-new-key', 'gentle-rework');
      type('skill-new-name', 'Gentle rework');
      type('skill-new-description', 'Reworks gently.');
      type('skill-new-body', '# Gentle rework\n');
      const fields = [
        'skill-new-key',
        'skill-new-name',
        'skill-new-description',
        'skill-new-body',
      ].map((testId) => screen.getByTestId(testId) as HTMLInputElement);
      expect(fields.map((field) => field.readOnly)).toEqual([false, false, false, false]);
      daemon.hold('/api/skills');
      fireEvent.click(screen.getByTestId('skill-new-create'));
      await waitFor(() =>
        expect(fields.map((field) => field.readOnly)).toEqual([true, true, true, true]),
      );
      daemon.release('/api/skills');
      await screen.findByTestId('skill-form');
      expect(textOf('skill-page-meta')).toContain('gentle-rework · version 1');
    });

    it('offers no way to delete a skill', async () => {
      await openSkill(daemonWithSkills(), 'spare');
      const view = screen.getByTestId('view-skills');
      expect(
        Array.from(view.querySelectorAll('button')).filter((button) =>
          /delete|remove|archive/i.test(button.textContent ?? ''),
        ),
      ).toEqual([]);
    });
  });

  describe('a save that fails', () => {
    const EDITED = `${BODY_2}Edited and not saved yet.\n`;

    it.each([
      [400, 'body: Skill body is limited to 200000 characters'],
      [500, 'Database manager is not initialized'],
    ])('shows the daemon’s message for a %i and keeps the edited text', async (status, message) => {
      const daemon = daemonWithSkills({ rejectSkillWrite: { status, message } });
      await openSkill(daemon, 'strict-review');
      type('skill-name', 'Stricter review');
      type('skill-body', EDITED);
      fireEvent.click(screen.getByTestId('skill-save'));

      const refusal = await screen.findByTestId('skill-save-error');
      expect(refusal.textContent).toBe(`The daemon answered with an error: ${message}`);
      // It stands after the body, next to the buttons, not at the top of a long form.
      expect(
        refusal.compareDocumentPosition(screen.getByTestId('skill-body')) &
          Node.DOCUMENT_POSITION_PRECEDING,
      ).toBeTruthy();
      expect(
        refusal.compareDocumentPosition(screen.getByTestId('skill-save')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(valueOf('skill-body')).toBe(EDITED);
      expect(valueOf('skill-name')).toBe('Stricter review');
      expect(textOf('skill-page-meta')).toContain('version 2');
      expect(screen.queryByTestId('skill-save-notice')).toBeNull();
      expect(daemon.skillVersions['strict-review']).toHaveLength(2);

      // The same form can be saved again once the daemon takes it.
      daemon.rejectSkillWrite = null;
      fireEvent.click(screen.getByTestId('skill-save'));
      await screen.findByTestId('skill-save-notice');
      expect(screen.queryByTestId('skill-save-error')).toBeNull();
      expect(daemon.bodies['PUT /api/skills/strict-review']![1]).toEqual({
        name: 'Stricter review',
        body: EDITED,
      });
      expect(daemon.skillVersions['strict-review']![2]!.body).toBe(EDITED);
    });

    it('says the daemon is unreachable when the request gets no answer, and keeps the edited text', async () => {
      const daemon = daemonWithSkills();
      await openSkill(daemon, 'strict-review');
      type('skill-body', EDITED);
      daemon.down = true;
      fireEvent.click(screen.getByTestId('skill-save'));

      expect((await screen.findByTestId('skill-save-error')).textContent).toBe(
        'The daemon is unreachable: Failed to fetch',
      );
      expect(valueOf('skill-body')).toBe(EDITED);
      expect((screen.getByTestId('skill-save') as HTMLButtonElement).disabled).toBe(false);

      daemon.down = false;
      fireEvent.click(screen.getByTestId('skill-save'));
      expect((await screen.findByTestId('skill-save-notice')).textContent).toBe(
        'Saved as version 3.',
      );
      expect(daemon.skillVersions['strict-review']![2]!.body).toBe(EDITED);
    });
  });

  describe('leaving a changed form', () => {
    const EDITED = `${BODY_2}Not saved.\n`;
    const dialog = () => screen.queryByTestId('skill-discard-dialog');
    /** Opens the skill and changes its body. */
    const edit = async (daemon: FakeDaemon) => {
      await openSkill(daemon, 'strict-review');
      type('skill-body', EDITED);
      expect(screen.getByTestId('skill-close').textContent).toBe('Cancel');
    };

    it.each([
      ['Cancel', () => fireEvent.click(screen.getByTestId('skill-close'))],
      ['opening another skill', () => fireEvent.click(screen.getByTestId('skill-open-spare'))],
      ['starting a new skill', () => fireEvent.click(screen.getByTestId('skill-new'))],
      [
        'opening another version',
        () => fireEvent.click(screen.getByTestId('skill-history-open-1')),
      ],
      ['comparing two versions', () => fireEvent.click(screen.getByTestId('skill-compare-run'))],
      ['choosing another tab', () => fireEvent.click(screen.getByTestId('nav-tab-pipelines'))],
    ])('asks before %s discards it, and keeps every field when told to', async (_way, leave) => {
      const daemon = daemonWithSkills();
      await edit(daemon);
      type('skill-name', 'Stricter review');
      leave();

      expect(dialog()).toBeTruthy();
      expect(within(dialog()!).getByRole('heading').textContent).toBe('Discard the changes?');
      fireEvent.click(screen.getByTestId('skill-discard-keep'));
      expect(dialog()).toBeNull();
      // Nothing happened: the same form, with what was typed.
      expect(screen.getByTestId('view-skills')).toBeTruthy();
      expect(textOf('skill-page-meta')).toContain('strict-review · version 2');
      expect(valueOf('skill-body')).toBe(EDITED);
      expect(valueOf('skill-name')).toBe('Stricter review');
      expect(screen.queryByTestId('skill-version-view')).toBeNull();
      expect(screen.queryByTestId('skill-compare')).toBeNull();
      expect(screen.queryByTestId('skill-new-form')).toBeNull();
      expect(daemon.bodies['PUT /api/skills/strict-review']).toBeUndefined();
    });

    it('keeps the form when the question is closed with Escape', async () => {
      await edit(daemonWithSkills());
      fireEvent.click(screen.getByTestId('skill-open-spare'));
      // Escape reaches a modal dialog as a cancel event.
      fireEvent(dialog()!, new Event('cancel', { cancelable: true }));
      expect(dialog()).toBeNull();
      expect(textOf('skill-page-meta')).toContain('strict-review · version 2');
      expect(valueOf('skill-body')).toBe(EDITED);
      // Still changed: the next way of leaving asks again.
      fireEvent.click(screen.getByTestId('skill-close'));
      expect(dialog()).toBeTruthy();
    });

    it('closes the form on Cancel once the owner discards', async () => {
      await edit(daemonWithSkills());
      fireEvent.click(screen.getByTestId('skill-close'));
      fireEvent.click(screen.getByTestId('skill-discard-confirm'));
      expect(dialog()).toBeNull();
      expect(screen.queryByTestId('skill-page')).toBeNull();
      // Opened again, the skill is as it was saved.
      fireEvent.click(screen.getByTestId('skill-open-strict-review'));
      await screen.findByTestId('skill-form');
      expect(valueOf('skill-body')).toBe(BODY_2);
    });

    it('opens the other skill once the owner discards', async () => {
      await edit(daemonWithSkills());
      fireEvent.click(screen.getByTestId('skill-open-spare'));
      fireEvent.click(screen.getByTestId('skill-discard-confirm'));
      await waitFor(() => expect(textOf('skill-page-meta')).toContain('spare · version 1'));
      expect(valueOf('skill-body')).toBe('# Spare\n');
      // The form of the other skill has no change: it closes without a question.
      fireEvent.click(screen.getByTestId('skill-close'));
      expect(dialog()).toBeNull();
      expect(screen.queryByTestId('skill-page')).toBeNull();
    });

    it('opens the new-skill form once the owner discards, and asks again for what is typed there', async () => {
      await edit(daemonWithSkills());
      fireEvent.click(screen.getByTestId('skill-new'));
      fireEvent.click(screen.getByTestId('skill-discard-confirm'));
      expect(screen.getByTestId('skill-new-form')).toBeTruthy();
      expect(screen.queryByTestId('skill-form')).toBeNull();

      // An empty new form is left without a question; one with text in it is not.
      type('skill-new-name', 'Half typed');
      fireEvent.click(screen.getByTestId('skill-new-cancel'));
      expect(dialog()).toBeTruthy();
      fireEvent.click(screen.getByTestId('skill-discard-keep'));
      expect(valueOf('skill-new-name')).toBe('Half typed');
      type('skill-new-name', '');
      fireEvent.click(screen.getByTestId('skill-new-cancel'));
      expect(dialog()).toBeNull();
      expect(screen.queryByTestId('skill-new-form')).toBeNull();
    });

    it('opens the older version once the owner discards, and the form is back as saved', async () => {
      await edit(daemonWithSkills());
      fireEvent.click(screen.getByTestId('skill-history-open-1'));
      fireEvent.click(screen.getByTestId('skill-discard-confirm'));
      await screen.findByTestId('skill-version-view');
      expect(textOf('skill-version-body')).toBe(BODY_1);
      fireEvent.click(screen.getByTestId('skill-back-to-edit'));
      expect(valueOf('skill-body')).toBe(BODY_2);
      expect((screen.getByTestId('skill-save') as HTMLButtonElement).disabled).toBe(true);
    });

    it('leaves for the other tab once the owner discards', async () => {
      await edit(daemonWithSkills());
      fireEvent.click(screen.getByTestId('nav-tab-pipelines'));
      expect(screen.queryByTestId('view-pipelines')).toBeNull();
      fireEvent.click(screen.getByTestId('skill-discard-confirm'));
      expect(await screen.findByTestId('view-pipelines')).toBeTruthy();
      expect(screen.queryByTestId('view-skills')).toBeNull();
    });

    it('asks before a refused project switch takes the tab away', async () => {
      const daemon = daemonWithSkills({
        projects: [
          { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true },
          { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: false },
        ],
        rejectActivation: 'A queue run is already active',
      });
      await edit(daemon);
      fireEvent.change(screen.getByTestId('project-selector'), { target: { value: 'p2' } });
      await waitFor(() => expect(dialog()).toBeTruthy());
      expect(screen.getByTestId('view-skills')).toBeTruthy();
      fireEvent.click(screen.getByTestId('skill-discard-keep'));
      expect(valueOf('skill-body')).toBe(EDITED);
      expect(screen.queryByTestId('view-settings')).toBeNull();
    });

    it('asks also when the switch was started from another tab and is refused later', async () => {
      const daemon = daemonWithSkills({
        projects: [
          { id: 'p1', name: 'Project One', path: '/repo/p1', isActive: true },
          { id: 'p2', name: 'Project Two', path: '/repo/p2', isActive: false },
        ],
        rejectActivation: 'A queue run is already active',
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      // The daemon is slow to answer the switch; meanwhile the owner goes to Skills and types.
      daemon.hold('/api/projects/p2/activate');
      fireEvent.change(screen.getByTestId('project-selector'), { target: { value: 'p2' } });
      fireEvent.click(screen.getByTestId('nav-tab-skills'));
      fireEvent.click(await screen.findByTestId('skill-open-strict-review'));
      await screen.findByTestId('skill-form');
      type('skill-body', EDITED);

      daemon.release('/api/projects/p2/activate');
      await waitFor(() => expect(dialog()).toBeTruthy());
      expect(screen.getByTestId('view-skills')).toBeTruthy();
      expect(valueOf('skill-body')).toBe(EDITED);
    });

    it('asks nothing when the form has no change', async () => {
      await openSkill(daemonWithSkills(), 'strict-review');
      fireEvent.click(screen.getByTestId('skill-history-open-1'));
      await screen.findByTestId('skill-version-view');
      expect(dialog()).toBeNull();
      fireEvent.click(screen.getByTestId('skill-open-spare'));
      await waitFor(() => expect(textOf('skill-page-meta')).toContain('spare'));
      expect(dialog()).toBeNull();
      fireEvent.click(screen.getByTestId('nav-tab-pipelines'));
      expect(dialog()).toBeNull();
      expect(await screen.findByTestId('view-pipelines')).toBeTruthy();
    });

    it('asks nothing after the change was typed back', async () => {
      await edit(daemonWithSkills());
      type('skill-body', BODY_2);
      fireEvent.click(screen.getByTestId('skill-close'));
      expect(dialog()).toBeNull();
      expect(screen.queryByTestId('skill-page')).toBeNull();
    });

    it('lets the browser ask before the page is closed or reloaded, only while a form has changed', async () => {
      const leavePage = () => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      };
      await openSkill(daemonWithSkills(), 'strict-review');
      expect(leavePage()).toBe(false);
      type('skill-body', EDITED);
      await waitFor(() => expect(leavePage()).toBe(true));
      type('skill-body', BODY_2);
      await waitFor(() => expect(leavePage()).toBe(false));
    });
  });
});
