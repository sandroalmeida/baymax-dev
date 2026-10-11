// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PipelineEditor, type EditorCatalogHarness } from '../ui/src/components/PipelineEditor.js';
import type { PipelineView } from '../ui/src/components/PipelineListView.js';
import {
  createDatabaseManager,
  HarnessModelStore,
  MigrationRunner,
  PipelineStore,
  SkillStore,
  seedDefaultSkills,
} from '../src/db/index.js';
import { buildApp } from '../src/server/index.js';
import { resolveHarnessAdapter } from '../src/orchestrator/phases/refine.js';
import { OpenCodeAdapter } from '../src/supervisor/adapters/opencode.js';
import { HomeLabAdapter } from '../src/supervisor/adapters/homelab.js';
import { buildPipelineRequest, formFromPipeline } from '../ui/src/components/PipelineEditor.js';

const MODEL = 'openrouter/qwen/qwen3.7-flash';
const catalog: EditorCatalogHarness[] = [
  {
    harness: 'opencode',
    models: [
      {
        model: MODEL,
        displayName: 'Qwen',
        efforts: ['high', 'max'],
        capabilities: { provider: 'openrouter', toolCall: true },
        verificationStatus: 'verified',
        verifiedEffort: null,
      },
      {
        model: 'openrouter/google/gemma-4',
        displayName: 'Gemma',
        efforts: [],
        capabilities: { provider: 'openrouter', toolCall: true },
      },
      {
        model: 'deepseek/deepseek-chat',
        displayName: 'DeepSeek',
        efforts: [],
        capabilities: { provider: 'deepseek', toolCall: true },
      },
    ],
  },
];
const pipeline: PipelineView = {
  id: 'p',
  name: 'Hosted',
  refine: { harness: 'opencode', model: MODEL, effort: 'high' },
  implement: { harness: 'opencode', model: MODEL },
  review: { harness: 'opencode', model: MODEL },
  rework: { harness: 'opencode', model: MODEL },
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const choices = (id: string) =>
  Array.from((screen.getByTestId(id) as HTMLSelectElement).options).map((o) => o.value);
const routeCases = (['refine', 'implement', 'review', 'rework'] as const).flatMap((phase) =>
  ['endpoint', 'endpointUrl', 'baseUrl', 'server'].map((selector) => ({ phase, selector })),
);
describe('OpenCode provider selection in a pipeline', () => {
  it.each(routeCases)(
    'switches $phase/$selector from local to the exact chosen native provider',
    async ({ phase, selector }) => {
      const manager = createDatabaseManager({ dbPath: ':memory:' });
      new MigrationRunner(manager.getDatabase()).runPendingMigrations();
      const db = manager.getDatabase();
      seedDefaultSkills(new SkillStore(db));
      const store = new HarnessModelStore(db);
      store.register('opencode', MODEL);
      store.register('opencode', 'qwen-local');
      const parameters = {
        [selector]: selector === 'server' ? 'tesla-server' : 'http://localhost:8080/v1',
        timeoutMs: 12345,
      };
      const presets = new PipelineStore(db);
      const saved = presets.createPipeline({
        name: 'Local',
        refine: { ...pipeline.refine!, effort: undefined, skill: 'refine-report' },
        implement: { ...pipeline.implement!, skill: 'implement-report' },
        review: { ...pipeline.review!, skill: 'review-report' },
        rework: { ...pipeline.rework!, skill: 'address-report-review' },
        [phase]: {
          harness: 'opencode',
          model: 'qwen-local',
          skill: phase === 'rework' ? 'address-report-review' : `${phase}-report`,
          parameters,
        },
      });
      const app = buildApp({ db: manager, logger: false });
      try {
        const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await app.inject({
            method: 'PUT',
            url: String(input),
            payload: JSON.parse(init!.body as string),
          });
          return new Response(response.body, { status: response.statusCode });
        });
        vi.stubGlobal('fetch', fetch);
        const onSaved = vi.fn();
        render(
          <PipelineEditor
            pipeline={saved}
            catalog={catalog}
            onSaved={onSaved}
            onCancel={() => {}}
          />,
        );
        expect(screen.getByTestId(`stage-${phase}-local-route`).textContent).toContain(
          'explicit local route',
        );
        // Unrelated edits leave every stored local selector untouched.
        const untouched = formFromPipeline(saved);
        untouched.description = 'Description only';
        expect(buildPipelineRequest(untouched, saved)).toEqual({ description: 'Description only' });
        fireEvent.change(screen.getByTestId(`stage-${phase}-provider`), {
          target: { value: 'openrouter' },
        });
        fireEvent.change(screen.getByTestId(`stage-${phase}-model`), { target: { value: MODEL } });
        fireEvent.click(screen.getByTestId('pipeline-editor-save'));
        await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
        const updated = presets.getPipeline(saved.id)!;
        expect(updated[phase].parameters).toEqual({ timeoutMs: 12345 });
        for (const other of ['refine', 'implement', 'review', 'rework'] as const) {
          if (other !== phase) expect(updated[other]).toEqual(saved[other]);
        }
        const adapter = resolveHarnessAdapter(updated[phase]) as OpenCodeAdapter;
        expect(adapter).not.toBeInstanceOf(HomeLabAdapter);
        expect(adapter.buildArgs('OK')).toContain(MODEL);
        expect(adapter.buildArgs('OK').join(' ')).not.toContain('baymax-local');
        adapter.dispose();
      } finally {
        await app.close();
        manager.close();
      }
    },
  );
  it('clears a local route when the user deliberately chooses the same provider/model ID', () => {
    const local = {
      ...pipeline,
      refine: {
        harness: 'opencode',
        model: MODEL,
        parameters: { endpointUrl: 'http://localhost:8080', timeoutMs: 12345 },
      },
    };
    const form = formFromPipeline(local);
    form.stages.refine.nativeProvider = true;
    expect(buildPipelineRequest(form, local)).toEqual({
      refine: { parameters: { timeoutMs: 12345 } },
    });
  });
  it.each(['discovered', 'registered'])(
    'labels a refresh-removed %s model as retired and retains a saved model',
    async (source) => {
      const manager = createDatabaseManager({ dbPath: ':memory:' });
      try {
        new MigrationRunner(manager.getDatabase()).runPendingMigrations();
        const store = new HarnessModelStore(manager.getDatabase());
        if (source === 'registered') store.register('opencode', MODEL);
        store.recordDiscovery('opencode', [{ model: MODEL, displayName: 'Removed Qwen' }], true);
        store.recordVerification('opencode', MODEL, true);
        store.recordDiscovery('opencode', [{ model: 'openrouter/google/gemma-4' }], true);
        const fetch = vi.fn(
          async () => new Response(JSON.stringify({ data: {} }), { status: 200 }),
        );
        vi.stubGlobal('fetch', fetch);
        render(
          <PipelineEditor
            pipeline={pipeline}
            catalog={[{ harness: 'opencode', models: store.list('opencode') }]}
            onSaved={() => {}}
            onCancel={() => {}}
          />,
        );
        const select = screen.getByTestId('stage-refine-model') as HTMLSelectElement;
        const retired = Array.from(select.options).find((option) => option.value === MODEL)!;
        expect(select.value).toBe(MODEL);
        expect(retired.disabled).toBe(true);
        expect(retired.textContent).toContain('retired — unavailable');
        expect(retired.textContent).toContain('historically tested CLI default');
        expect(retired.textContent).not.toContain('verified');
        fireEvent.change(screen.getByTestId('pipeline-editor-description'), {
          target: { value: 'keep saved model' },
        });
        fireEvent.click(screen.getByTestId('pipeline-editor-save'));
        await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        expect(store.get('opencode', MODEL)?.verificationStatus).toBe('verified');
      } finally {
        manager.close();
      }
    },
  );
  it('filters models by provider while preserving the full saved ID and unrelated unsaved edits', async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ data: {} }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetch);
    render(
      <PipelineEditor
        pipeline={pipeline}
        catalog={catalog}
        onSaved={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(choices('stage-refine-provider')).toEqual(['', 'openrouter', 'deepseek']);
    expect(choices('stage-refine-model')).toEqual(['', MODEL, 'openrouter/google/gemma-4']);
    fireEvent.change(screen.getByTestId('pipeline-editor-description'), {
      target: { value: 'keep this edit' },
    });
    fireEvent.change(screen.getByTestId('stage-refine-provider'), {
      target: { value: 'deepseek' },
    });
    expect(choices('stage-refine-model')).toEqual(['', 'deepseek/deepseek-chat']);
    fireEvent.change(screen.getByTestId('stage-refine-model'), {
      target: { value: 'deepseek/deepseek-chat' },
    });
    fireEvent.click(screen.getByTestId('pipeline-editor-save'));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const init = fetch.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(init.body as string)).toMatchObject({
      description: 'keep this edit',
      refine: { harness: 'opencode', model: 'deepseek/deepseek-chat', effort: null },
    });
  });
  it('labels only the tested variant as verified and exposes the unsupported output-schema capability', () => {
    render(
      <PipelineEditor
        pipeline={pipeline}
        catalog={catalog}
        onSaved={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.getByTestId('stage-refine-model').textContent).toContain(
      'unverified for this variant',
    );
    fireEvent.change(screen.getByTestId('stage-refine-effort'), { target: { value: '' } });
    expect(screen.getByTestId('stage-refine-model').textContent).not.toContain(
      'unverified for this variant',
    );
    expect(screen.getByTestId('stage-refine-model').textContent).toContain('tested CLI default');
    expect(screen.getByTestId('stage-refine-opencode-capabilities').textContent).toContain(
      'Structured outcome reports are unavailable',
    );
  });
});
