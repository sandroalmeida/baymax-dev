import React, { useCallback, useEffect, useRef, useState } from 'react';
import { displayTaskId } from '../taskId.js';
import { readAlignment, stageStanding, type AgentAlignmentView } from './SkillAlignment.js';
import { PipelineEditor, type EditorCatalogHarness } from './PipelineEditor.js';
import { ModelUpdatesPanel, type ModelUpdatesCatalog } from './ModelUpdatesPanel.js';
import {
  effectiveHomeLabEndpoint,
  homeLabEndpointsMatch,
} from '../../../src/types/homeLabRoute.js';

export const PIPELINE_STAGES = ['refine', 'implement', 'review', 'rework'] as const;
export type PipelineStageName = (typeof PIPELINE_STAGES)[number];

export interface PipelineStageView {
  harness: string;
  model: string;
  effort?: string;
  /** The sandbox the stage sets for its harness; absent when the CLI's own configuration applies. */
  sandbox?: string;
  /** The owner's opt-in to a browser started outside the sandbox; absent when off. */
  browserEndpoint?: boolean;
  /** The key of the skill the stage runs. */
  skill?: string;
  parameters?: Record<string, unknown>;
}

/** A stored skill as `GET /api/skills` lists it: what a stage can name. */
export interface SkillOption {
  key: string;
  name: string;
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
  stageOverrides?: Partial<Record<PipelineStageName, Record<string, unknown>>>;
}

type CatalogHarness = EditorCatalogHarness;

/** Why a stage's model needs attention, from the model catalog; null when nothing is wrong. */
export function stageModelWarning(
  stage: PipelineStageView | undefined,
  catalog: CatalogHarness[],
): string | null {
  if (!stage) return null;
  if (stage.parameters?.server) {
    const serverId = String(stage.parameters.server);
    const local = catalog.find((item) => item.harness === 'homelab');
    const endpoint = effectiveHomeLabEndpoint(stage.parameters);
    const server = local?.servers?.find((item) => item.id === serverId);
    if (!server || !homeLabEndpointsMatch(server.url, endpoint))
      return 'Server endpoint changed; review this saved route';
    if (!server.discovery?.online)
      return 'Server discovery unavailable; last known models retained';
    const row = local?.models.find(
      (item) =>
        item.capabilities?.localRoute?.serverId === serverId &&
        item.capabilities.localRoute.apiModel === stage.model,
    );
    if (!row || row.stale)
      return 'Selected model is no longer advertised; choose a replacement explicitly';
    if (row.verificationStatus === 'failed')
      return `Local tool verification failed: ${row.verificationError ?? 'Unknown error'}`;
    if (row.verificationStatus !== 'verified')
      return 'Advertised model; local tools are not verified';
    return null;
  }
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

/** `GET /api/pipelines/:id/archive-preview`: what archiving would remove from the queues. */
export interface ArchivePreview {
  isDefault: boolean;
  projects: Array<{
    projectId: string;
    projectName: string;
    tasks: Array<{ queueId: string; id: string; title: string }>;
  }>;
}

export interface PipelineListViewProps {
  /** Called after an action changed the pipelines, so other views (the queue) reload them. */
  onChanged?: () => void;
  /** True while a queue run is active; the editor says saved changes reach later tasks only. */
  queueRunning?: boolean;
}

/** The Pipelines tab: every pipeline with its stages, plus clone, set default and restore. */
export function PipelineListView({
  onChanged,
  queueRunning = false,
}: PipelineListViewProps): React.JSX.Element {
  const [pipelines, setPipelines] = useState<PipelineView[]>([]);
  const [catalog, setCatalog] = useState<CatalogHarness[]>([]);
  const [updates, setUpdates] = useState<ModelUpdatesCatalog | undefined>(undefined);
  const receiveCatalog = (next: ModelUpdatesCatalog) => {
    setUpdates(next);
    setCatalog(next.harnesses);
  };
  /** The stored skills a stage can name: undefined until they are read, null when they cannot be. */
  const [skills, setSkills] = useState<SkillOption[] | null | undefined>(undefined);
  /** How each skill stands in each agent's folder; null until it is read or when it cannot be. */
  const [alignment, setAlignment] = useState<AgentAlignmentView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<PipelineView | null>(null);
  const [preview, setPreview] = useState<ArchivePreview | null>(null);
  const [newDefaultId, setNewDefaultId] = useState('');
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const archiveDialogRef = useRef<HTMLDialogElement>(null);
  /** The pipeline open in the editor: 'new', an existing one, or none. */
  const [editing, setEditing] = useState<PipelineView | 'new' | null>(null);

  // A real modal, like the halt confirmation: focus and Escape stay inside it while it is open.
  useEffect(() => {
    const dialog = archiveDialogRef.current;
    if (!archiveTarget || !dialog || dialog.open) return;
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      // Fallback for test or server environments without <dialog> support.
      dialog.setAttribute('open', 'true');
    }
  }, [archiveTarget]);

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
        const next = ((await response.json()) as { data: ModelUpdatesCatalog }).data;
        setUpdates(next);
        setCatalog(next.harnesses);
      }
    } catch {
      setCatalog([]);
    }
    // The editor's choices for a stage's skill. Without them a stage keeps the skill it has.
    try {
      const response = await fetch('/api/skills');
      setSkills(response.ok ? ((await response.json()) as { data: SkillOption[] }).data : null);
    } catch {
      setSkills(null);
    }
    // Whether a run would start on each stage's skill. Without it a stage shows its skill alone.
    try {
      setAlignment(await readAlignment());
    } catch {
      setAlignment(null);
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

  const openArchive = async (pipeline: PipelineView) => {
    setArchiveTarget(pipeline);
    setPreview(null);
    setNewDefaultId('');
    setArchiveError(null);
    try {
      const response = await fetch(
        `/api/pipelines/${encodeURIComponent(pipeline.id)}/archive-preview`,
      );
      if (!response.ok) throw new Error(await errorText(response));
      setPreview(((await response.json()) as { data: ArchivePreview }).data);
    } catch (err) {
      setArchiveError(err instanceof Error ? err.message : String(err));
    }
  };

  const closeArchive = () => {
    setArchiveTarget(null);
    setPreview(null);
    setArchiveError(null);
  };

  const confirmArchive = async () => {
    if (!archiveTarget) return;
    setBusy(true);
    try {
      const response = await fetch(
        `/api/pipelines/${encodeURIComponent(archiveTarget.id)}/archive`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(newDefaultId ? { newDefaultId } : {}),
        },
      );
      if (!response.ok) throw new Error(await errorText(response));
      closeArchive();
      await load();
      onChanged?.();
    } catch (err) {
      setArchiveError(err instanceof Error ? err.message : String(err));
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
          const standing = config.skill
            ? stageStanding(alignment, config.harness, config.skill)
            : null;
          return (
            <li key={stage} data-testid={`pipeline-stage-${pipeline.id}-${stage}`}>
              {stage}: {config.harness} · {config.model}
              {config.effort ? ` · ${config.effort}` : ''}
              {config.sandbox ? ` · sandbox: ${config.sandbox}` : ''}
              {config.browserEndpoint ? ' · browser endpoint' : ''}
              {config.skill ? ` · skill: ${config.skill}` : ''}
              {standing && (
                <span data-testid={`pipeline-stage-skill-${pipeline.id}-${stage}`}>
                  {' '}
                  ({standing})
                </span>
              )}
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
            <button
              type="button"
              disabled={busy}
              data-testid={`pipeline-edit-${pipeline.id}`}
              onClick={() => setEditing(pipeline)}
            >
              Edit
            </button>
            <button
              type="button"
              disabled={busy}
              data-testid={`pipeline-archive-${pipeline.id}`}
              onClick={() => void openArchive(pipeline)}
            >
              Archive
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
      {!editing && updates && (
        <ModelUpdatesPanel
          testId="list-model-updates"
          catalog={updates}
          automatic
          onCatalog={receiveCatalog}
          pipelines={pipelines
            .filter((pipeline) => !pipeline.archivedAt)
            .map((pipeline) => ({
              id: pipeline.id,
              name: pipeline.name,
              stages: Object.fromEntries(
                PIPELINE_STAGES.flatMap((phase) =>
                  pipeline[phase]
                    ? [
                        [
                          phase,
                          {
                            ...pipeline[phase]!,
                            parameters: {
                              ...pipeline[phase]?.parameters,
                              ...pipeline.stageOverrides?.[phase],
                            },
                          },
                        ],
                      ]
                    : [],
                ),
              ),
            }))}
          onOpenPipeline={(pipelineId) => {
            const pipeline = pipelines.find((entry) => entry.id === pipelineId);
            if (pipeline) setEditing(pipeline);
          }}
        />
      )}
      {editing ? (
        <PipelineEditor
          key={editing === 'new' ? 'new' : editing.id}
          pipeline={editing === 'new' ? undefined : editing}
          catalog={catalog}
          modelUpdates={updates}
          onModelCatalog={receiveCatalog}
          skills={skills}
          queueRunning={queueRunning}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
            onChanged?.();
          }}
          onCatalogEntry={(harness, entry) =>
            setCatalog((current) => {
              const base = current.some((item) => item.harness === harness)
                ? current
                : [...current, { harness, models: [] }];
              return base.map((item) =>
                item.harness === harness
                  ? {
                      ...item,
                      models: [
                        ...item.models.filter((model) => model.model !== entry.model),
                        entry,
                      ],
                    }
                  : item,
              );
            })
          }
        />
      ) : (
        <button type="button" data-testid="pipeline-new" onClick={() => setEditing('new')}>
          New pipeline
        </button>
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
      {archiveTarget && (
        <dialog
          ref={archiveDialogRef}
          aria-labelledby="archive-dialog-title"
          className="cockpit-card archive-dialog"
          data-testid="archive-dialog"
          onCancel={(event) => {
            event.preventDefault();
            if (!busy) closeArchive();
          }}
        >
          <h3 id="archive-dialog-title">Archive “{archiveTarget.name}”?</h3>
          {archiveError && (
            <p role="alert" data-testid="archive-dialog-error">
              {archiveError}
            </p>
          )}
          {!preview && !archiveError && <p>Checking the queues…</p>}
          {preview && (
            <>
              {preview.projects.length === 0 ? (
                <p data-testid="archive-dialog-none">No queued task is waiting on this pipeline.</p>
              ) : (
                <>
                  <p>These waiting tasks will be removed from their queues:</p>
                  {preview.projects.map((project) => (
                    <div
                      key={project.projectId}
                      data-testid={`archive-dialog-project-${project.projectId}`}
                    >
                      <h4>{project.projectName}</h4>
                      <ul>
                        {project.tasks.map((task) => (
                          <li
                            key={task.queueId}
                            data-testid={`archive-dialog-task-${task.queueId}`}
                          >
                            {displayTaskId(task.id)} — {task.title}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </>
              )}
              <p>Tasks already started keep running on their own copy of the pipeline.</p>
              {preview.isDefault && (
                <label>
                  New default pipeline{' '}
                  <select
                    data-testid="archive-new-default"
                    value={newDefaultId}
                    onChange={(event) => setNewDefaultId(event.target.value)}
                  >
                    <option value="">Choose…</option>
                    {active
                      .filter((pipeline) => pipeline.id !== archiveTarget.id)
                      .map((pipeline) => (
                        <option key={pipeline.id} value={pipeline.id}>
                          {pipeline.name}
                        </option>
                      ))}
                  </select>
                </label>
              )}
            </>
          )}
          <div className="pipeline-actions">
            <button
              type="button"
              data-testid="archive-confirm"
              disabled={busy || !preview || (preview.isDefault && !newDefaultId)}
              onClick={() => void confirmArchive()}
            >
              Archive
            </button>
            <button
              type="button"
              data-testid="archive-cancel"
              disabled={busy}
              onClick={closeArchive}
            >
              Cancel
            </button>
          </div>
        </dialog>
      )}
      {archived.length > 0 && (
        <section data-testid="pipeline-archived-section">
          <h3>Archived</h3>
          <div className="cockpit-grid">{archived.map((pipeline) => card(pipeline, true))}</div>
        </section>
      )}
    </>
  );
}
