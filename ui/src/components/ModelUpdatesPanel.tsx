import React, { useEffect, useRef, useState } from 'react';
import {
  modelUpdateSuggestions,
  type ModelDiscoverySource,
  type ModelUpdateSuggestion,
  type UpdateStage,
} from '../../../src/types/modelUpdates.js';
import type { EditorCatalogHarness, EditorCatalogModel } from './PipelineEditor.js';

export interface ModelUpdatesCatalog {
  harnesses: EditorCatalogHarness[];
  sources?: ModelDiscoverySource[];
  lastAttemptAt?: string;
  refreshing?: boolean;
  errors?: Array<{ harness: string; error: string }>;
}
export interface UpdatePipelineView {
  id: string;
  name: string;
  stages: Record<string, UpdateStage>;
}
export interface ModelUpdatesPanelProps {
  catalog: ModelUpdatesCatalog;
  automatic?: boolean;
  pipelines?: UpdatePipelineView[];
  onCatalog: (catalog: ModelUpdatesCatalog) => void;
  onOpenPipeline?: (id: string) => void;
  onApply?: (phase: string, suggestion: ModelUpdateSuggestion) => void;
  testId: string;
}
const fingerprint = (entry: EditorCatalogModel | undefined) =>
  JSON.stringify([entry?.capabilities, entry?.efforts, entry?.stale]);

/** Refreshing and verifying change catalog evidence. Only Apply changes an editor stage. */
export function ModelUpdatesPanel({
  catalog,
  automatic = false,
  pipelines = [],
  onCatalog,
  onOpenPipeline,
  onApply,
  testId,
}: ModelUpdatesPanelProps): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const current = useRef(catalog);
  current.current = catalog;
  const mounted = useRef(true);
  const checked = useRef(false);
  const callbacks = useRef(onCatalog);
  callbacks.current = onCatalog;
  const refresh = async (auto: boolean) => {
    if (!mounted.current) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/harnesses/models/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(auto ? { automatic: true } : {}),
      });
      if (!response.ok) throw new Error('Model update check failed; retry or check the daemon');
      const data = ((await response.json()) as { data: ModelUpdatesCatalog }).data;
      if (!Array.isArray(data?.harnesses))
        throw new Error('The daemon returned an invalid catalog');
      if (mounted.current) {
        callbacks.current(data);
        setMessage(
          `${(data.sources ?? []).reduce((sum, source) => sum + source.newModelIds.length, 0)} newly reported models. Pipeline changes require Apply and Save.`,
        );
      }
    } catch (failure) {
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : 'Model update check failed');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  useEffect(() => {
    mounted.current = true;
    if (automatic && !checked.current) {
      checked.current = true;
      void refresh(true);
    }
    return () => {
      mounted.current = false;
    };
    // Callbacks/catalog stay current through refs; a form edit never initiates another check.
  }, [automatic]);
  const verify = async (suggestion: ModelUpdateSuggestion) => {
    const before = current.current.harnesses
      .find((entry) => entry.harness === suggestion.catalogHarness)
      ?.models.find((entry) => entry.model === suggestion.catalogModel);
    const expected = fingerprint(before);
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/harnesses/models/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          harness: suggestion.catalogHarness,
          model: suggestion.catalogModel,
          ...(suggestion.effort ? { effort: suggestion.effort } : {}),
        }),
      });
      if (!response.ok)
        throw new Error('Verification failed; refresh the catalog or check CLI authentication');
      const verified = ((await response.json()) as { data: EditorCatalogModel }).data;
      const latest = current.current;
      const row = latest.harnesses
        .find((entry) => entry.harness === suggestion.catalogHarness)
        ?.models.find((entry) => entry.model === suggestion.catalogModel);
      if (fingerprint(row) !== expected || fingerprint(verified) !== expected)
        throw new Error(
          'The model route/settings changed during verification; refresh and verify again',
        );
      if (mounted.current) {
        callbacks.current({
          ...latest,
          harnesses: latest.harnesses.map((entry) =>
            entry.harness === suggestion.catalogHarness
              ? {
                  ...entry,
                  models: entry.models.map((model) =>
                    model.model === suggestion.catalogModel ? verified : model,
                  ),
                }
              : entry,
          ),
        });
        setMessage(
          verified.verificationStatus === 'verified'
            ? 'Selected model and effort verified; Apply updates the editor, then Save persists it.'
            : `Model verification rejected: ${verified.verificationError ?? 'check account access and settings'}`,
        );
      }
    } catch (failure) {
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : 'Verification failed');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const suggestions = pipelines.flatMap((pipeline) =>
    Object.entries(pipeline.stages).flatMap(([phase, stage]) =>
      modelUpdateSuggestions(stage, catalog).map((suggestion) => ({ pipeline, phase, suggestion })),
    ),
  );
  return (
    <section data-testid={testId} aria-label="Model updates" className="cockpit-card">
      <h3>Model updates</h3>
      <button
        type="button"
        data-testid={`${testId}-check`}
        disabled={busy}
        onClick={() => void refresh(false)}
      >
        {busy ? 'Checking models…' : 'Check for model updates'}
      </button>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {catalog.lastAttemptAt && (
        <p>
          Last check: {catalog.lastAttemptAt}
          {catalog.refreshing ? ' · in progress' : ''}
        </p>
      )}
      {(catalog.sources ?? []).length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Source</th>
              <th>Last successful listing</th>
              <th>Status</th>
              <th>New models</th>
            </tr>
          </thead>
          <tbody>
            {catalog.sources!.map((source) => (
              <tr key={source.id} data-testid={`${testId}-source-${source.id}`}>
                <td>{source.name}</td>
                <td>
                  {source.lastSuccessfulAt ?? 'No successful listing'}
                  {source.upstreamFetchedAt && <span> · upstream {source.upstreamFetchedAt}</span>}
                </td>
                <td>
                  {source.error ??
                    (source.fresh
                      ? 'Current listing · execution checked separately'
                      : 'Freshness unestablished; retry check')}
                </td>
                <td>
                  {source.newModelIds
                    .map((id) => {
                      const row = catalog.harnesses
                        .flatMap((entry) => entry.models)
                        .find((entry) => entry.model === id);
                      return (
                        row?.capabilities?.claudeRoute?.apiModel ??
                        row?.capabilities?.localRoute?.apiModel ??
                        id
                      );
                    })
                    .join(', ') || 'None'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {(catalog.errors ?? []).map((entry, index) => (
        <p key={index}>
          {entry.harness}: {entry.error}
        </p>
      ))}
      {suggestions.length > 0 && (
        <ul>
          {suggestions.map(({ pipeline, phase, suggestion }) => (
            <li
              key={`${pipeline.id}:${phase}:${suggestion.catalogModel}`}
              data-testid={`${testId}-suggestion-${pipeline.id}-${phase}-${suggestion.catalogModel}`}
            >
              <b>
                {pipeline.name} · {phase}
              </b>
              : {suggestion.currentModel} → {suggestion.proposedModel} · {suggestion.kind} ·{' '}
              {suggestion.route}. {suggestion.reason}.
              {suggestion.effort && <span> Proposed effort: {suggestion.effort}.</span>}
              {suggestion.clearEffort && <span> Saved effort will be cleared.</span>}
              <span>
                {' '}
                {suggestion.verified ? 'Model/effort verified' : 'Execution access unverified'}.
              </span>
              {suggestion.blocked && <p>{suggestion.blocked}</p>}
              {onOpenPipeline && (
                <button type="button" onClick={() => onOpenPipeline(pipeline.id)}>
                  Review in editor
                </button>
              )}
              {onApply && (
                <>
                  <button
                    type="button"
                    disabled={busy || Boolean(suggestion.blocked)}
                    onClick={() => void verify(suggestion)}
                  >
                    Verify candidate
                  </button>
                  <button
                    type="button"
                    disabled={busy || Boolean(suggestion.blocked) || !suggestion.verified}
                    onClick={() => {
                      const latest = modelUpdateSuggestions(
                        pipeline.stages[phase]!,
                        current.current,
                      ).find(
                        (candidate) =>
                          candidate.catalogModel === suggestion.catalogModel &&
                          candidate.verified &&
                          !candidate.blocked,
                      );
                      if (latest) onApply(phase, latest);
                      else
                        setError(
                          'The source is no longer fresh or verified; check for updates and verify again',
                        );
                    }}
                  >
                    Apply to {phase}
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {catalog.sources?.length && !suggestions.length ? (
        <p>
          No supported upgrade relation found. Other advertised models remain available for explicit
          selection.
        </p>
      ) : null}
    </section>
  );
}
