// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PipelineEditor,
  buildPipelineRequest,
  formFromPipeline,
  sandboxOptions,
  sandboxWarnings,
  type EditorCatalogHarness,
} from '../ui/src/components/PipelineEditor.js';
import type { PipelineView } from '../ui/src/components/PipelineListView.js';

const CODEX_MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const CLAUDE_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'];

/** The model catalog as `GET /api/harnesses/models` returns it, with each harness's modes. */
const CATALOG: EditorCatalogHarness[] = [
  {
    harness: 'claude',
    efforts: ['low', 'high'],
    sandboxModes: CLAUDE_MODES,
    unsandboxedModes: ['bypassPermissions'],
    models: [{ model: 'claude-opus-5-5', verificationStatus: 'verified' }],
  },
  {
    harness: 'codex',
    efforts: ['low', 'high'],
    sandboxModes: CODEX_MODES,
    unsandboxedModes: ['danger-full-access'],
    models: [{ model: 'gpt-6.1-sol', verificationStatus: 'verified' }],
  },
  {
    harness: 'opencode',
    efforts: [],
    sandboxModes: [],
    unsandboxedModes: [],
    models: [{ model: 'big-pickle', verificationStatus: 'verified' }],
  },
  {
    harness: 'homelab',
    efforts: [],
    sandboxModes: [],
    unsandboxedModes: [],
    models: [{ model: 'gemma-4-26b', verificationStatus: 'verified' }],
  },
];

const PIPELINE: PipelineView = {
  id: 'p1',
  name: 'Checked',
  maxReviewRounds: 3,
  refine: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  implement: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
  review: {
    harness: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'high',
    sandbox: 'danger-full-access',
  },
  rework: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
};

const select = (testId: string) => screen.getByTestId(testId) as HTMLSelectElement;
const optionValues = (testId: string) =>
  Array.from(select(testId).options).map((option) => option.value);
const choose = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
const warnings = (stage: string) =>
  screen.queryAllByTestId(`stage-${stage}-sandbox-warning`).map((node) => node.textContent);

/** Renders the editor and captures the request it sends on save. */
function open(pipeline?: PipelineView) {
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
    <PipelineEditor pipeline={pipeline} catalog={CATALOG} onSaved={onSaved} onCancel={() => {}} />,
  );
  const save = async () => {
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    return requests[requests.length - 1]!;
  };
  return { save, requests };
}

describe('pipeline editor: stage sandbox (M8.1·4)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  describe('helpers', () => {
    it('offers a harness the modes the daemon lists for it', () => {
      expect(sandboxOptions(CATALOG, 'codex')).toEqual(CODEX_MODES);
      expect(sandboxOptions(CATALOG, 'claude')).toEqual(CLAUDE_MODES);
      expect(sandboxOptions(CATALOG, 'opencode')).toEqual([]);
      expect(sandboxOptions(CATALOG, 'homelab')).toEqual([]);
      expect(sandboxOptions([], 'codex')).toEqual([]);
    });

    it('warns on the two modes that run without a sandbox, and on no other', () => {
      const stage = (harness: string, sandbox: string) => ({
        harness,
        model: 'm',
        effort: '',
        sandbox,
      });
      expect(sandboxWarnings('implement', stage('codex', 'danger-full-access'), CATALOG)).toEqual([
        "danger-full-access: the implement agent runs without a sandbox on the daemon host, with your account's full access",
      ]);
      expect(sandboxWarnings('refine', stage('claude', 'bypassPermissions'), CATALOG)).toHaveLength(
        1,
      );
      for (const mode of ['workspace-write', 'read-only']) {
        expect(sandboxWarnings('implement', stage('codex', mode), CATALOG)).toEqual([]);
      }
      for (const mode of CLAUDE_MODES.filter((value) => value !== 'bypassPermissions')) {
        expect(sandboxWarnings('refine', stage('claude', mode), CATALOG)).toEqual([]);
      }
      expect(sandboxWarnings('implement', stage('codex', ''), CATALOG)).toEqual([]);
    });

    it('warns when a Codex review or rework stage is read-only, and not for refine or implement', () => {
      const readOnly = { harness: 'codex', model: 'm', effort: '', sandbox: 'read-only' };
      for (const name of ['review', 'rework'] as const) {
        expect(sandboxWarnings(name, readOnly, CATALOG)).toEqual([
          `read-only: the ${name} phase must write the report and the writeup, which a read-only sandbox refuses`,
        ]);
      }
      expect(sandboxWarnings('refine', readOnly, CATALOG)).toEqual([]);
      expect(sandboxWarnings('implement', readOnly, CATALOG)).toEqual([]);
      // A harness saved in another letter case is still Codex.
      expect(sandboxWarnings('review', { ...readOnly, harness: 'Codex' }, CATALOG)).toHaveLength(1);
      expect(sandboxWarnings('review', { ...readOnly, harness: 'claude' }, CATALOG)).toEqual([]);
    });

    it('sends a new pipeline’s modes, and only the stages that set one', () => {
      const form = formFromPipeline(PIPELINE);
      const body = buildPipelineRequest({ ...form, name: 'New' }) as Record<
        string,
        { sandbox?: string }
      >;
      expect(body.review!.sandbox).toBe('danger-full-access');
      expect(body.refine).not.toHaveProperty('sandbox');
    });

    it('sends only the mode when only the mode changed, and null to clear it', () => {
      const form = formFromPipeline(PIPELINE);
      const withStage = (name: 'refine' | 'review', sandbox: string) => ({
        ...form,
        stages: { ...form.stages, [name]: { ...form.stages[name], sandbox } },
      });
      expect(buildPipelineRequest(form, PIPELINE)).toEqual({});
      expect(buildPipelineRequest(withStage('review', 'read-only'), PIPELINE)).toEqual({
        review: { sandbox: 'read-only' },
      });
      expect(buildPipelineRequest(withStage('review', ''), PIPELINE)).toEqual({
        review: { sandbox: null },
      });
      expect(buildPipelineRequest(withStage('refine', 'plan'), PIPELINE)).toEqual({
        refine: { sandbox: 'plan' },
      });
    });

    it('clears a saved mode explicitly when the stage moves to another harness', () => {
      const form = formFromPipeline(PIPELINE);
      const moved = {
        ...form,
        stages: {
          ...form.stages,
          review: { harness: 'opencode', model: 'big-pickle', effort: '', sandbox: '' },
        },
      };
      expect(buildPipelineRequest(moved, PIPELINE)).toEqual({
        review: { harness: 'opencode', model: 'big-pickle', effort: null, sandbox: null },
      });
    });
  });

  describe('the form', () => {
    it('shows each stage’s mode, with “CLI default” for none, and only its harness’s values', () => {
      open(PIPELINE);

      expect(select('stage-review-sandbox').value).toBe('danger-full-access');
      expect(select('stage-refine-sandbox').value).toBe('');
      expect(select('stage-refine-sandbox').options[0]!.textContent).toBe('CLI default');
      expect(optionValues('stage-review-sandbox')).toEqual(['', ...CODEX_MODES]);
      expect(optionValues('stage-refine-sandbox')).toEqual(['', ...CLAUDE_MODES]);
    });

    it('offers no sandbox on an OpenCode or home-lab stage', () => {
      open(PIPELINE);

      for (const harness of ['opencode', 'homelab']) {
        choose('stage-implement-harness', harness);
        expect(screen.queryByTestId('stage-implement-sandbox')).toBeNull();
      }
      choose('stage-implement-harness', 'codex');
      expect(optionValues('stage-implement-sandbox')).toEqual(['', ...CODEX_MODES]);
    });

    it('warns while a no-sandbox mode is chosen, and stops when it is not', () => {
      open(PIPELINE);

      expect(warnings('review')).toEqual([
        "danger-full-access: the review agent runs without a sandbox on the daemon host, with your account's full access",
      ]);
      expect(warnings('refine')).toEqual([]);
      choose('stage-review-sandbox', 'workspace-write');
      expect(warnings('review')).toEqual([]);
      choose('stage-refine-sandbox', 'bypassPermissions');
      expect(warnings('refine')).toHaveLength(1);
      expect(warnings('refine')[0]).toContain('without a sandbox on the daemon host');
      choose('stage-refine-sandbox', 'acceptEdits');
      expect(warnings('refine')).toEqual([]);
    });

    it('warns on read-only for a Codex review stage and still lets it be saved', async () => {
      const { save } = open(PIPELINE);

      choose('stage-review-sandbox', 'read-only');
      expect(warnings('review')).toEqual([
        'read-only: the review phase must write the report and the writeup, which a read-only sandbox refuses',
      ]);
      choose('stage-implement-sandbox', 'read-only');
      expect(warnings('implement')).toEqual([]);

      const request = await save();
      expect(request).toMatchObject({ url: '/api/pipelines/p1', method: 'PUT' });
      expect(request.body).toEqual({
        implement: { sandbox: 'read-only' },
        review: { sandbox: 'read-only' },
      });
    });

    it('resets the mode when the stage’s harness changes, and tells the server to clear it', async () => {
      const { save } = open(PIPELINE);

      choose('stage-review-harness', 'claude');
      expect(select('stage-review-sandbox').value).toBe('');
      expect(optionValues('stage-review-sandbox')).toEqual(['', ...CLAUDE_MODES]);
      expect(warnings('review')).toEqual([]);
      choose('stage-review-model', 'claude-opus-5-5');
      choose('stage-review-effort', 'high');

      expect((await save()).body).toEqual({
        review: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high', sandbox: null },
      });
    });

    it('shows a saved mode its harness does not list, and lets it be cleared', async () => {
      // Not reachable through the API; a stage could hold it only from outside.
      const { save } = open({
        ...PIPELINE,
        implement: { harness: 'opencode', model: 'big-pickle', sandbox: 'read-only' },
      });

      expect(select('stage-implement-sandbox').value).toBe('read-only');
      expect(optionValues('stage-implement-sandbox')).toEqual(['', 'read-only']);
      choose('stage-implement-sandbox', '');
      expect((await save()).body).toEqual({ implement: { sandbox: null } });
    });

    it('clears a mode by choosing “CLI default”', async () => {
      const { save } = open(PIPELINE);

      choose('stage-review-sandbox', '');
      expect(warnings('review')).toEqual([]);
      expect((await save()).body).toEqual({ review: { sandbox: null } });
    });

    it('sends a chosen mode with a new pipeline', async () => {
      const { save } = open();

      fireEvent.change(screen.getByTestId('pipeline-editor-name'), { target: { value: 'Fresh' } });
      for (const stage of ['refine', 'implement', 'review', 'rework']) {
        choose(`stage-${stage}-harness`, 'codex');
        choose(`stage-${stage}-model`, 'gpt-6.1-sol');
      }
      choose('stage-review-sandbox', 'workspace-write');

      const request = await save();
      expect(request).toMatchObject({ url: '/api/pipelines', method: 'POST' });
      const body = request.body as Record<string, { sandbox?: string }>;
      expect(body.review).toEqual({
        harness: 'codex',
        model: 'gpt-6.1-sol',
        sandbox: 'workspace-write',
        skill: 'review-report',
      });
      expect(body.implement).toEqual({
        harness: 'codex',
        model: 'gpt-6.1-sol',
        skill: 'implement-report',
      });
    });
  });
});
