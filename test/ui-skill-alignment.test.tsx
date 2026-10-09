// @vitest-environment happy-dom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  alignAgentOfHarness,
  stageStanding,
  type AgentAlignmentView,
} from '../ui/src/components/SkillAlignment.js';
import { requestServerStart } from '../ui/src/serverRunState.js';
import {
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
  type FakeDaemon,
} from './helpers/fakeDaemon.js';

const stage = (harness: string, skill: string) => ({ harness, model: 'm', skill });

/** Refine and rework on Claude, implement and review on Codex: each with its phase's built-in. */
const STANDARD = {
  id: 'standard',
  name: 'Standard Drain',
  isDefault: true,
  refine: stage('claude', 'refine-report'),
  implement: stage('codex', 'implement-report'),
  review: stage('codex', 'review-report'),
  rework: stage('claude-code', 'address-report-review'),
};
const LOCAL = {
  id: 'local',
  name: 'Economy Local',
  isDefault: false,
  refine: stage('opencode', 'refine-report'),
  implement: stage('opencode', 'implement-report'),
  review: stage('homelab', 'review-report'),
  rework: stage('opencode', 'address-report-review'),
};

function daemonWithSkills(overrides: Partial<FakeDaemon> = {}): FakeDaemon {
  return installFakeDaemon({
    skills: [
      { key: 'refine-report', name: 'refine-report', isBuiltin: true },
      { key: 'review-report', name: 'review-report', isBuiltin: true },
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
    },
    pipelines: [STANDARD, LOCAL],
    ...overrides,
  });
}

const textOf = (testId: string) => screen.getByTestId(testId).textContent;
/** The words of a list of standings, one entry for each agent. */
const standingsOf = (testId: string) =>
  Array.from(screen.getByTestId(testId).querySelectorAll('li')).map((item) => item.textContent);
const applies = (daemon: FakeDaemon) =>
  daemon.calls.filter((call) => call === 'POST /api/skill-alignment/apply').length;

async function openSkill(daemon: FakeDaemon, key: string) {
  await renderLiveApp(daemon, { initialTab: 'skills' });
  fireEvent.click(await screen.findByTestId(`skill-open-${key}`));
  await screen.findByTestId('skill-form');
  await screen.findByTestId('skill-standing-claude');
}

describe('skill alignment in the cockpit (#M8.6·2)', () => {
  afterEach(() => {
    resetFakeDaemon();
  });

  describe('the rule the cockpit shares with the daemon', () => {
    it('reads the folder of Claude or Codex for a harness, and none for any other', () => {
      expect(alignAgentOfHarness('claude')).toBe('claude');
      expect(alignAgentOfHarness('Claude-Code')).toBe('claude');
      expect(alignAgentOfHarness('codex')).toBe('codex');
      expect(alignAgentOfHarness('opencode')).toBeNull();
      expect(alignAgentOfHarness('homelab')).toBeNull();
    });

    it('says not checked for a stage Baymax writes no skill for, whatever the preview holds', () => {
      const agents: AgentAlignmentView[] = [
        {
          agent: 'codex',
          supported: true,
          files: [],
          skills: [
            { key: 'review-report', status: 'differs', registryVersion: 2, installedVersion: 1 },
          ],
        },
      ];
      expect(stageStanding(agents, 'codex', 'review-report')).toBe('differs');
      expect(stageStanding(agents, 'opencode', 'review-report')).toBe('not checked');
      expect(stageStanding(null, 'homelab', 'review-report')).toBe('not checked');
      // Not read yet, or a skill the preview does not hold: nothing is claimed.
      expect(stageStanding(undefined, 'codex', 'review-report')).toBeNull();
      expect(stageStanding(agents, 'claude', 'review-report')).toBeNull();
      expect(stageStanding(agents, 'codex', 'refine-report')).toBeNull();
    });
  });

  describe('the Skills tab', () => {
    it('shows, for each skill, how its copy stands for each agent', async () => {
      const daemon = daemonWithSkills({
        alignment: {
          claude: { 'review-report': { status: 'missing' } },
          codex: {
            'review-report': { status: 'differs', installedVersion: null },
            'refine-report': { status: 'refused', reason: 'a symbolic link' },
          },
        },
      });
      await renderLiveApp(daemon, { initialTab: 'skills' });
      await screen.findByTestId('skill-alignment-review-report');
      expect(standingsOf('skill-alignment-review-report')).toEqual([
        'Claude: missing',
        'Codex: differs',
        'OpenCode: not supported',
        'Home-lab: not supported',
      ]);
      expect(standingsOf('skill-alignment-refine-report')).toEqual([
        'Claude: aligned',
        'Codex: refused',
        'OpenCode: not supported',
        'Home-lab: not supported',
      ]);
      expect(screen.queryByTestId('skills-alignment-unread')).toBeNull();
    });

    it('still lists the skills when the agents’ folders cannot be read, and says so', async () => {
      const daemon = daemonWithSkills({ alignment: null });
      await renderLiveApp(daemon, { initialTab: 'skills' });
      await screen.findByTestId('skills-alignment-unread');
      expect(screen.getByTestId('skill-card-review-report')).toBeTruthy();
      expect(screen.queryByTestId('skill-alignment-review-report')).toBeNull();
    });

    it('offers Align only for a copy that is missing or differs, and says why a copy differs', async () => {
      const daemon = daemonWithSkills({
        alignment: {
          claude: { 'review-report': { status: 'differs', installedVersion: null } },
          codex: { 'review-report': { status: 'refused', reason: '/home/x is a symbolic link' } },
        },
      });
      await openSkill(daemon, 'review-report');
      expect(textOf('skill-standing-claude')).toBe(
        'Claude: differs — the installed copy was not written by Baymax, or was copied from another skill Align',
      );
      expect(textOf('skill-standing-codex')).toBe('Codex: refused — /home/x is a symbolic link');
      expect(textOf('skill-standing-opencode')).toBe(
        'OpenCode: not supported — Nothing is written for opencode',
      );
      expect(screen.getByTestId('skill-align-claude')).toBeTruthy();
      expect(screen.queryByTestId('skill-align-codex')).toBeNull();
      expect(screen.queryByTestId('skill-align-opencode')).toBeNull();
    });

    it('offers no Align for a copy that is aligned', async () => {
      await openSkill(daemonWithSkills(), 'review-report');
      expect(textOf('skill-standing-claude')).toBe('Claude: aligned');
      expect(textOf('skill-standing-codex')).toBe('Codex: aligned');
      expect(screen.queryByTestId('skill-align-claude')).toBeNull();
    });

    it('shows the diff before it writes, writes on the owner’s word, and then shows the copy as aligned', async () => {
      const daemon = daemonWithSkills({
        alignment: {
          codex: {
            'review-report': {
              status: 'differs',
              installedVersion: 1,
              diff: [
                { kind: 'same', text: '# Review a report' },
                { kind: 'removed', text: 'A line the owner added by hand.' },
              ],
            },
          },
        },
      });
      await openSkill(daemon, 'review-report');
      expect(textOf('skill-standing-codex')).toBe(
        'Codex: differs — the installed copy of version 1 was changed by hand Align',
      );
      fireEvent.click(screen.getByTestId('skill-align-codex'));
      const preview = await screen.findByTestId('skill-align-preview');
      // The preview was read for that agent and that skill, and nothing is written yet.
      expect(daemon.calls).toContain('GET /api/skill-alignment?key=review-report&agent=codex');
      expect(within(preview).getByRole('heading').textContent).toBe(
        'Align for Codex: version 1 as it is stored',
      );
      expect(
        Array.from(screen.getByTestId('skill-align-diff').querySelectorAll('span')).map((line) => [
          line.getAttribute('data-kind'),
          line.textContent,
        ]),
      ).toEqual([
        ['same', '  # Review a report\n'],
        ['removed', '- A line the owner added by hand.\n'],
      ]);
      expect(preview.textContent).toContain('/home/.codex/skills/review-report/SKILL.md');
      expect(applies(daemon)).toBe(0);

      fireEvent.click(screen.getByTestId('skill-align-confirm'));
      await waitFor(() => expect(textOf('skill-standing-codex')).toBe('Codex: aligned'));
      expect(daemon.bodies['POST /api/skill-alignment/apply']).toEqual([
        { agents: ['codex'], keys: ['review-report'] },
      ]);
      expect(textOf('skill-align-notice')).toBe(
        'Written for Codex. The file that was replaced is copied in /home/.baymax/skill-backups/20261009T120000Z.',
      );
      expect(screen.queryByTestId('skill-align-preview')).toBeNull();
      // The list below the page is read again too.
      await waitFor(() =>
        expect(standingsOf('skill-alignment-review-report')[1]).toBe('Codex: aligned'),
      );
    });

    it('shows the text of a copy that is missing before it creates it', async () => {
      const daemon = daemonWithSkills({
        alignment: {
          claude: {
            'review-report': { status: 'missing', rendered: '---\nname: review-report\n---\n' },
          },
        },
      });
      await openSkill(daemon, 'review-report');
      fireEvent.click(screen.getByTestId('skill-align-claude'));
      await screen.findByTestId('skill-align-preview');
      expect(textOf('skill-align-rendered')).toBe('---\nname: review-report\n---\n');
      fireEvent.click(screen.getByTestId('skill-align-confirm'));
      await waitFor(() => expect(textOf('skill-standing-claude')).toBe('Claude: aligned'));
      // Nothing was replaced, so no backup is named.
      expect(textOf('skill-align-notice')).toBe('Written for Claude.');
    });

    it('writes nothing when the owner cancels', async () => {
      const daemon = daemonWithSkills({
        alignment: { claude: { 'review-report': { status: 'missing', rendered: 'text' } } },
      });
      await openSkill(daemon, 'review-report');
      fireEvent.click(screen.getByTestId('skill-align-claude'));
      await screen.findByTestId('skill-align-preview');
      fireEvent.click(screen.getByTestId('skill-align-cancel'));
      expect(screen.queryByTestId('skill-align-preview')).toBeNull();
      expect(applies(daemon)).toBe(0);
      expect(textOf('skill-standing-claude')).toBe('Claude: missing Align');
    });

    it('shows the daemon’s message when the apply is refused, and changes nothing', async () => {
      const daemon = daemonWithSkills({
        alignment: { claude: { 'review-report': { status: 'missing', rendered: 'text' } } },
        rejectAlign: {
          status: 409,
          message: 'An agent is running: skills are not written while one is at work.',
        },
      });
      await openSkill(daemon, 'review-report');
      fireEvent.click(screen.getByTestId('skill-align-claude'));
      await screen.findByTestId('skill-align-preview');
      fireEvent.click(screen.getByTestId('skill-align-confirm'));
      expect((await screen.findByTestId('skill-align-error')).textContent).toBe(
        'Align: The daemon answered with an error: An agent is running: skills are not written while one is at work.',
      );
      // The preview stays, to try again; the copy is as it was.
      expect(screen.getByTestId('skill-align-preview')).toBeTruthy();
      expect(textOf('skill-standing-claude')).toBe('Claude: missing Align');
      expect(screen.queryByTestId('skill-align-notice')).toBeNull();
    });

    it('reads the standings again after a save: the copies are behind the new version', async () => {
      const daemon = daemonWithSkills();
      await openSkill(daemon, 'review-report');
      expect(textOf('skill-standing-claude')).toBe('Claude: aligned');
      fireEvent.change(screen.getByTestId('skill-description'), {
        target: { value: 'Reviews a report strictly.' },
      });
      fireEvent.click(screen.getByTestId('skill-save'));
      await waitFor(() =>
        expect(textOf('skill-standing-claude')).toBe(
          'Claude: differs — version 1 is installed, version 2 is stored Align',
        ),
      );
      await waitFor(() =>
        expect(standingsOf('skill-alignment-review-report').slice(0, 2)).toEqual([
          'Claude: differs',
          'Codex: differs',
        ]),
      );
    });

    it('closes an open preview when a new version is saved: its lines were read for the version before', async () => {
      const daemon = daemonWithSkills({
        alignment: {
          codex: { 'review-report': { status: 'missing', rendered: 'version 1 text' } },
        },
      });
      await openSkill(daemon, 'review-report');
      fireEvent.click(screen.getByTestId('skill-align-codex'));
      await screen.findByTestId('skill-align-preview');
      fireEvent.change(screen.getByTestId('skill-description'), {
        target: { value: 'Reviews a report strictly.' },
      });
      fireEvent.click(screen.getByTestId('skill-save'));
      await waitFor(() => expect(textOf('skill-page-meta')).toContain('version 2'));
      await waitFor(() => expect(screen.queryByTestId('skill-align-preview')).toBeNull());
      expect(applies(daemon)).toBe(0);
      // Asked for again, the preview is read again.
      const reads = () =>
        daemon.calls.filter(
          (call) => call === 'GET /api/skill-alignment?key=review-report&agent=codex',
        ).length;
      expect(reads()).toBe(1);
      fireEvent.click(screen.getByTestId('skill-align-codex'));
      expect(
        within(await screen.findByTestId('skill-align-preview')).getByRole('heading').textContent,
      ).toBe('Align for Codex: version 2 as it is stored');
      expect(reads()).toBe(2);
    });

    it('says that the installed copies cannot be read, and reads them on a retry', async () => {
      const daemon = daemonWithSkills({ alignment: null });
      await renderLiveApp(daemon, { initialTab: 'skills' });
      fireEvent.click(await screen.findByTestId('skill-open-review-report'));
      expect((await screen.findByTestId('skill-alignment-error')).textContent).toContain(
        'The daemon answered with an error: the agents’ folders could not be read',
      );
      daemon.alignment = {};
      fireEvent.click(screen.getByTestId('skill-alignment-retry'));
      await screen.findByTestId('skill-standing-claude');
      expect(screen.queryByTestId('skill-alignment-error')).toBeNull();
    });
  });

  describe('the pipeline list', () => {
    it('shows each stage’s skill status, and not checked for a stage on OpenCode or home-lab', async () => {
      const daemon = daemonWithSkills({
        skills: [
          { key: 'refine-report', name: 'refine-report' },
          { key: 'implement-report', name: 'implement-report' },
          { key: 'review-report', name: 'review-report' },
          { key: 'address-report-review', name: 'address-report-review' },
        ],
        alignment: {
          codex: { 'review-report': { status: 'differs', installedVersion: 1 } },
          claude: { 'address-report-review': { status: 'missing' } },
        },
      });
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      await screen.findByTestId('pipeline-stage-skill-standard-refine');
      const standing = (id: string, phase: string) =>
        textOf(`pipeline-stage-skill-${id}-${phase}`)!.trim();
      expect(standing('standard', 'refine')).toBe('(aligned)');
      expect(standing('standard', 'implement')).toBe('(aligned)');
      expect(standing('standard', 'review')).toBe('(differs)');
      // `claude-code` is Claude: the rework stage reads Claude's folder.
      expect(standing('standard', 'rework')).toBe('(missing)');
      for (const phase of ['refine', 'implement', 'review', 'rework']) {
        expect(standing('local', phase)).toBe('(not checked)');
      }
      expect(textOf('pipeline-stage-standard-review')).toBe(
        'review: codex · m · skill: review-report (differs)',
      );
    });

    it('shows the skill alone when the agents’ folders cannot be read, and still says not checked', async () => {
      const daemon = daemonWithSkills({ alignment: null });
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      await screen.findByTestId('pipeline-stage-skill-local-refine');
      expect(textOf('pipeline-stage-standard-review')).toBe(
        'review: codex · m · skill: review-report',
      );
      expect(textOf('pipeline-stage-local-review')).toBe(
        'review: homelab · m · skill: review-report (not checked)',
      );
    });
  });

  describe('a refused start', () => {
    const REFUSAL =
      'Skill preflight failed: review runs review-report on codex: the installed copy differs from the stored skill; refine runs refine-report on claude: the installed copy is missing. Align the skill in the Skills tab, then try again.';
    const refusing = () =>
      daemonWithSkills({
        items: stagedItems(1),
        alignment: {
          codex: { 'review-report': { status: 'differs', installedVersion: null } },
          claude: { 'refine-report': { status: 'missing' } },
        },
        startRefusal: {
          message: REFUSAL,
          skills: [
            { phase: 'review', skill: 'review-report', agent: 'codex', status: 'differs' },
            { phase: 'refine', skill: 'refine-report', agent: 'claude', status: 'missing' },
            { phase: 'rework', skill: 'refine-report', agent: 'claude', status: 'missing' },
          ],
        },
      });

    it('reads the skills the daemon lists, each once, and none from an answer without a list', async () => {
      refusing();
      expect(await requestServerStart('p1', fetch)).toEqual({
        ok: false,
        message: REFUSAL,
        skills: ['review-report', 'refine-report'],
      });
      installFakeDaemon({ startRefusal: { message: 'Queue preflight failed: dirty tree' } });
      expect(await requestServerStart('p1', fetch)).toEqual({
        ok: false,
        message: 'Queue preflight failed: dirty tree',
      });
      // A skill the registry does not hold has no page to open: it gets no link.
      installFakeDaemon({
        startRefusal: {
          message: 'Skill preflight failed: review runs gone on codex',
          skills: [
            { phase: 'review', skill: 'gone', agent: 'codex', status: 'unknown' },
            { phase: 'refine', skill: 'refine-report', agent: 'claude', status: 'missing' },
          ],
        },
      });
      expect(await requestServerStart('p1', fetch)).toEqual({
        ok: false,
        message: 'Skill preflight failed: review runs gone on codex',
        skills: ['refine-report'],
      });
    });

    it('names each skill with a link that opens it in the Skills tab', async () => {
      const daemon = refusing();
      await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(screen.getAllByText('Staged Task 1').length).toBeGreaterThan(0));
      fireEvent.click(screen.getByTestId('queue-start-btn'));
      const alert = await screen.findByTestId('queue-error');
      expect(alert.textContent).toBe(
        `Queue: ${REFUSAL} Open review-report in Skills Open refine-report in Skills`,
      );
      expect(daemon.run.state).toBe('idle');

      fireEvent.click(screen.getByTestId('queue-error-skill-review-report'));
      expect((await screen.findByTestId('skill-page-title')).textContent).toBe('review-report');
      expect(screen.getByTestId('view-skills')).toBeTruthy();
      // The page it opens is where the copy is aligned.
      expect(await screen.findByTestId('skill-align-codex')).toBeTruthy();
    });

    it('opens the skill once: a later visit to the Skills tab shows the list alone', async () => {
      const daemon = refusing();
      await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(screen.getAllByText('Staged Task 1').length).toBeGreaterThan(0));
      fireEvent.click(screen.getByTestId('queue-start-btn'));
      fireEvent.click(await screen.findByTestId('queue-error-skill-review-report'));
      await screen.findByTestId('skill-page-title');
      fireEvent.click(screen.getByTestId('skill-close'));
      await waitFor(() => expect(screen.queryByTestId('skill-page')).toBeNull());

      const skillReads = () =>
        daemon.calls.filter((call) => call === 'GET /api/skills/review-report').length;
      expect(skillReads()).toBe(1);
      for (let visit = 0; visit < 2; visit += 1) {
        fireEvent.click(screen.getByTestId('nav-tab-queue'));
        await screen.findByTestId('queue-start-btn');
        fireEvent.click(screen.getByTestId('nav-tab-skills'));
        await screen.findByTestId('skill-alignment-review-report');
        expect(screen.queryByTestId('skill-page')).toBeNull();
      }
      expect(skillReads()).toBe(1);

      // Pressed again, the button opens the skill again.
      fireEvent.click(screen.getByTestId('nav-tab-queue'));
      fireEvent.click(await screen.findByTestId('queue-error-skill-review-report'));
      expect((await screen.findByTestId('skill-page-title')).textContent).toBe('review-report');
    });

    it('shows a start refused for another reason without a link', async () => {
      const daemon = daemonWithSkills({
        items: stagedItems(1),
        startRefusal: {
          message: 'Queue preflight failed: Git working tree has uncommitted changes',
        },
      });
      await renderLiveApp(daemon, { initialTab: 'queue' });
      await waitFor(() => expect(screen.getAllByText('Staged Task 1').length).toBeGreaterThan(0));
      fireEvent.click(screen.getByTestId('queue-start-btn'));
      expect((await screen.findByTestId('queue-error')).textContent).toBe(
        'Queue: Queue preflight failed: Git working tree has uncommitted changes',
      );
      expect(screen.queryByText(/in Skills$/)).toBeNull();
    });
  });
});
