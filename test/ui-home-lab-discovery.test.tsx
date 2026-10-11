// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PipelineEditor,
  buildPipelineRequest,
  formFromPipeline,
  type EditorCatalogHarness,
} from '../ui/src/components/PipelineEditor.js';
import { HomeLabServerEditor } from '../ui/src/components/HomeLabServerEditor.js';
import { stageModelWarning, type PipelineView } from '../ui/src/components/PipelineListView.js';
const catalog: EditorCatalogHarness[] = [
  {
    harness: 'homelab',
    servers: [
      { id: 'a', name: 'Server A', url: 'http://a:8080/v1', discovery: { online: true } },
      { id: 'b', name: 'Server B', url: 'http://b:8080/v1', discovery: { online: true } },
    ],
    models: ['a', 'b'].map((id) => ({
      model: `local:${id}:shared`,
      displayName: `${id} shared`,
      verificationStatus: 'unverified',
      capabilities: {
        provider: id,
        localRoute: { serverId: id, endpointUrl: `http://${id}:8080/v1`, apiModel: 'shared' },
      },
    })),
  },
];
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
describe('home lab pipeline and registry controls', () => {
  it.each(['endpointUrl', 'baseUrl'] as const)(
    'displays and verifies the effective endpoint ahead of conflicting %s without false warnings',
    async (alias) => {
      const stage = {
        harness: 'homelab',
        model: 'shared',
        parameters: { server: 'a', endpoint: 'http://A:8080/', [alias]: 'http://b:8080/v1' },
      };
      const pipeline = { id: 'p', name: 'Aliases', refine: stage };
      const verifiedCatalog = structuredClone(catalog);
      verifiedCatalog[0]!.models[0]!.verificationStatus = 'verified';
      expect(stageModelWarning(stage, verifiedCatalog)).toBeNull();
      expect(
        stageModelWarning(
          { ...stage, parameters: { ...stage.parameters, endpoint: 'http://changed:8080' } },
          verifiedCatalog,
        ),
      ).toContain('endpoint changed');
      const fetchFn = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ data: verifiedCatalog[0]!.models[0] })),
      );
      vi.stubGlobal('fetch', fetchFn);
      render(
        <PipelineEditor
          pipeline={pipeline}
          catalog={verifiedCatalog}
          onSaved={() => {}}
          onCancel={() => {}}
        />,
      );
      expect(screen.getByTestId('stage-refine-local-endpoint').textContent).toContain(
        'http://A:8080/',
      );
      fireEvent.click(screen.getByTestId('stage-refine-verify-local'));
      await waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
      expect(JSON.parse(fetchFn.mock.calls[0]![1]!.body as string)).toEqual({
        harness: 'homelab',
        model: 'local:a:shared',
      });
      expect(buildPipelineRequest(formFromPipeline(pipeline), pipeline)).toEqual({});
    },
  );
  it('retries a failed local test after closing and reopening the unsaved editor', async () => {
    let current = structuredClone(catalog);
    let attempts = 0;
    const fetchFn = vi.fn(async () => {
      const entry = {
        ...current[0]!.models[0]!,
        verificationStatus: ++attempts === 1 ? 'failed' : 'verified',
      };
      return new Response(JSON.stringify({ data: entry }));
    });
    vi.stubGlobal('fetch', fetchFn);
    const props = {
      onSaved: () => {},
      onCancel: () => {},
      onCatalogEntry: (_harness: string, entry: (typeof current)[0]['models'][0]) => {
        current = [{ ...current[0]!, models: [entry, current[0]!.models[1]!] }];
      },
    };
    const choose = () => {
      fireEvent.change(screen.getByTestId('stage-refine-harness'), {
        target: { value: 'homelab' },
      });
      fireEvent.change(screen.getByTestId('stage-refine-server'), { target: { value: 'a' } });
      fireEvent.change(screen.getByTestId('stage-refine-model'), { target: { value: 'shared' } });
    };
    const first = render(<PipelineEditor catalog={current} {...props} />);
    choose();
    fireEvent.click(screen.getByTestId('stage-refine-verify-local'));
    await waitFor(() => expect(current[0]!.models[0]!.verificationStatus).toBe('failed'));
    first.unmount();
    render(<PipelineEditor catalog={current} {...props} />);
    const picker = screen.getByTestId('stage-refine-model') as HTMLSelectElement;
    fireEvent.change(screen.getByTestId('stage-refine-harness'), { target: { value: 'homelab' } });
    fireEvent.change(screen.getByTestId('stage-refine-server'), { target: { value: 'a' } });
    expect(picker.querySelector<HTMLOptionElement>('option[value="shared"]')!.disabled).toBe(false);
    fireEvent.change(picker, { target: { value: 'shared' } });
    expect((screen.getByTestId('stage-refine-verify-local') as HTMLButtonElement).disabled).toBe(
      false,
    );
    fireEvent.click(screen.getByTestId('stage-refine-verify-local'));
    await waitFor(() => expect(current[0]!.models[0]!.verificationStatus).toBe('verified'));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it('offers distinct servers with the same model and sends exact endpoint/model parameters', () => {
    render(<PipelineEditor catalog={catalog} onSaved={() => {}} onCancel={() => {}} />);
    fireEvent.change(screen.getByTestId('stage-refine-harness'), { target: { value: 'homelab' } });
    fireEvent.change(screen.getByTestId('stage-refine-server'), { target: { value: 'b' } });
    fireEvent.change(screen.getByTestId('stage-refine-model'), { target: { value: 'shared' } });
    expect((screen.getByTestId('stage-refine-model') as HTMLSelectElement).value).toBe('shared');
    expect(screen.getByTestId('stage-refine-local-endpoint').textContent).toContain(
      'http://b:8080/v1',
    );
  });
  it('keeps unchanged selections and changes routes without losing a saved time limit', () => {
    const stage = {
      harness: 'homelab',
      model: 'shared',
      parameters: { server: 'a', endpointUrl: 'http://a:8080/v1', timeoutMs: 3000 },
    };
    const pipeline: PipelineView = {
      id: 'p',
      name: 'Local',
      refine: stage,
      implement: stage,
      review: stage,
      rework: stage,
    };
    const form = formFromPipeline(pipeline);
    expect(buildPipelineRequest(form, pipeline)).toEqual({});
    form.stages.refine.localServer = 'b';
    form.stages.refine.localEndpoint = 'http://b:8080/v1';
    expect(buildPipelineRequest(form, pipeline)).toEqual({
      refine: { parameters: { server: 'b', endpointUrl: 'http://b:8080/v1', timeoutMs: 3000 } },
    });
  });
  it('flags a missing model without rewriting its saved selection', () => {
    const stage = {
      harness: 'homelab',
      model: 'gone',
      parameters: { server: 'a', endpointUrl: 'http://a:8080/v1' },
    };
    expect(stageModelWarning(stage, catalog)).toContain('no longer advertised');
    expect(stage.model).toBe('gone');
  });
  it('registers an endpoint and keeps an existing ID immutable during edit', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ data: {} }), { status: 201 }));
    const saved = vi.fn(async () => {});
    render(
      <HomeLabServerEditor
        servers={[{ server: 'a', url: 'http://a:8080/v1' }]}
        fetchFn={fetchFn}
        onSaved={saved}
      />,
    );
    fireEvent.click(screen.getByText('Register server'));
    fireEvent.change(screen.getByLabelText('Stable server ID'), { target: { value: 'new' } });
    fireEvent.change(screen.getByLabelText('Server name'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Server endpoint'), {
      target: { value: 'http://new:8080' },
    });
    fireEvent.click(screen.getByText('Save server'));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(fetchFn.mock.calls[0]).toEqual([
      '/api/homelab/servers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'new', name: 'New', url: 'http://new:8080' }),
      },
    ]);
    fireEvent.click(screen.getByTestId('edit-server-a'));
    expect((screen.getByLabelText('Stable server ID') as HTMLInputElement).disabled).toBe(true);
  });
});
