// @vitest-environment happy-dom
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PipelineEditor } from '../ui/src/components/PipelineEditor.js';
import {
  ModelUpdatesPanel,
  type ModelUpdatesCatalog,
} from '../ui/src/components/ModelUpdatesPanel.js';
import type { PipelineView } from '../ui/src/components/PipelineListView.js';
import { createDatabaseManager } from '../src/db/connection.js';
import { DEFAULT_MIGRATIONS, MigrationRunner } from '../src/db/index.js';
import { PipelineStore } from '../src/db/pipelines.js';
import type { UpdatePipelineInput } from '../src/db/types.js';

const phases = ['refine', 'implement', 'review', 'rework'] as const;
const old = 'claude-haiku-5';
const next = 'claude-haiku-5-5';
const key = `claude:api:${next}`;
function listing(): ModelUpdatesCatalog {
  const at = new Date().toISOString();
  return {
    harnesses: [
      {
        harness: 'claude',
        efforts: ['high'],
        sandboxModes: ['sandbox'],
        connections: [{ id: 'api', name: 'API', billingMode: 'api', status: 'configured' }],
        models: [old, next].map((apiModel) => ({
          model: `claude:api:${apiModel}`,
          efforts: ['low'],
          verificationStatus: 'unverified',
          capabilities: {
            provider: 'anthropic',
            claudeRoute: { connectionId: 'api', apiModel, revision: 'revision' },
          },
        })),
      },
    ],
    sources: [
      {
        id: 'claude:api',
        name: 'API',
        harness: 'claude',
        checkedAt: at,
        lastSuccessfulAt: at,
        complete: true,
        fresh: true,
        modelIds: [`claude:api:${old}`, key],
        newModelIds: [key],
      },
    ],
    lastAttemptAt: at,
  };
}
function Editor({ pipeline }: { pipeline: PipelineView }) {
  const [catalog, setCatalog] = useState(listing());
  return (
    <PipelineEditor
      pipeline={pipeline}
      catalog={catalog.harnesses}
      modelUpdates={catalog}
      onModelCatalog={setCatalog}
      skills={[{ key: 'custom', name: 'Custom' }]}
      onSaved={() => {}}
      onCancel={() => {}}
    />
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe('model update owner controls', () => {
  it.each([
    [false, 'unverified'],
    [false, 'verified'],
    [{ supported: false }, 'unverified'],
    [{ supported: false }, 'verified'],
  ])('excludes API tool_call %j with %s evidence across every phase', (tool_call, status) => {
    const updates = listing();
    const bad = updates.harnesses[0]!.models[1]!;
    bad.capabilities!.nativeCapabilities = { tool_call };
    bad.verificationStatus = String(status);
    bad.verifiedEffort = null;
    const sibling = {
      ...bad,
      model: 'claude:api:claude-haiku-5-6',
      verificationStatus: 'unverified',
      capabilities: {
        ...bad.capabilities!,
        nativeCapabilities: { tool_call: { supported: true } },
        claudeRoute: { ...bad.capabilities!.claudeRoute!, apiModel: 'claude-haiku-5-6' },
      },
    };
    updates.harnesses[0]!.models.push(sibling);
    updates.sources![0]!.modelIds.push(sibling.model);
    const apply = vi.fn();
    render(
      <ModelUpdatesPanel
        catalog={updates}
        testId="api-tools"
        onCatalog={() => {}}
        onApply={apply}
        pipelines={[
          {
            id: 'p',
            name: 'P',
            stages: Object.fromEntries(
              phases.map((phase) => [
                phase,
                { harness: 'claude', model: old, parameters: { connection: 'api' } },
              ]),
            ),
          },
        ]}
      />,
    );
    for (const phase of phases) {
      expect(screen.queryByTestId(`api-tools-suggestion-p-${phase}-${key}`)).toBeNull();
      const row = screen.getByTestId(`api-tools-suggestion-p-${phase}-${sibling.model}`);
      expect(within(row).getByText('Verify candidate')).toBeTruthy();
      expect((within(row).getByText(`Apply to ${phase}`) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(apply).not.toHaveBeenCalled();
  });
  it.each([false, { supported: false }])(
    'rechecks API tool_call %j at Apply in a cached panel',
    async (tool_call) => {
      const updates = listing();
      const candidate = updates.harnesses[0]!.models[1]!;
      candidate.verificationStatus = 'verified';
      candidate.verifiedEffort = null;
      const apply = vi.fn();
      render(
        <ModelUpdatesPanel
          catalog={updates}
          testId="api-apply"
          onCatalog={() => {}}
          onApply={apply}
          pipelines={[
            {
              id: 'p',
              name: 'P',
              stages: {
                refine: { harness: 'claude', model: old, parameters: { connection: 'api' } },
              },
            },
          ]}
        />,
      );
      candidate.capabilities!.nativeCapabilities = { tool_call };
      fireEvent.click(screen.getByText('Apply to refine'));
      await screen.findByText(/source is no longer fresh or verified/);
      expect(apply).not.toHaveBeenCalled();
    },
  );
  it.each(['missing', 'invalid', 'future', 'expired'])(
    'rechecks %s Codex upstream evidence at Apply in an open editor',
    async (state) => {
      const at = Date.now();
      const time = new Date(at).toISOString();
      const updates: ModelUpdatesCatalog = {
        harnesses: [
          {
            harness: 'codex',
            models: [
              { model: 'old', capabilities: { provider: 'openai', upgradeTarget: 'new' } },
              {
                model: 'new',
                verificationStatus: 'verified',
                verifiedEffort: 'high',
                efforts: ['high'],
              },
            ],
          },
        ],
        sources: [
          {
            id: 'codex:native',
            name: 'Codex',
            harness: 'codex',
            checkedAt: time,
            lastSuccessfulAt: time,
            upstreamFetchedAt: new Date(at - 14 * 60 * 1000).toISOString(),
            complete: true,
            fresh: true,
            modelIds: ['old', 'new'],
            newModelIds: [],
          },
        ],
      };
      const apply = vi.fn();
      render(
        <ModelUpdatesPanel
          catalog={updates}
          testId="codex-updates"
          onCatalog={() => {}}
          onApply={apply}
          pipelines={[
            {
              id: 'p',
              name: 'P',
              stages: { refine: { harness: 'codex', model: 'old', effort: 'high' } },
            },
          ]}
        />,
      );
      if (state === 'missing') delete updates.sources![0]!.upstreamFetchedAt;
      else if (state === 'invalid') updates.sources![0]!.upstreamFetchedAt = 'bad';
      else if (state === 'future')
        updates.sources![0]!.upstreamFetchedAt = new Date(at + 1000).toISOString();
      else vi.spyOn(Date, 'now').mockReturnValue(at + 2 * 60 * 1000);
      fireEvent.click(screen.getByText('Apply to refine'));
      await screen.findByText(/source is no longer fresh/);
      expect(apply).not.toHaveBeenCalled();
    },
  );
  it('offers a compatible provider upgrade and excludes a tool-incompatible sibling', () => {
    const time = new Date().toISOString();
    const apply = vi.fn();
    const updates: ModelUpdatesCatalog = {
      harnesses: [
        {
          harness: 'opencode',
          models: ['old', 'text-only', 'tools'].map((name) => ({
            model: `p/${name}`,
            capabilities: {
              provider: 'p',
              family: 'family',
              releaseDate: name === 'old' ? '2026-01-01' : '2026-10-01',
              toolCall: name !== 'text-only',
            },
          })),
        },
      ],
      sources: [
        {
          id: 'opencode:p',
          name: 'p',
          harness: 'opencode',
          checkedAt: time,
          lastSuccessfulAt: time,
          complete: true,
          fresh: true,
          modelIds: ['p/old', 'p/text-only', 'p/tools'],
          newModelIds: [],
        },
      ],
    };
    render(
      <ModelUpdatesPanel
        catalog={updates}
        testId="provider-updates"
        onCatalog={() => {}}
        onApply={apply}
        pipelines={[
          { id: 'p', name: 'P', stages: { refine: { harness: 'opencode', model: 'p/old' } } },
        ]}
      />,
    );
    expect(screen.queryByTestId('provider-updates-suggestion-p-refine-p/text-only')).toBeNull();
    expect(
      within(screen.getByTestId('provider-updates-suggestion-p-refine-p/tools')).getByText(
        'Verify candidate',
      ),
    ).toBeTruthy();
    expect(apply).not.toHaveBeenCalled();
  });
  it('rechecks source age at Apply when an editor has been left open', async () => {
    const updates = listing();
    const candidate = updates.harnesses[0]!.models[1]!;
    candidate.verificationStatus = 'verified';
    candidate.verifiedEffort = null;
    const apply = vi.fn();
    render(
      <ModelUpdatesPanel
        catalog={updates}
        testId="aged-updates"
        onCatalog={() => {}}
        onApply={apply}
        pipelines={[
          {
            id: 'p',
            name: 'P',
            stages: {
              refine: { harness: 'claude', model: old, parameters: { connection: 'api' } },
            },
          },
        ]}
      />,
    );
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
    fireEvent.click(screen.getByText('Apply to refine'));
    await screen.findByText(/source is no longer fresh/);
    expect(apply).not.toHaveBeenCalled();
  });
  it.each(phases)(
    'preserves unsaved edits and API deadlines while verifying/applying/saving %s',
    async (phase) => {
      const manager = createDatabaseManager({ dbPath: ':memory:' });
      try {
        new MigrationRunner(manager.getDatabase(), DEFAULT_MIGRATIONS).runPendingMigrations();
        const store = new PipelineStore(manager.getDatabase());
        const stage = {
          harness: 'claude',
          model: old,
          effort: 'high',
          skill: 'custom',
          parameters: { connection: 'api', timeoutMs: 4000 },
        };
        const pipeline = store.createPipeline({
          name: 'Existing',
          description: 'Original',
          refine: stage,
          implement: stage,
          review: stage,
          rework: stage,
        });
        const snapshot = JSON.parse(JSON.stringify(pipeline));
        let saved = false;
        const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith('/refresh')) return new Response(JSON.stringify({ data: listing() }));
          if (url.endsWith('/verify')) {
            expect(JSON.parse(String(init?.body))).toEqual({
              harness: 'claude',
              model: key,
              effort: 'low',
            });
            return new Response(
              JSON.stringify({
                data: {
                  ...listing().harnesses[0]!.models[1],
                  verificationStatus: 'verified',
                  verifiedEffort: 'low',
                },
              }),
            );
          }
          expect(init?.method).toBe('PUT');
          store.updatePipeline(pipeline.id, JSON.parse(String(init?.body)) as UpdatePipelineInput);
          saved = true;
          return new Response(JSON.stringify({ data: store.getPipeline(pipeline.id) }));
        });
        vi.stubGlobal('fetch', fetcher);
        render(<Editor pipeline={pipeline} />);
        await screen.findByText(/newly reported models/);
        fireEvent.change(screen.getByTestId('pipeline-editor-name'), {
          target: { value: 'Unsaved name' },
        });
        fireEvent.change(screen.getByTestId('pipeline-editor-description'), {
          target: { value: 'Unsaved description' },
        });
        fireEvent.click(screen.getByTestId('editor-model-updates-check'));
        await waitFor(() =>
          expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/refresh'))).toHaveLength(2),
        );
        const item = await screen.findByTestId(
          `editor-model-updates-suggestion-${pipeline.id}-${phase}-${key}`,
        );
        expect((screen.getByTestId('pipeline-editor-name') as HTMLInputElement).value).toBe(
          'Unsaved name',
        );
        expect((screen.getByTestId(`stage-${phase}-model`) as HTMLSelectElement).value).toBe(old);
        expect((within(item).getByText(`Apply to ${phase}`) as HTMLButtonElement).disabled).toBe(
          true,
        );
        fireEvent.click(within(item).getByText('Verify candidate'));
        await waitFor(() =>
          expect(
            (
              within(
                screen.getByTestId(
                  `editor-model-updates-suggestion-${pipeline.id}-${phase}-${key}`,
                ),
              ).getByText(`Apply to ${phase}`) as HTMLButtonElement
            ).disabled,
          ).toBe(false),
        );
        fireEvent.click(
          within(
            screen.getByTestId(`editor-model-updates-suggestion-${pipeline.id}-${phase}-${key}`),
          ).getByText(`Apply to ${phase}`),
        );
        expect(saved).toBe(false);
        expect(store.getPipeline(pipeline.id)![phase].model).toBe(old);
        expect((screen.getByTestId(`stage-${phase}-model`) as HTMLSelectElement).value).toBe(next);
        expect((screen.getByTestId(`stage-${phase}-effort`) as HTMLSelectElement).value).toBe(
          'low',
        );
        fireEvent.click(screen.getByTestId('pipeline-editor-save'));
        await waitFor(() => expect(saved).toBe(true));
        const result = store.getPipeline(pipeline.id)!;
        expect(result).toMatchObject({
          name: 'Unsaved name',
          description: 'Unsaved description',
          [phase]: {
            model: next,
            effort: 'low',
            skill: 'custom',
            parameters: { connection: 'api', timeoutMs: 4000 },
          },
        });
        for (const other of phases.filter((name) => name !== phase))
          expect(result[other]).toEqual(pipeline[other]);
        expect(snapshot[phase].model).toBe(old);
      } finally {
        manager.close();
      }
    },
  );
  it('shows pending progress and per-source failures without losing retained catalog', async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((done) => {
            resolve = done;
          }),
      ),
    );
    const updates = listing();
    const callback = vi.fn();
    render(<ModelUpdatesPanel catalog={updates} testId="test-updates" onCatalog={callback} />);
    fireEvent.click(screen.getByTestId('test-updates-check'));
    expect(screen.getByText('Checking models…')).toBeTruthy();
    const failed = {
      ...updates,
      sources: updates.sources!.map((source) => ({
        ...source,
        complete: false,
        fresh: false,
        error: 'Authentication unavailable; sign in and retry',
      })),
    };
    resolve(new Response(JSON.stringify({ data: failed })));
    await waitFor(() => expect(callback).toHaveBeenCalledWith(failed));
    expect(updates.harnesses[0]!.models).toHaveLength(2);
  });
  it('rejects late verification when discovery metadata changes', async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((done) => {
            resolve = done;
          }),
      ),
    );
    const updates = listing();
    const callback = vi.fn();
    const props = {
      testId: 'late-updates',
      onCatalog: callback,
      onApply: vi.fn(),
      pipelines: [
        {
          id: 'p',
          name: 'P',
          stages: { refine: { harness: 'claude', model: old, parameters: { connection: 'api' } } },
        },
      ],
    };
    const view = render(<ModelUpdatesPanel catalog={updates} {...props} />);
    fireEvent.click(screen.getByText('Verify candidate'));
    const changed = listing();
    changed.harnesses[0]!.models[1]!.capabilities!.claudeRoute!.revision = 'changed';
    view.rerender(<ModelUpdatesPanel catalog={changed} {...props} />);
    resolve(
      new Response(
        JSON.stringify({
          data: {
            ...updates.harnesses[0]!.models[1],
            verificationStatus: 'verified',
            verifiedEffort: null,
          },
        }),
      ),
    );
    await screen.findByText(/changed during verification/);
    expect(callback).not.toHaveBeenCalled();
  });
});
