// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PipelineEditor,
  formFromPipeline,
  buildPipelineRequest,
  staleEffortProblem,
  modelOptions,
  effortOptions,
  type EditorCatalogHarness,
} from '../ui/src/components/PipelineEditor.js';
import { ClaudeConnectionsView } from '../ui/src/components/ClaudeConnectionsView.js';
import { createDatabaseManager } from '../src/db/connection.js';
import { DEFAULT_MIGRATIONS, MigrationRunner } from '../src/db/index.js';
import { PipelineStore } from '../src/db/pipelines.js';
import type { UpdatePipelineInput } from '../src/db/types.js';

const catalog: EditorCatalogHarness[] = [
  {
    harness: 'claude',
    connections: [
      { id: 'subscription', name: 'Claude Max', billingMode: 'subscription', status: 'configured' },
      {
        id: 'api',
        name: 'Anthropic API',
        billingMode: 'api',
        status: 'configured',
        workspaceId: 'wrkspc_fixture',
        maxBudgetUsd: 0.5,
      },
    ],
    models: [
      { model: 'opus', verificationStatus: 'verified' },
      {
        model: 'claude:api:claude-fixture',
        capabilities: {
          provider: 'anthropic',
          claudeRoute: { connectionId: 'api', apiModel: 'claude-fixture', revision: 'fixture' },
        },
      },
    ],
  },
];
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
describe('Claude connection UI', () => {
  it('separates API model IDs from subscription aliases for every phase', () => {
    render(<PipelineEditor catalog={catalog} onSaved={() => {}} onCancel={() => {}} />);
    for (const phase of ['refine', 'implement', 'review', 'rework']) {
      const models = () =>
        Array.from((screen.getByTestId(`stage-${phase}-model`) as HTMLSelectElement).options).map(
          (option) => option.value,
        );
      expect(models()).toEqual(['', 'opus']);
      fireEvent.change(screen.getByTestId(`stage-${phase}-connection`), {
        target: { value: 'api' },
      });
      expect(models()).toEqual(['', 'claude-fixture']);
      expect(screen.queryByTestId(`stage-${phase}-add-model`)).toBeNull();
      expect(screen.getByTestId(`stage-${phase}-billing`).textContent).toContain('API billing');
      expect(screen.getByTestId(`stage-${phase}-billing`).textContent).toContain('0.5');
      fireEvent.change(screen.getByTestId(`stage-${phase}-connection`), {
        target: { value: 'subscription' },
      });
      expect(models()).toEqual(['', 'opus']);
    }
  });
  it('writes connection-only changes while preserving timeout and clears connections when changing harness', () => {
    const stage = {
      harness: 'claude',
      model: 'same-model',
      parameters: { connection: 'api', timeoutMs: 4000 },
    };
    const pipeline = {
      id: 'p',
      name: 'API',
      refine: stage,
      implement: stage,
      review: stage,
      rework: stage,
    };
    const form = formFromPipeline(pipeline);
    expect(buildPipelineRequest(form, pipeline)).toEqual({});
    form.stages.refine.connection = 'subscription';
    expect(buildPipelineRequest(form, pipeline)).toEqual({
      refine: { parameters: { connection: 'subscription', timeoutMs: 4000 } },
    });
    form.stages.implement.harness = 'codex';
    form.stages.implement.model = 'gpt-fixture';
    expect(buildPipelineRequest(form, pipeline)).toMatchObject({
      implement: { harness: 'codex', parameters: { timeoutMs: 4000 } },
    });
  });
  it.each(
    ['claude', 'claude-code'].flatMap((harness) =>
      (['refine', 'implement', 'review', 'rework'] as const).flatMap((phase) =>
        ['inline', 'override'].map((source) => ({ harness, phase, source })),
      ),
    ),
  )(
    'preserves the saved API deadline for $harness $phase model edits from $source',
    ({ harness, phase, source }) => {
      const manager = createDatabaseManager({ dbPath: ':memory:' });
      try {
        new MigrationRunner(manager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
        const store = new PipelineStore(manager.getDatabase());
        const parameters = { connection: 'api', timeoutMs: 4000 };
        const stage = { harness, model: 'api-old', ...(source === 'inline' ? { parameters } : {}) };
        const original = store.createPipeline({
          name: 'API deadline',
          refine: stage,
          implement: stage,
          review: stage,
          rework: stage,
          ...(source === 'override' ? { stageOverrides: { [phase]: parameters } } : {}),
        });
        const form = formFromPipeline(original);
        form.stages[phase].model = 'api-new';
        const request = buildPipelineRequest(form, original);
        expect(request).toMatchObject({ [phase]: { parameters } });
        store.updatePipeline(original.id, request as UpdatePipelineInput);
        expect(store.getPipeline(original.id)![phase]).toMatchObject({
          model: 'api-new',
          parameters,
        });
      } finally {
        manager.close();
      }
    },
  );
  it('keeps legacy Claude aliases and their own verification metadata visible in every phase', () => {
    const stage = { harness: 'claude-code', model: 'legacy-only', effort: 'low' };
    render(
      <PipelineEditor
        pipeline={{
          id: 'legacy',
          name: 'Legacy',
          refine: stage,
          implement: stage,
          review: stage,
          rework: stage,
        }}
        catalog={[
          { ...catalog[0]!, efforts: ['low', 'high'] },
          {
            harness: 'claude-code',
            models: [{ model: 'legacy-only', verificationStatus: 'verified' }],
          },
        ]}
        onSaved={() => {}}
        onCancel={() => {}}
      />,
    );
    for (const phase of ['refine', 'implement', 'review', 'rework']) {
      const select = screen.getByTestId(`stage-${phase}-model`) as HTMLSelectElement;
      expect(Array.from(select.options).map((option) => option.value)).toContain('legacy-only');
      expect(select.selectedOptions[0]!.textContent).toContain('verified');
      expect(
        Array.from((screen.getByTestId(`stage-${phase}-effort`) as HTMLSelectElement).options).map(
          (option) => option.value,
        ),
      ).toContain('high');
    }
  });
  it('keeps canonical API capabilities authoritative for a legacy Claude harness', () => {
    const apiModel = { ...catalog[0]!.models[1]!, efforts: [] };
    const aliasCatalog = [
      { ...catalog[0]!, efforts: ['high'], models: [apiModel] },
      { harness: 'claude-code', models: [{ model: apiModel.model }] },
    ];
    expect(modelOptions(aliasCatalog, 'claude-code')).toEqual([apiModel]);
    expect(effortOptions(aliasCatalog, 'claude-code', apiModel.model)).toEqual([]);
  });
  it('clears an incompatible inherited effort when switching to an API connection', () => {
    const stage = { harness: 'claude', model: 'opus', effort: 'high' };
    const pipeline = {
      id: 'p',
      name: 'Max',
      refine: stage,
      implement: stage,
      review: stage,
      rework: stage,
    };
    const form = formFromPipeline(pipeline);
    form.stages.refine.connection = 'api';
    form.stages.refine.model = 'claude-fixture';
    form.stages.refine.effort = '';
    expect(staleEffortProblem(form, pipeline, catalog)).toBeNull();
    expect(buildPipelineRequest(form, pipeline)).toMatchObject({
      refine: { effort: null, parameters: { connection: 'api' } },
    });
  });
  it('verifies the exact scoped API catalog ID and effort', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ data: { ...catalog[0]!.models[1], verificationStatus: 'verified' } }),
        ),
      );
    vi.stubGlobal('fetch', fetchFn);
    render(<PipelineEditor catalog={catalog} onSaved={() => {}} onCancel={() => {}} />);
    fireEvent.change(screen.getByTestId('stage-refine-connection'), { target: { value: 'api' } });
    fireEvent.change(screen.getByTestId('stage-refine-model'), {
      target: { value: 'claude-fixture' },
    });
    fireEvent.click(screen.getByTestId('stage-refine-verify-api'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('verified'));
    expect(JSON.parse(fetchFn.mock.calls[0]![1].body)).toEqual({
      harness: 'claude',
      model: 'claude:api:claude-fixture',
    });
  });
  it('shows failed discovery, last successful freshness and separate billing', async () => {
    const connections = catalog[0]!.connections!.map((entry) =>
      entry.id === 'api'
        ? {
            ...entry,
            discovery: {
              online: false,
              checkedAt: '2026-10-10',
              error: 'rate limited',
              modelIds: ['claude-fixture'],
            },
            lastSuccessfulAt: '2026-10-09',
          }
        : entry,
    );
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ data: connections })));
    render(<ClaudeConnectionsView fetchFn={fetchFn} />);
    await waitFor(() =>
      expect(screen.getByTestId('claude-connection-api').textContent).toContain('rate limited'),
    );
    expect(screen.getByTestId('claude-connection-api').textContent).toContain('2026-10-09');
    expect(screen.getByTestId('claude-connection-api').textContent).toContain('API billing');
    expect(screen.getByTestId('claude-connection-subscription').textContent).toContain(
      'subscription',
    );
  });
});
