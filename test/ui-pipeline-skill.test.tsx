// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PHASE_BUILTIN_SKILL,
  PipelineEditor,
  buildPipelineRequest,
  formFromPipeline,
  skillChoices,
  type EditorCatalogHarness,
} from '../ui/src/components/PipelineEditor.js';
import {
  PIPELINE_STAGES,
  type PipelineView,
  type SkillOption,
} from '../ui/src/components/PipelineListView.js';
import { installFakeDaemon, renderLiveApp, resetFakeDaemon } from './helpers/fakeDaemon.js';

const CATALOG: EditorCatalogHarness[] = [
  {
    harness: 'claude',
    efforts: ['low', 'high'],
    models: [{ model: 'claude-opus-5-5', verificationStatus: 'verified' }],
  },
  {
    harness: 'codex',
    efforts: ['low', 'high'],
    models: [{ model: 'gpt-6.1-sol', verificationStatus: 'verified' }],
  },
];
const BUILTINS = [
  'address-report-review',
  'implement-report',
  'refine-report',
  'review-report',
].map((key) => ({ key, name: key }));
const SKILLS: SkillOption[] = [...BUILTINS, { key: 'strict-review', name: 'Strict review' }];
const PIPELINE: PipelineView = {
  id: 'p1',
  name: 'Checked',
  maxReviewRounds: 3,
  refine: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high', skill: 'refine-report' },
  implement: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high', skill: 'implement-report' },
  review: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high', skill: 'strict-review' },
  rework: {
    harness: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
    skill: 'address-report-review',
  },
};

const select = (testId: string) => screen.getByTestId(testId) as HTMLSelectElement;
const options = (testId: string) =>
  Array.from(select(testId).options).map((option) => [option.value, option.textContent]);
const choose = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });

/** Renders the editor and captures the request it sends on save. */
function open(pipeline: PipelineView | undefined, skills: SkillOption[] | null | undefined) {
  const requests: { url: string; method: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        method: init?.method ?? 'GET',
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }),
  );
  const onSaved = vi.fn();
  render(
    <PipelineEditor
      pipeline={pipeline}
      catalog={CATALOG}
      skills={skills}
      onSaved={onSaved}
      onCancel={() => {}}
    />,
  );
  const save = async () => {
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    return requests[requests.length - 1]!;
  };
  return { save, requests };
}

describe('pipeline editor: stage skill (#M8.5·2)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetFakeDaemon();
  });

  describe('helpers', () => {
    it('gives a new pipeline each phase’s built-in skill, and a saved one its own', () => {
      expect(PHASE_BUILTIN_SKILL).toEqual({
        refine: 'refine-report',
        implement: 'implement-report',
        review: 'review-report',
        rework: 'address-report-review',
      });
      const fresh = formFromPipeline();
      for (const stage of PIPELINE_STAGES) {
        expect(fresh.stages[stage].skill).toBe(PHASE_BUILTIN_SKILL[stage]);
      }
      expect(formFromPipeline(PIPELINE).stages.review.skill).toBe('strict-review');
      // A pipeline read from an older daemon has no skill in its stages.
      const older = { ...PIPELINE, review: { harness: 'codex', model: 'gpt-6.1-sol' } };
      expect(formFromPipeline(older).stages.review.skill).toBe('review-report');
    });

    it('offers the stored skills, and the stage’s own when the list lacks it', () => {
      expect(skillChoices(SKILLS, 'strict-review')).toEqual(SKILLS);
      expect(skillChoices(BUILTINS, 'strict-review')).toEqual([
        { key: 'strict-review', name: 'strict-review' },
        ...BUILTINS,
      ]);
      for (const unread of [null, undefined]) {
        expect(skillChoices(unread, 'strict-review')).toEqual([
          { key: 'strict-review', name: 'strict-review' },
        ]);
      }
    });

    it('sends a skill in every stage of a new pipeline, and only a changed one in an edit', () => {
      const fresh = formFromPipeline();
      for (const stage of PIPELINE_STAGES) fresh.stages[stage].model = 'claude-opus-5-5';
      fresh.stages.review.skill = 'strict-review';
      const created = buildPipelineRequest(fresh) as Record<string, { skill: string }>;
      expect(PIPELINE_STAGES.map((stage) => created[stage]!.skill)).toEqual([
        'refine-report',
        'implement-report',
        'strict-review',
        'address-report-review',
      ]);

      const form = formFromPipeline(PIPELINE);
      expect(buildPipelineRequest(form, PIPELINE)).toEqual({});
      form.stages.refine.skill = 'strict-review';
      expect(buildPipelineRequest(form, PIPELINE)).toEqual({ refine: { skill: 'strict-review' } });
      // With another field of the same stage, and with a model change, the skill goes along.
      form.stages.refine.effort = 'low';
      expect(buildPipelineRequest(form, PIPELINE)).toEqual({
        refine: { effort: 'low', skill: 'strict-review' },
      });
      form.stages.review = { ...form.stages.review, harness: 'claude', model: 'claude-opus-5-5' };
      form.stages.review.skill = 'review-report';
      expect(buildPipelineRequest(form, PIPELINE).review).toEqual({
        harness: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        skill: 'review-report',
      });
      // A model change that leaves the skill alone does not send it.
      form.stages.review.skill = 'strict-review';
      expect(buildPipelineRequest(form, PIPELINE).review).toEqual({
        harness: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
      });
    });
  });

  describe('the form', () => {
    it('lists the stored skills for each stage, after the effort, with a saved pipeline’s own chosen', () => {
      open(PIPELINE, SKILLS);
      for (const stage of PIPELINE_STAGES) {
        expect(options(`stage-${stage}-skill`)).toEqual([
          ['address-report-review', 'address-report-review'],
          ['implement-report', 'implement-report'],
          ['refine-report', 'refine-report'],
          ['review-report', 'review-report'],
          ['strict-review', 'Strict review (strict-review)'],
        ]);
      }
      expect(PIPELINE_STAGES.map((stage) => select(`stage-${stage}-skill`).value)).toEqual([
        'refine-report',
        'implement-report',
        'strict-review',
        'address-report-review',
      ]);
      expect(screen.queryByTestId('pipeline-editor-skills-unread')).toBeNull();
      // harness → model → effort → skill
      const fields = Array.from(screen.getByTestId('stage-review').querySelectorAll('select')).map(
        (field) => field.getAttribute('data-testid'),
      );
      expect(fields.slice(0, 4)).toEqual([
        'stage-review-harness',
        'stage-review-model',
        'stage-review-effort',
        'stage-review-skill',
      ]);
    });

    it('saves a changed skill alone, and nothing of a skill that was not changed', async () => {
      const { save } = open(PIPELINE, SKILLS);
      choose('stage-rework-skill', 'strict-review');
      choose('stage-review-skill', 'review-report');
      const request = await save();
      expect(request).toMatchObject({ url: '/api/pipelines/p1', method: 'PUT' });
      expect(request.body).toEqual({
        review: { skill: 'review-report' },
        rework: { skill: 'strict-review' },
      });
    });

    it('starts a new pipeline on the built-in skills and sends the one that was chosen', async () => {
      const { save } = open(undefined, SKILLS);
      expect(PIPELINE_STAGES.map((stage) => select(`stage-${stage}-skill`).value)).toEqual([
        'refine-report',
        'implement-report',
        'review-report',
        'address-report-review',
      ]);
      fireEvent.change(screen.getByTestId('pipeline-editor-name'), { target: { value: 'Mine' } });
      for (const stage of PIPELINE_STAGES) choose(`stage-${stage}-model`, 'claude-opus-5-5');
      choose('stage-review-skill', 'strict-review');

      const request = await save();
      expect(request).toMatchObject({ url: '/api/pipelines', method: 'POST' });
      const body = request.body as Record<string, { skill?: string }>;
      expect(PIPELINE_STAGES.map((stage) => body[stage]!.skill)).toEqual([
        'refine-report',
        'implement-report',
        'strict-review',
        'address-report-review',
      ]);
    });

    it('keeps each stage’s skill, and says so, when the list could not be read', async () => {
      const { save } = open(PIPELINE, null);
      expect(screen.getByTestId('pipeline-editor-skills-unread').textContent).toBe(
        'The list of skills could not be read: each stage keeps the skill it has.',
      );
      expect(options('stage-review-skill')).toEqual([['strict-review', 'strict-review']]);
      expect(options('stage-refine-skill')).toEqual([['refine-report', 'refine-report']]);

      choose('stage-review-effort', 'low');
      expect((await save()).body).toEqual({ review: { effort: 'low' } });
    });
  });

  it('says nothing of the list while it is not read yet, and keeps each stage’s skill', async () => {
    const { save } = open(PIPELINE, undefined);
    expect(screen.queryByTestId('pipeline-editor-skills-unread')).toBeNull();
    expect(options('stage-review-skill')).toEqual([['strict-review', 'strict-review']]);

    choose('stage-review-effort', 'low');
    expect((await save()).body).toEqual({ review: { effort: 'low' } });
  });

  describe('in the cockpit', () => {
    const saved = {
      id: 'checked',
      name: 'Checked',
      isDefault: false,
      maxReviewRounds: 3,
      refine: PIPELINE.refine,
      implement: PIPELINE.implement,
      review: PIPELINE.review,
      rework: PIPELINE.rework,
    };

    it('shows each stage’s skill on its card, and offers the daemon’s skills in the editor', async () => {
      const daemon = installFakeDaemon({ modelCatalog: CATALOG as never, skills: SKILLS });
      daemon.pipelines.push(saved);
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      const card = await screen.findByTestId('pipeline-preset-card-checked');
      // Beside the skill, how its installed copy stands for the stage's agent (M8.6·2).
      await waitFor(() =>
        expect(within(card).getByTestId('pipeline-stage-checked-review').textContent).toBe(
          'review: codex · gpt-6.1-sol · high · skill: strict-review (aligned)',
        ),
      );
      expect(within(card).getByTestId('pipeline-stage-checked-refine').textContent).toBe(
        'refine: claude · claude-opus-5-5 · high · skill: refine-report (aligned)',
      );

      fireEvent.click(within(card).getByTestId('pipeline-edit-checked'));
      await waitFor(() => expect(select('stage-review-skill').value).toBe('strict-review'));
      expect(options('stage-refine-skill').map(([value]) => value)).toEqual(
        SKILLS.map((skill) => skill.key),
      );
      choose('stage-refine-skill', 'strict-review');
      fireEvent.click(screen.getByTestId('pipeline-editor-save'));
      await waitFor(() => expect(screen.queryByTestId('pipeline-editor')).toBeNull());
      expect(daemon.bodies['PUT /api/pipelines/checked']).toEqual([
        { refine: { skill: 'strict-review' } },
      ]);
    });

    it('shows no failure note while the daemon has not answered with its skills yet', async () => {
      const daemon = installFakeDaemon({ modelCatalog: CATALOG as never, skills: SKILLS });
      daemon.pipelines.push(saved);
      // The list of skills is held back until the editor is open.
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      const answered = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (url === '/api/skills') await held;
        return answered(url, init);
      });
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      const card = await screen.findByTestId('pipeline-preset-card-checked');
      fireEvent.click(within(card).getByTestId('pipeline-edit-checked'));
      await screen.findByTestId('pipeline-editor');
      expect(screen.queryByTestId('pipeline-editor-skills-unread')).toBeNull();
      expect(options('stage-review-skill')).toEqual([['strict-review', 'strict-review']]);

      answer();
      await waitFor(() =>
        expect(options('stage-review-skill').map(([value]) => value)).toEqual(
          SKILLS.map((skill) => skill.key),
        ),
      );
      expect(screen.queryByTestId('pipeline-editor-skills-unread')).toBeNull();
    });

    it('says the list could not be read when the request for it fails', async () => {
      const daemon = installFakeDaemon({ modelCatalog: CATALOG as never, skills: SKILLS });
      daemon.pipelines.push(saved);
      const answered = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (url === '/api/skills') throw new TypeError('Failed to fetch');
        return answered(url, init);
      });
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      const card = await screen.findByTestId('pipeline-preset-card-checked');
      fireEvent.click(within(card).getByTestId('pipeline-edit-checked'));
      expect(await screen.findByTestId('pipeline-editor-skills-unread')).toBeTruthy();
      expect(options('stage-review-skill')).toEqual([['strict-review', 'strict-review']]);
    });

    it('still opens the editor when the daemon cannot list its skills', async () => {
      const daemon = installFakeDaemon({ modelCatalog: CATALOG as never, skills: null });
      daemon.pipelines.push(saved);
      await renderLiveApp(daemon, { initialTab: 'pipelines' });
      const card = await screen.findByTestId('pipeline-preset-card-checked');
      fireEvent.click(within(card).getByTestId('pipeline-edit-checked'));
      expect(await screen.findByTestId('pipeline-editor-skills-unread')).toBeTruthy();
      expect(options('stage-review-skill')).toEqual([['strict-review', 'strict-review']]);
    });
  });
});
