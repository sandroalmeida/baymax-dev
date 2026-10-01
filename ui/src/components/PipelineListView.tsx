import React, { useCallback, useEffect, useState } from 'react';

export const PIPELINE_STAGES = ['refine', 'implement', 'review', 'rework'] as const;
export type PipelineStageName = (typeof PIPELINE_STAGES)[number];

export interface PipelineStageView {
  harness: string;
  model: string;
  effort?: string;
}

/** A pipeline as `GET /api/pipelines?includeArchived=true` returns it. */
export interface PipelineView {
  id: string;
  name: string;
  description?: string;
  isDefault?: boolean;
  maxReviewRounds?: number;
  archivedAt?: string;
  refine?: PipelineStageView;
  implement?: PipelineStageView;
  review?: PipelineStageView;
  rework?: PipelineStageView;
}

interface CatalogModel {
  model: string;
  verificationStatus?: string;
  verificationError?: string;
  stale?: boolean;
}

interface CatalogHarness {
  harness: string;
  models: CatalogModel[];
}

/** Why a stage's model needs attention, from the model catalog; null when nothing is wrong. */
export function stageModelWarning(
  stage: PipelineStageView | undefined,
  catalog: CatalogHarness[],
): string | null {
  if (!stage) return null;
  const entry = catalog
    .find((harness) => harness.harness === stage.harness)
    ?.models.find((model) => model.model === stage.model);
  if (!entry) return null;
  if (entry.verificationStatus === 'failed') {
    return `Model failed verification${entry.verificationError ? `: ${entry.verificationError}` : ''}`;
  }
  if (entry.stale) return 'Model is no longer reported by its harness';
  return null;
}

async function errorText(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message ?? `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

export interface PipelineListViewProps {
  /** Called after an action changed the pipelines, so other views (the queue) reload them. */
  onChanged?: () => void;
}

/** The Pipelines tab: every pipeline with its stages, plus clone, set default and restore. */
export function PipelineListView({ onChanged }: PipelineListViewProps): React.JSX.Element {
  const [pipelines, setPipelines] = useState<PipelineView[]>([]);
  const [catalog, setCatalog] = useState<CatalogHarness[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/pipelines?includeArchived=true');
      if (!response.ok) throw new Error(await errorText(response));
      setPipelines(((await response.json()) as { data: PipelineView[] }).data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
    // The catalog only adds warnings; the list stands without it.
    try {
      const response = await fetch('/api/harnesses/models');
      if (response.ok) {
        setCatalog(
          ((await response.json()) as { data: { harnesses: CatalogHarness[] } }).data.harnesses,
        );
      }
    } catch {
      setCatalog([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (url: string, body?: unknown) => {
    setBusy(true);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      if (!response.ok) throw new Error(await errorText(response));
      setActionError(null);
      await load();
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const active = pipelines.filter((pipeline) => !pipeline.archivedAt);
  const archived = pipelines.filter((pipeline) => pipeline.archivedAt);
  const id = (pipeline: PipelineView) => encodeURIComponent(pipeline.id);

  const card = (pipeline: PipelineView, archivedCard: boolean) => (
    <div
      key={pipeline.id}
      className="cockpit-card"
      data-testid={`pipeline-preset-card-${pipeline.id}`}
    >
      <h3>{pipeline.name}</h3>
      {pipeline.description && <p>{pipeline.description}</p>}
      <ol className="pipeline-stage-list">
        {PIPELINE_STAGES.map((stage) => {
          const config = pipeline[stage];
          if (!config) return null;
          const warning = stageModelWarning(config, catalog);
          return (
            <li key={stage} data-testid={`pipeline-stage-${pipeline.id}-${stage}`}>
              {stage}: {config.harness} · {config.model}
              {config.effort ? ` · ${config.effort}` : ''}
              {warning && (
                <span
                  role="note"
                  className="badge badge--warn"
                  style={{ marginLeft: '0.5em' }}
                  data-testid={`pipeline-stage-warning-${pipeline.id}-${stage}`}
                >
                  {warning}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      <p data-testid={`pipeline-rounds-${pipeline.id}`}>
        review ⇄ rework, up to {pipeline.maxReviewRounds ?? 3} rounds
      </p>
      {pipeline.isDefault && <span className="status-pill status-pill--ready">Default Preset</span>}
      <div className="pipeline-actions">
        {archivedCard ? (
          <button
            type="button"
            disabled={busy}
            data-testid={`pipeline-restore-${pipeline.id}`}
            onClick={() => void act(`/api/pipelines/${id(pipeline)}/unarchive`)}
          >
            Restore
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={busy}
              data-testid={`pipeline-clone-${pipeline.id}`}
              onClick={() => void act(`/api/pipelines/${id(pipeline)}/clone`)}
            >
              Clone
            </button>
            {!pipeline.isDefault && (
              <button
                type="button"
                disabled={busy}
                data-testid={`pipeline-default-${pipeline.id}`}
                onClick={() => void act(`/api/pipelines/${id(pipeline)}/default`)}
              >
                Set default
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );

  return (
    <>
      {error && <p role="alert">Pipelines: {error}</p>}
      {actionError && (
        <p role="alert" data-testid="pipeline-action-error">
          {actionError}
        </p>
      )}
      {loading && (
        <p className="cockpit-card" data-testid="pipeline-presets-loading">
          Loading pipeline presets…
        </p>
      )}
      {!loading && !error && active.length === 0 && (
        <p className="cockpit-card" data-testid="pipeline-presets-empty">
          No pipeline presets are saved.
        </p>
      )}
      <div className="cockpit-grid">{active.map((pipeline) => card(pipeline, false))}</div>
      {archived.length > 0 && (
        <section data-testid="pipeline-archived-section">
          <h3>Archived</h3>
          <div className="cockpit-grid">{archived.map((pipeline) => card(pipeline, true))}</div>
        </section>
      )}
    </>
  );
}
