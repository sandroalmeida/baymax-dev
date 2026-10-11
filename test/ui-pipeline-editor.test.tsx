// @vitest-environment happy-dom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPipelineRequest,
  effortOptions,
  formFromPipeline,
  formProblem,
  modelOptions,
  staleEffortProblem,
  stageStaleEffort,
  type EditorCatalogHarness,
} from '../ui/src/components/PipelineEditor.js';
import {
  IDLE_RUN,
  installFakeDaemon,
  renderLiveApp,
  resetFakeDaemon,
  stagedItems,
} from './helpers/fakeDaemon.js';

const CATALOG: EditorCatalogHarness[] = [
  {
    harness: 'claude',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models: [
      { model: 'claude-opus-5-5', verificationStatus: 'verified' },
      { model: 'claude-sonnet-5-5', verificationStatus: 'unverified' },
    ],
  },
  {
    harness: 'codex',
    efforts: [],
    models: [
      { model: 'gpt-6.1-sol', efforts: ['low', 'high', 'ultra'], verificationStatus: 'verified' },
      { model: 'gpt-5.5', efforts: ['low', 'medium'], verificationStatus: 'unverified' },
      {
        model: 'gpt-5-codex',
        verificationStatus: 'failed',
        verificationError: 'not supported with a ChatGPT account',
      },
    ],
  },
  {
    harness: 'homelab',
    efforts: [],
    servers: [
      {
        id: 'llm-server',
        name: 'LLM',
        url: 'http://llm-server:8080/v1',
        discovery: { online: true },
      },
    ],
    models: [
      {
        model: 'local:llm-server:gemma-4-26b',
        capabilities: {
          provider: 'llm-server',
          localRoute: {
            serverId: 'llm-server',
            endpointUrl: 'http://llm-server:8080/v1',
            apiModel: 'gemma-4-26b',
          },
        },
      },
    ],
  },
  {
    harness: 'agy',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    sandboxModes: ['sandbox', 'accept-edits', 'plan'],
    models: [{ model: 'gemini-3.8-flash-low', verificationStatus: 'verified' }],
  },
];

const select = (testId: string) => screen.getByTestId(testId) as HTMLSelectElement;
const optionValues = (testId: string) =>
  Array.from(select(testId).options).map((option) => option.value);
const choose = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });

describe('pipeline editor helpers (M7.3·3)', () => {
  it('can clear a saved OpenCode variant when switching back to the CLI default', () => {
    const pipeline = {
      id: 'p',
      name: 'Hosted',
      refine: { harness: 'opencode', model: 'openrouter/qwen/qwen3.7-flash', effort: 'high' },
    } as Parameters<typeof formFromPipeline>[0];
    const form = formFromPipeline(pipeline);
    form.stages.refine.effort = '';
    expect(buildPipelineRequest(form, pipeline)).toEqual({ refine: { effort: null } });
  });
  it('preserves a verified Antigravity stage with native effort and permission choices', () => {
    const form = formFromPipeline();
    form.name = 'Antigravity';
    for (const phase of ['refine', 'implement', 'review', 'rework'] as const)
      form.stages[phase] = {
        harness: 'agy',
        model: 'gemini-3.8-flash-low',
        effort: 'low',
        sandbox: 'accept-edits',
      };
    expect(formProblem(form)).toBeNull();
    expect(staleEffortProblem(form, undefined, CATALOG)).toBeNull();
    expect(buildPipelineRequest(form)).toMatchObject({
      refine: {
        harness: 'agy',
        model: 'gemini-3.8-flash-low',
        effort: 'low',
        sandbox: 'accept-edits',
      },
    });
  });
  it('offers per-model efforts first, then the harness efforts, else none', () => {
    expect(effortOptions(CATALOG, 'codex', 'gpt-6.1-sol')).toEqual(['low', 'high', 'ultra']);
    expect(effortOptions(CATALOG, 'claude', 'claude-opus-5-5')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(effortOptions(CATALOG, 'homelab', 'gemma-4-26b')).toEqual([]);
    expect(modelOptions(CATALOG, 'codex').map((entry) => entry.model)).toEqual([
      'gpt-6.1-sol',
      'gpt-5.5',
      'gpt-5-codex',
    ]);
    expect(modelOptions(CATALOG, 'opencode')).toEqual([]);
  });

  it('sends everything for a new pipeline and only what changed for an edit', () => {
    const existing = {
      id: 'x',
      name: 'Old',
      description: 'desc',
      maxReviewRounds: 3,
      refine: { harness: 'claude', model: 'claude-3-opus-latest', effort: 'high' },
      implement: { harness: 'codex', model: 'gpt-5-codex', effort: 'high' },
      review: { harness: 'codex', model: 'gpt-5-codex', effort: 'high' },
      rework: { harness: 'claude', model: 'claude-3-7-sonnet-latest', effort: 'high' },
    };
    const form = formFromPipeline(existing);
    expect(buildPipelineRequest(form, existing)).toEqual({});
    form.name = 'New name';
    form.maxReviewRounds = '4';
    expect(buildPipelineRequest(form, existing)).toEqual({ name: 'New name', maxReviewRounds: 4 });
    form.stages.review = { harness: 'codex', model: 'gpt-6.1-sol', effort: 'ultra' };
    expect(buildPipelineRequest(form, existing)).toEqual({
      name: 'New name',
      maxReviewRounds: 4,
      review: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'ultra' },
    });
    expect(buildPipelineRequest(form)).toMatchObject({
      name: 'New name',
      description: 'desc',
      maxReviewRounds: 4,
      refine: { harness: 'claude', model: 'claude-3-opus-latest', effort: 'high' },
    });
  });

  it('sends an effort-only change without harness or model, and flags an effort it cannot clear', () => {
    const existing = {
      id: 'x',
      name: 'Old',
      refine: { harness: 'claude', model: 'claude-3-opus-latest' },
      implement: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'ultra' },
      review: { harness: 'homelab', model: 'gemma-4-26b', effort: 'high' },
      rework: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    };
    const form = formFromPipeline(existing);
    form.stages.refine.effort = 'high';
    expect(buildPipelineRequest(form, existing)).toEqual({ refine: { effort: 'high' } });
    expect(staleEffortProblem(form, existing, CATALOG)).toBeNull();

    form.stages.implement = { harness: 'codex', model: 'gpt-5.5', effort: '' };
    expect(staleEffortProblem(form, existing, CATALOG)).toBe(
      "Choose an effort for the implement stage: its saved effort (ultra) can't be cleared",
    );
    form.stages.implement.effort = 'low';
    expect(staleEffortProblem(form, existing, CATALOG)).toBeNull();
    // A stage with no effort options (homelab) can't pick one; the adapter ignores it there.
    form.stages.review.effort = '';
    expect(staleEffortProblem(form, existing, CATALOG)).toBeNull();
    expect(staleEffortProblem(form, undefined, CATALOG)).toBeNull();

    // Decided by harness: a codex model with no listed efforts still gets the saved one.
    form.stages.rework = { harness: 'codex', model: 'gpt-7', effort: '' };
    expect(stageStaleEffort('rework', form, existing, CATALOG)).toBe(
      "The rework stage would keep its saved effort (high), which gpt-7 lists no efforts for and an edit can't clear: choose a model with effort options, or create a new pipeline",
    );
    // Harness names compare like the adapters do: lowercased.
    form.stages.rework = { harness: 'Codex', model: 'gpt-7', effort: '' };
    expect(stageStaleEffort('rework', form, existing, CATALOG)).toContain(
      'The rework stage would keep its saved effort (high)',
    );
  });

  it('checks the name, the review rounds and every stage model before sending', () => {
    const form = formFromPipeline();
    expect(formProblem(form)).toBe('Name is required');
    form.name = 'P';
    form.maxReviewRounds = '0';
    expect(formProblem(form)).toBe('Review rounds must be a whole number of 1 or more');
    form.maxReviewRounds = '2';
    expect(formProblem(form)).toBe('Choose a model for the refine stage');
  });
});

describe('pipeline editor in the cockpit (M7.3·3)', () => {
  afterEach(() => resetFakeDaemon());

  it('creates a pipeline stage by stage and lists it in the queue dropdown', async () => {
    const daemon = installFakeDaemon({
      items: stagedItems(1),
      modelCatalog: structuredClone(CATALOG) as never,
    });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-new'));
    fireEvent.change(screen.getByTestId('pipeline-editor-name'), { target: { value: 'Mixed' } });

    // refine: claude / opus / high
    choose('stage-refine-model', 'claude-opus-5-5');
    choose('stage-refine-effort', 'high');
    // implement: codex / gpt-6.1-sol / ultra (a per-model effort)
    choose('stage-implement-harness', 'codex');
    choose('stage-implement-model', 'gpt-6.1-sol');
    expect(optionValues('stage-implement-effort')).toEqual(['', 'low', 'high', 'ultra']);
    choose('stage-implement-effort', 'ultra');
    // review: homelab / gemma, which has no effort field
    choose('stage-review-harness', 'homelab');
    choose('stage-review-server', 'llm-server');
    choose('stage-review-model', 'gemma-4-26b');
    expect(screen.queryByTestId('stage-review-effort')).toBeNull();
    // rework: claude / sonnet / default effort
    choose('stage-rework-model', 'claude-sonnet-5-5');
    fireEvent.change(screen.getByTestId('pipeline-editor-rounds'), { target: { value: '4' } });
    expect(screen.getByTestId('pipeline-editor-loop').textContent).toBe(
      'review ⇄ rework, up to 4 rounds',
    );

    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() => expect(screen.queryByTestId('pipeline-editor')).toBeNull());
    expect(daemon.bodies['POST /api/pipelines']).toEqual([
      {
        name: 'Mixed',
        maxReviewRounds: 4,
        refine: {
          harness: 'claude',
          model: 'claude-opus-5-5',
          effort: 'high',
          skill: 'refine-report',
        },
        implement: {
          harness: 'codex',
          model: 'gpt-6.1-sol',
          effort: 'ultra',
          skill: 'implement-report',
        },
        review: {
          harness: 'homelab',
          model: 'gemma-4-26b',
          skill: 'review-report',
          parameters: { server: 'llm-server', endpointUrl: 'http://llm-server:8080/v1' },
        },
        rework: { harness: 'claude', model: 'claude-sonnet-5-5', skill: 'address-report-review' },
      },
    ]);
    expect(await screen.findByTestId('pipeline-preset-card-p-2')).toBeTruthy();

    fireEvent.click(screen.getByTestId('nav-tab-queue'));
    await waitFor(() =>
      expect(
        Array.from(select('pipeline-select-M4.2·1').options).map((option) => option.textContent),
      ).toContain('Mixed'),
    );
  });

  it('keeps model and effort consistent with the harness, and disables failed models', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-new'));

    expect(optionValues('stage-refine-model')).toEqual([
      '',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    choose('stage-refine-model', 'claude-opus-5-5');
    choose('stage-refine-effort', 'max');

    choose('stage-refine-harness', 'codex');
    expect(select('stage-refine-model').value).toBe('');
    expect(screen.queryByTestId('stage-refine-effort')).toBeNull();
    // Back on claude, the old model and effort are gone, not just hidden by the codex list.
    choose('stage-refine-harness', 'claude');
    expect(select('stage-refine-model').value).toBe('');
    expect(select('stage-refine-effort').value).toBe('');
    choose('stage-refine-harness', 'codex');
    const failed = Array.from(select('stage-refine-model').options).find(
      (option) => option.value === 'gpt-5-codex',
    )!;
    expect(failed.disabled).toBe(true);
    expect(failed.textContent).toContain('failed: not supported with a ChatGPT account');

    choose('stage-refine-model', 'gpt-6.1-sol');
    choose('stage-refine-effort', 'low');
    choose('stage-refine-model', 'gpt-5.5');
    expect(select('stage-refine-effort').value).toBe('low');
    choose('stage-refine-effort', 'medium');
    choose('stage-refine-model', 'gpt-6.1-sol');

    const agy = Array.from(select('stage-refine-harness').options).find(
      (option) => option.value === 'agy',
    )!;
    expect(agy.disabled).toBe(false);
  });

  it('registers a missing model: verified becomes selected, failed stays unselectable', async () => {
    const daemon = installFakeDaemon({
      modelCatalog: structuredClone(CATALOG) as never,
      registerFailures: { 'claude-9': 'API Error: model claude-9 not found' },
    });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-new'));

    fireEvent.change(screen.getByTestId('stage-refine-add-model'), {
      target: { value: 'claude-fable-5-1' },
    });
    fireEvent.click(screen.getByTestId('stage-refine-add-model-submit'));
    await waitFor(() => expect(select('stage-refine-model').value).toBe('claude-fable-5-1'));
    expect(daemon.bodies['POST /api/harnesses/models']).toEqual([
      { harness: 'claude', model: 'claude-fable-5-1' },
    ]);
    expect(screen.getByTestId('stage-refine-add-model-status').textContent).toBe(
      'claude-fable-5-1 works and is selected',
    );

    fireEvent.change(screen.getByTestId('stage-implement-add-model'), {
      target: { value: 'claude-9' },
    });
    fireEvent.click(screen.getByTestId('stage-implement-add-model-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('stage-implement-add-model-status').textContent).toBe(
        'claude-9 failed: API Error: model claude-9 not found',
      ),
    );
    expect(select('stage-implement-model').value).toBe('');
    const option = Array.from(select('stage-implement-model').options).find(
      (candidate) => candidate.value === 'claude-9',
    )!;
    expect(option.disabled).toBe(true);
  });

  it('edits a pipeline naming retired models by sending only what changed', async () => {
    const daemon = installFakeDaemon({
      modelCatalog: structuredClone(CATALOG) as never,
      run: { ...IDLE_RUN, state: 'running', projectId: 'p1', taskId: 'M4.2·1', phase: 'refine' },
      items: stagedItems(1),
    });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-edit-standard'));
    const editor = screen.getByTestId('pipeline-editor');
    expect(within(editor).getByTestId('pipeline-editor-running-note')).toBeTruthy();
    // The fake default names models the catalog does not list (opus, gpt).
    expect(select('stage-refine-model').value).toBe('opus');
    expect(select('stage-refine-model').selectedOptions[0]!.textContent).toBe(
      'opus (not in catalog)',
    );

    fireEvent.change(screen.getByTestId('pipeline-editor-name'), {
      target: { value: 'Standard Drain v2' },
    });
    fireEvent.change(screen.getByTestId('pipeline-editor-rounds'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));

    await waitFor(() => expect(screen.queryByTestId('pipeline-editor')).toBeNull());
    expect(daemon.bodies['PUT /api/pipelines/standard']).toEqual([
      { name: 'Standard Drain v2', maxReviewRounds: 2 },
    ]);
  });

  it('refuses to save a changed model on Default while a saved effort would stay', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    daemon.pipelines.push({
      id: 'sol',
      name: 'Sol',
      isDefault: false,
      maxReviewRounds: 3,
      refine: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      implement: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'ultra' },
      review: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
      rework: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-edit-sol'));
    choose('stage-implement-model', 'gpt-5.5');
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-editor-error').textContent).toBe(
        "Choose an effort for the implement stage: its saved effort (ultra) can't be cleared",
      ),
    );
    expect(daemon.bodies['PUT /api/pipelines/sol']).toBeUndefined();

    choose('stage-implement-effort', 'low');
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() => expect(screen.queryByTestId('pipeline-editor')).toBeNull());
    expect(daemon.bodies['PUT /api/pipelines/sol']).toEqual([
      { implement: { harness: 'codex', model: 'gpt-5.5', effort: 'low' } },
    ]);
  });

  it('refuses to save a codex model with no efforts while a saved effort would stay', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    daemon.pipelines.push({
      id: 'sol',
      name: 'Sol',
      isDefault: false,
      maxReviewRounds: 3,
      refine: { harness: 'claude', model: 'claude-opus-5-5', effort: 'max' },
      implement: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
      review: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
      rework: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-edit-sol'));
    choose('stage-refine-harness', 'codex');
    fireEvent.change(screen.getByTestId('stage-refine-add-model'), { target: { value: 'gpt-7' } });
    fireEvent.click(screen.getByTestId('stage-refine-add-model-submit'));
    await waitFor(() => expect(select('stage-refine-model').value).toBe('gpt-7'));
    expect(screen.queryByTestId('stage-refine-effort')).toBeNull();
    const warning =
      "The refine stage would keep its saved effort (max), which gpt-7 lists no efforts for and an edit can't clear: choose a model with effort options, or create a new pipeline";
    expect(screen.getByTestId('stage-refine-stale-effort').textContent).toBe(warning);

    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-editor-error').textContent).toBe(warning),
    );
    expect(daemon.bodies['PUT /api/pipelines/sol']).toBeUndefined();

    // A homelab stage ignores effort: switching to it saves, keeping no visible warning.
    choose('stage-refine-harness', 'homelab');
    choose('stage-refine-server', 'llm-server');
    choose('stage-refine-model', 'gemma-4-26b');
    expect(screen.queryByTestId('stage-refine-stale-effort')).toBeNull();
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() => expect(screen.queryByTestId('pipeline-editor')).toBeNull());
    expect(daemon.bodies['PUT /api/pipelines/sol']).toEqual([
      {
        refine: {
          harness: 'homelab',
          model: 'gemma-4-26b',
          effort: null,
          parameters: { server: 'llm-server', endpointUrl: 'http://llm-server:8080/v1' },
        },
      },
    ]);
  });

  const SOL = {
    id: 'sol',
    name: 'Sol',
    isDefault: false,
    maxReviewRounds: 3,
    refine: { harness: 'claude', model: 'claude-opus-5-5', effort: 'max' },
    implement: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'ultra' },
    review: { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
    rework: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  };

  it('guards claude stages too: codex · ultra switched to claude on Default is refused', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    daemon.pipelines.push(structuredClone(SOL));
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-edit-sol'));
    choose('stage-implement-harness', 'claude');
    choose('stage-implement-model', 'claude-opus-5-5');
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-editor-error').textContent).toBe(
        "Choose an effort for the implement stage: its saved effort (ultra) can't be cleared",
      ),
    );
    expect(daemon.bodies['PUT /api/pipelines/sol']).toBeUndefined();
  });

  it('a model selected by "Test & add" starts on no effort, so a saved effort is guarded', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    daemon.pipelines.push(structuredClone(SOL));
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-edit-sol'));
    fireEvent.change(screen.getByTestId('stage-implement-add-model'), {
      target: { value: 'gpt-7' },
    });
    fireEvent.click(screen.getByTestId('stage-implement-add-model-submit'));
    await waitFor(() => expect(select('stage-implement-model').value).toBe('gpt-7'));
    const warning =
      "The implement stage would keep its saved effort (ultra), which gpt-7 lists no efforts for and an edit can't clear: choose a model with effort options, or create a new pipeline";
    expect(screen.getByTestId('stage-implement-stale-effort').textContent).toBe(warning);
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-editor-error').textContent).toBe(warning),
    );
    expect(daemon.bodies['PUT /api/pipelines/sol']).toBeUndefined();
  });

  it('changes only the effort of a stage whose model is retired', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-edit-standard'));
    choose('stage-refine-effort', 'high');
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() => expect(screen.queryByTestId('pipeline-editor')).toBeNull());
    expect(daemon.bodies['PUT /api/pipelines/standard']).toEqual([{ refine: { effort: 'high' } }]);
  });

  it('Enter in "Add model…" tests the model and never submits the pipeline', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-new'));
    choose('stage-refine-harness', 'codex');
    choose('stage-refine-model', 'gpt-6.1-sol');
    choose('stage-refine-effort', 'ultra');
    const input = screen.getByTestId('stage-refine-add-model');
    fireEvent.change(input, { target: { value: 'gpt-7' } });
    // false = the default (submitting the form) was prevented.
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(select('stage-refine-model').value).toBe('gpt-7'));
    // A per-model effort (ultra) is not one the codex harness accepts for any model: not sent.
    expect(daemon.bodies['POST /api/harnesses/models']).toEqual([
      { harness: 'codex', model: 'gpt-7' },
    ]);
    expect(daemon.bodies['POST /api/pipelines']).toBeUndefined();

    choose('stage-implement-model', 'claude-opus-5-5');
    choose('stage-implement-effort', 'max');
    fireEvent.change(screen.getByTestId('stage-implement-add-model'), {
      target: { value: 'claude-fable-5-1' },
    });
    fireEvent.click(screen.getByTestId('stage-implement-add-model-submit'));
    await waitFor(() => expect(daemon.bodies['POST /api/harnesses/models']).toHaveLength(2));
    expect(daemon.bodies['POST /api/harnesses/models']![1]).toEqual({
      harness: 'claude',
      model: 'claude-fable-5-1',
      effort: 'max',
    });
  });

  it('does not select a tested model on a stage whose harness changed meanwhile', async () => {
    const daemon = installFakeDaemon({ modelCatalog: structuredClone(CATALOG) as never });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-new'));
    await waitFor(() => expect(daemon.calls).toContain('GET /api/harnesses/models'));
    daemon.hold('/api/harnesses/models');
    fireEvent.change(screen.getByTestId('stage-refine-add-model'), {
      target: { value: 'claude-fable-5-1' },
    });
    fireEvent.click(screen.getByTestId('stage-refine-add-model-submit'));
    await waitFor(() => expect(daemon.calls).toContain('POST /api/harnesses/models'));
    choose('stage-refine-harness', 'codex');
    daemon.release('/api/harnesses/models');
    await waitFor(() =>
      expect(screen.getByTestId('stage-refine-add-model-status').textContent).toBe(
        'claude-fable-5-1 works and is selected',
      ),
    );
    expect(select('stage-refine-harness').value).toBe('codex');
    // The displayed value can't tell a blank model from one with no option; saving can.
    fireEvent.change(screen.getByTestId('pipeline-editor-name'), { target: { value: 'Race' } });
    for (const stage of ['implement', 'review', 'rework']) {
      choose(`stage-${stage}-harness`, 'claude');
      choose(`stage-${stage}-model`, 'claude-opus-5-5');
    }
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-editor-error').textContent).toBe(
        'Choose a model for the refine stage',
      ),
    );
    expect(daemon.bodies['POST /api/pipelines']).toBeUndefined();
  });

  it('shows the server error in the form and keeps it open', async () => {
    const daemon = installFakeDaemon({
      modelCatalog: structuredClone(CATALOG) as never,
      rejectPipelineWrite:
        'Stage "review": model "gpt-5.5" is not in the codex model catalog; register it first',
    });
    await renderLiveApp(daemon, { initialTab: 'pipelines' });
    fireEvent.click(await screen.findByTestId('pipeline-edit-standard'));
    fireEvent.change(screen.getByTestId('pipeline-editor-name'), { target: { value: 'X' } });
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() =>
      expect(screen.getByTestId('pipeline-editor-error').textContent).toBe(
        'Stage "review": model "gpt-5.5" is not in the codex model catalog; register it first',
      ),
    );
    expect(screen.getByTestId('pipeline-editor')).toBeTruthy();
    expect(screen.queryByTestId('pipeline-editor-running-note')).toBeNull();
  });
});
