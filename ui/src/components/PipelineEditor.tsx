import React, { useEffect, useState } from 'react';
import { ModelUpdatesPanel, type ModelUpdatesCatalog } from './ModelUpdatesPanel.js';
import {
  effectiveHomeLabEndpoint,
  homeLabEndpointsMatch,
} from '../../../src/types/homeLabRoute.js';
import {
  stageCanUseBrowserEndpoint,
  stageCanWrite,
  suggestedWritingModes,
} from '../../../src/types/sandbox.js';
import {
  PIPELINE_STAGES,
  type PipelineStageName,
  type PipelineView,
  type SkillOption,
} from './PipelineListView.js';

/** A catalog model as `GET /api/harnesses/models` returns it. */
export interface EditorCatalogModel {
  model: string;
  displayName?: string;
  efforts?: string[];
  capabilities?: {
    provider: string;
    toolCall?: boolean;
    nativeCapabilities?: Record<string, unknown>;
    family?: string;
    lifecycle?: string;
    retiresAt?: string;
    releaseDate?: string;
    deprecatedAt?: string;
    resolvedModel?: string;
    upgradeTarget?: string;
    hidden?: boolean;
    subscriptionBinding?: { revision: string; accountFingerprint: string };
    claudeRoute?: {
      connectionId: string;
      apiModel: string;
      revision: string;
      workspaceId?: string;
    };
    localRoute?: { serverId: string; endpointUrl: string; apiModel: string };
  };
  verifiedEffort?: string | null;
  verificationStatus?: string;
  verificationError?: string;
  stale?: boolean;
}

export interface EditorCatalogHarness {
  harness: string;
  efforts?: string[];
  /** The sandbox modes a stage on this harness may set; none when it accepts no setting. */
  sandboxModes?: string[];
  /** Those of `sandboxModes` that run the agent without a sandbox on the daemon host. */
  unsandboxedModes?: string[];
  models: EditorCatalogModel[];
  connections?: Array<{
    id: string;
    name: string;
    billingMode: 'subscription' | 'api';
    status: string;
    workspaceId?: string;
    maxBudgetUsd?: number;
    error?: string;
    discovery?: { online: boolean; checkedAt: string; error?: string; modelIds: string[] };
    lastSuccessfulAt?: string;
  }>;
  servers?: Array<{ id: string; name: string; url: string; discovery?: { online: boolean } }>;
}

/** Harnesses a stage can run. */
export const EDITOR_HARNESSES = ['claude', 'codex', 'opencode', 'homelab', 'agy'] as const;

export interface StageForm {
  harness: string;
  model: string;
  effort: string;
  /** Empty or absent means none: no flag is passed and the CLI's own configuration applies. */
  sandbox?: string;
  /** The owner's opt-in to a browser started outside the sandbox; only a review stage has one. */
  browserEndpoint?: boolean;
  /** The key of the skill the stage runs; absent means the phase's built-in. */
  skill?: string;
  /** A deliberate native-provider choice replaces any previously saved local selectors. */
  nativeProvider?: boolean;
  connection?: string;
  localServer?: string;
  localEndpoint?: string;
}

/** The built-in skill of each phase; mirrors the server's list (`src/types/phaseSkills.ts`). */
export const PHASE_BUILTIN_SKILL: Record<PipelineStageName, string> = {
  refine: 'refine-report',
  implement: 'implement-report',
  review: 'review-report',
  rework: 'address-report-review',
};

/**
 * The skills a stage's select offers: the stored ones, and the stage's own when the list lacks it
 * or could not be read, so a save never changes a skill the user did not touch.
 */
export function skillChoices(skills: SkillOption[] | null | undefined, current: string) {
  const listed = skills ?? [];
  return listed.some((skill) => skill.key === current) || !current
    ? listed
    : [{ key: current, name: current }, ...listed];
}

export interface PipelineForm {
  name: string;
  description: string;
  maxReviewRounds: string;
  stages: Record<PipelineStageName, StageForm>;
}

/** The chosen harness's catalog models. */
export function modelOptions(
  catalog: EditorCatalogHarness[],
  harness: string,
): EditorCatalogModel[] {
  const own = catalog.find((entry) => entry.harness === harness)?.models ?? [];
  if (!['claude', 'claude-code'].includes(harness.toLowerCase())) return own;
  // Keep models registered under a supported legacy alias visible, alongside discovery.
  const canonical = catalog.find((entry) => entry.harness === 'claude')?.models ?? [];
  return [
    ...new Map(
      [...canonical, ...own.filter((entry) => !entry.model.startsWith('claude:'))].map((entry) => [
        entry.model,
        entry,
      ]),
    ).values(),
  ];
}

/** Effort levels for a stage: the model's own first, else its harness's, else none. */
export function effortOptions(
  catalog: EditorCatalogHarness[],
  harness: string,
  model: string,
): string[] {
  const entry = catalog.find((candidate) => candidate.harness === harness);
  const selected = modelOptions(catalog, harness).find((candidate) => candidate.model === model);
  const own = selected?.efforts;
  const scoped = selected?.capabilities?.claudeRoute ?? selected?.capabilities?.subscriptionBinding;
  if (own && (own.length > 0 || scoped)) return own;
  return entry?.efforts?.length
    ? entry.efforts
    : ['claude', 'claude-code'].includes(harness.toLowerCase())
      ? (catalog.find((candidate) => candidate.harness === 'claude')?.efforts ?? [])
      : (entry?.efforts ?? []);
}

/** What the browser endpoint opens, shown beside the setting before anyone turns it on. */
export const BROWSER_ENDPOINT_NOTICE = [
  'Baymax starts headless Chrome outside the Codex sandbox for each review and gives the agent its CDP endpoint on 127.0.0.1.',
  'Chrome runs in a macOS sandbox of its own: it reaches loopback addresses only, writes only to your per-user temp folder (which the agent can write already), and reads nothing in your home folder but this repository and its references. CDP could otherwise write files anywhere with Browser.setDownloadBehavior and reach any network; those two stay closed.',
  'What this still opens: anything running on this machine can drive that Chrome while the review runs, because a CDP endpoint has no password. Through it the agent reaches every local service, including this daemon, and reads files outside your home folder. Chrome’s own sandbox is off, since it cannot run inside another one.',
  'The agent needs network_access = true under [sandbox_workspace_write] in your Codex configuration; Baymax does not change that. With networking off, or with no Chrome installed, a review that needs a browser halts with an environment limit. macOS only.',
] as const;

/** The sandbox modes a stage on this harness may set, as the daemon lists them. */
export function sandboxOptions(catalog: EditorCatalogHarness[], harness: string): string[] {
  return catalog.find((entry) => entry.harness === harness)?.sandboxModes ?? [];
}

/** What the user should know about a stage's sandbox before saving. Warnings never block a save. */
export function sandboxWarnings(
  name: PipelineStageName,
  stage: StageForm,
  catalog: EditorCatalogHarness[],
): string[] {
  const warnings: string[] = [];
  const entry = catalog.find((candidate) => candidate.harness === stage.harness);
  if (stage.sandbox && entry?.unsandboxedModes?.includes(stage.sandbox)) {
    warnings.push(
      `${stage.sandbox}: the ${name} agent runs without a sandbox on the daemon host, with your account's full access`,
    );
  }
  // Every phase writes to the repository; a queue run refuses to start on a stage that cannot.
  if (!stageCanWrite(stage.harness, stage.sandbox)) {
    warnings.push(
      `${stage.sandbox || 'CLI default'}: the ${name} phase must write to the repository, which ` +
        `${stage.harness} refuses headless ${stage.sandbox ? 'in this mode' : 'with no mode'}; ` +
        `a queue run will not start until you choose ${suggestedWritingModes(stage.harness)}`,
    );
  }
  return warnings;
}

export function formFromPipeline(pipeline?: PipelineView): PipelineForm {
  const stage = (name: PipelineStageName): StageForm => ({
    connection: String(
      (pipeline?.[name]?.parameters ?? pipeline?.stageOverrides?.[name])?.connection ??
        'subscription',
    ),
    localServer: String(
      (pipeline?.[name]?.parameters ?? pipeline?.stageOverrides?.[name])?.server ?? '',
    ),
    localEndpoint: String(
      effectiveHomeLabEndpoint(pipeline?.[name]?.parameters ?? pipeline?.stageOverrides?.[name]) ??
        '',
    ),
    harness: pipeline?.[name]?.harness ?? 'claude',
    model: pipeline?.[name]?.model ?? '',
    effort: pipeline?.[name]?.effort ?? '',
    sandbox: pipeline?.[name]?.sandbox ?? '',
    browserEndpoint: pipeline?.[name]?.browserEndpoint === true,
    skill: pipeline?.[name]?.skill ?? PHASE_BUILTIN_SKILL[name],
  });
  return {
    name: pipeline?.name ?? '',
    description: pipeline?.description ?? '',
    maxReviewRounds: String(pipeline?.maxReviewRounds ?? 3),
    stages: {
      refine: stage('refine'),
      implement: stage('implement'),
      review: stage('review'),
      rework: stage('rework'),
    },
  };
}

const skillOf = (name: PipelineStageName, stage: StageForm) =>
  stage.skill || PHASE_BUILTIN_SKILL[name];

const stageBody = (stage: StageForm) => ({
  harness: stage.harness,
  model: stage.model.trim(),
  ...(stage.effort ? { effort: stage.effort } : {}),
  ...(stage.sandbox ? { sandbox: stage.sandbox } : {}),
  ...(stage.browserEndpoint ? { browserEndpoint: true } : {}),
  ...(['claude', 'claude-code'].includes(stage.harness.toLowerCase()) &&
  stage.connection &&
  stage.connection !== 'subscription'
    ? { parameters: { connection: stage.connection } }
    : {}),
  ...(stage.localServer
    ? { parameters: { server: stage.localServer, endpointUrl: stage.localEndpoint } }
    : {}),
});

const LOCAL_SELECTORS = ['endpoint', 'endpointUrl', 'baseUrl', 'server'];
const isNativeModel = (model: string) => /^[a-z0-9][a-z0-9._-]*\/[^\s]+$/i.test(model);
const stageParameters = (pipeline: PipelineView | undefined, name: PipelineStageName) =>
  pipeline?.[name]?.parameters ?? pipeline?.stageOverrides?.[name] ?? {};
const hasLocalRoute = (parameters: Record<string, unknown>) =>
  LOCAL_SELECTORS.some((key) => Boolean(parameters[key]));

const canClearEffort = (now: StageForm, was: StageForm) =>
  ['opencode', 'homelab'].includes(now.harness.toLowerCase()) ||
  (['claude', 'claude-code'].includes(now.harness.toLowerCase()) &&
    ((now.connection ?? 'subscription') !== 'subscription' ||
      (was.connection ?? 'subscription') !== 'subscription'));

/**
 * The request body: everything for a new pipeline; for an edit, only what changed, so the
 * server's model rule never re-checks a stage the user left alone (#M7.2·2).
 */
export function buildPipelineRequest(
  form: PipelineForm,
  original?: PipelineView,
): Record<string, unknown> {
  const rounds = Number(form.maxReviewRounds);
  if (!original) {
    return {
      name: form.name.trim(),
      ...(form.description.trim() ? { description: form.description.trim() } : {}),
      maxReviewRounds: rounds,
      // A new pipeline names a skill in every stage: the server refuses a stage without one.
      ...Object.fromEntries(
        PIPELINE_STAGES.map((name) => [
          name,
          { ...stageBody(form.stages[name]), skill: skillOf(name, form.stages[name]) },
        ]),
      ),
    };
  }
  const before = formFromPipeline(original);
  const body: Record<string, unknown> = {};
  if (form.name.trim() !== before.name) body.name = form.name.trim();
  if (form.description.trim() !== before.description) body.description = form.description.trim();
  if (form.maxReviewRounds !== before.maxReviewRounds) body.maxReviewRounds = rounds;
  for (const name of PIPELINE_STAGES) {
    const now = form.stages[name];
    const was = before.stages[name];
    // Sent only when it changed: the server keeps a stage's skill when an edit leaves it out.
    const skill =
      skillOf(name, now) !== skillOf(name, was) ? { skill: skillOf(name, now) } : undefined;
    if (now.harness !== was.harness || now.model !== was.model) {
      // A saved sandbox the stage no longer sets is cleared explicitly: the server merges fields.
      body[name] = {
        ...stageBody(now),
        ...(was.sandbox && !now.sandbox ? { sandbox: null } : {}),
        ...(was.browserEndpoint && !now.browserEndpoint ? { browserEndpoint: false } : {}),
        ...(was.effort && !now.effort && canClearEffort(now, was) ? { effort: null } : {}),
        ...skill,
      };
    } else {
      // Effort, sandbox or skill only: harness and model stay out, so the server's model rule doesn't
      // re-check a stage whose model is retired (it checks only stages that set harness or model).
      const patch: Record<string, unknown> = {};
      if (now.effort !== was.effort && now.effort) patch.effort = now.effort;
      if (!now.effort && was.effort && canClearEffort(now, was)) patch.effort = null;
      if ((now.sandbox ?? '') !== (was.sandbox ?? '')) patch.sandbox = now.sandbox || null;
      if (Boolean(now.browserEndpoint) !== Boolean(was.browserEndpoint)) {
        patch.browserEndpoint = Boolean(now.browserEndpoint);
      }
      Object.assign(patch, skill);
      if (Object.keys(patch).length > 0) body[name] = patch;
    }
    if (
      (now.connection ?? 'subscription') !== (was.connection ?? 'subscription') ||
      (now.harness !== was.harness && Boolean(stageParameters(original, name).connection)) ||
      ((now.harness !== was.harness || now.model !== was.model) &&
        ['claude', 'claude-code'].includes(now.harness.toLowerCase()) &&
        (now.connection ?? 'subscription') !== 'subscription')
    ) {
      const parameters = Object.fromEntries(
        Object.entries(stageParameters(original, name)).filter(
          ([key]) =>
            key !== 'connection' &&
            (!['claude', 'claude-code'].includes(now.harness.toLowerCase()) ||
              !LOCAL_SELECTORS.includes(key)),
        ),
      );
      body[name] = {
        ...(body[name] as Record<string, unknown> | undefined),
        parameters: {
          ...parameters,
          ...(now.localServer ? { server: now.localServer, endpointUrl: now.localEndpoint } : {}),
          ...(['claude', 'claude-code'].includes(now.harness.toLowerCase())
            ? { connection: now.connection ?? 'subscription' }
            : {}),
        },
      };
    }
    if (
      now.localServer &&
      (now.localServer !== was.localServer ||
        now.localEndpoint !== was.localEndpoint ||
        now.model !== was.model)
    ) {
      const parameters = Object.fromEntries(
        Object.entries(stageParameters(original, name)).filter(
          ([key]) => !LOCAL_SELECTORS.includes(key),
        ),
      );
      body[name] = {
        ...(body[name] as Record<string, unknown> | undefined),
        parameters: { ...parameters, server: now.localServer, endpointUrl: now.localEndpoint },
      };
    }
    if (
      now.harness.toLowerCase() === 'opencode' &&
      !now.localServer &&
      isNativeModel(now.model) &&
      (now.nativeProvider || now.harness !== was.harness || now.model !== was.model)
    ) {
      const parameters = stageParameters(original, name);
      if (hasLocalRoute(parameters)) {
        // Inline parameters replace the complete saved override for this phase. Keep its
        // timeout while removing all aliases that would defeat a native provider choice.
        body[name] = {
          ...(body[name] as Record<string, unknown> | undefined),
          parameters: Object.fromEntries(
            Object.entries(parameters).filter(([key]) => !LOCAL_SELECTORS.includes(key)),
          ),
        };
      }
    }
  }
  return body;
}

/**
 * The server merges stage fields and can't store an empty effort, so an edit can't clear one:
 * a stage left on "Default" would keep its saved effort, possibly one its new model rejects.
 * Where the stage offers efforts, the user must pick one instead.
 */
export function staleEffortProblem(
  form: PipelineForm,
  original: PipelineView | undefined,
  catalog: EditorCatalogHarness[],
): string | null {
  for (const name of PIPELINE_STAGES) {
    const problem = stageStaleEffort(name, form, original, catalog);
    if (problem) return problem;
  }
  return null;
}

/** Harnesses whose adapters pass an effort to the CLI (claude --effort, codex -c …). */
export const EFFORT_HARNESSES = ['claude', 'claude-code', 'codex', 'agy'];

/**
 * One stage's version of `staleEffortProblem`. It is decided by harness, not by whether the
 * form shows effort choices: a codex model with no listed efforts (one registered in the editor)
 * would still have the saved effort passed to the CLI. OpenCode and home-lab edits can clear it.
 */
export function stageStaleEffort(
  name: PipelineStageName,
  form: PipelineForm,
  original: PipelineView | undefined,
  catalog: EditorCatalogHarness[],
): string | null {
  if (!original) return null;
  const now = form.stages[name];
  const was = formFromPipeline(original).stages[name];
  if (now.effort || !was.effort || canClearEffort(now, was)) return null;
  // Lowercased like resolveHarnessAdapter, so an API-made `Codex` stage is guarded too.
  if (!EFFORT_HARNESSES.includes(now.harness.toLowerCase())) return null;
  if (effortOptions(catalog, now.harness, now.model).length > 0) {
    return `Choose an effort for the ${name} stage: its saved effort (${was.effort}) can't be cleared`;
  }
  return `The ${name} stage would keep its saved effort (${was.effort}), which ${now.model || 'this model'} lists no efforts for and an edit can't clear: choose a model with effort options, or create a new pipeline`;
}

/** Client-side checks; the server re-validates everything. */
export function formProblem(form: PipelineForm): string | null {
  if (!form.name.trim()) return 'Name is required';
  const rounds = Number(form.maxReviewRounds);
  if (!Number.isInteger(rounds) || rounds < 1)
    return 'Review rounds must be a whole number of 1 or more';
  for (const name of PIPELINE_STAGES) {
    if (!form.stages[name].model.trim()) return `Choose a model for the ${name} stage`;
  }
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

export interface PipelineEditorProps {
  /** The pipeline being edited; absent for a new one. */
  pipeline?: PipelineView;
  catalog: EditorCatalogHarness[];
  /** The stored skills a stage can name: null when the list could not be read, absent until it is. */
  skills?: SkillOption[] | null;
  /** True while a queue run is active: saved changes reach only tasks that start later. */
  queueRunning?: boolean;
  onSaved: () => void;
  onCancel: () => void;
  /** A model was registered: the catalog the editor and list show should include it. */
  onCatalogEntry?: (harness: string, entry: EditorCatalogModel) => void;
  modelUpdates?: ModelUpdatesCatalog;
  onModelCatalog?: (catalog: ModelUpdatesCatalog) => void;
}

/**
 * Create or edit a pipeline: each stage is harness → model → effort → skill → sandbox, plus the
 * review rounds.
 */
export function PipelineEditor({
  pipeline,
  catalog: suppliedCatalog,
  skills,
  queueRunning = false,
  onSaved,
  onCancel,
  onCatalogEntry,
  modelUpdates,
  onModelCatalog,
}: PipelineEditorProps): React.JSX.Element {
  const [localCatalog, setCatalog] = useState(suppliedCatalog);
  const [catalogBase, setCatalogBase] = useState(suppliedCatalog);
  const catalog = catalogBase === suppliedCatalog ? localCatalog : suppliedCatalog;
  const [updates, setUpdates] = useState<ModelUpdatesCatalog>(
    () => modelUpdates ?? { harnesses: suppliedCatalog },
  );
  useEffect(() => {
    setCatalog(suppliedCatalog);
    setCatalogBase(suppliedCatalog);
    setUpdates(modelUpdates ?? { harnesses: suppliedCatalog });
  }, [suppliedCatalog, modelUpdates]);
  const [form, setForm] = useState<PipelineForm>(() => formFromPipeline(pipeline));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newModel, setNewModel] = useState<Record<string, string>>({});
  const [registering, setRegistering] = useState<string | null>(null);
  const [registerStatus, setRegisterStatus] = useState<Record<string, string>>({});
  const [providers, setProviders] = useState<Record<string, string>>({});
  const original = formFromPipeline(pipeline);

  const setStage = (name: PipelineStageName, patch: Partial<StageForm>) =>
    setForm((current) => ({
      ...current,
      stages: { ...current.stages, [name]: { ...current.stages[name], ...patch } },
    }));

  const changeHarness = (name: PipelineStageName, harness: string) =>
    // The sandbox modes belong to the harness, so a saved one cannot carry over.
    {
      setProviders((current) => ({ ...current, [name]: '' }));
      setStage(name, {
        harness,
        model: '',
        effort: '',
        sandbox: '',
        browserEndpoint: false,
        nativeProvider: false,
        localServer: '',
        localEndpoint: '',
        connection: 'subscription',
      });
    };

  const changeModel = (name: PipelineStageName, model: string) => {
    const stage = form.stages[name];
    const scopedModel = catalog
      .find((entry) => entry.harness === 'claude')
      ?.models.find(
        (entry) =>
          entry.capabilities?.claudeRoute?.connectionId === stage.connection &&
          entry.capabilities?.claudeRoute?.apiModel === model,
      )?.model;
    const allowed = effortOptions(catalog, stage.harness, scopedModel ?? model);
    const effort = allowed.includes(form.stages[name].effort) ? form.stages[name].effort : '';
    const nativeProvider =
      form.stages[name].harness.toLowerCase() === 'opencode' &&
      !form.stages[name].localServer &&
      isNativeModel(model);
    if (nativeProvider) setProviders((current) => ({ ...current, [name]: model.split('/')[0]! }));
    setStage(name, { model, effort, nativeProvider });
  };

  const register = async (name: PipelineStageName) => {
    const model = (newModel[name] ?? '').trim();
    const { harness, effort } = form.stages[name];
    if (!model) return;
    setRegistering(name);
    setRegisterStatus((current) => ({ ...current, [name]: `Testing ${model} on ${harness}…` }));
    try {
      const response = await fetch('/api/harnesses/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A leftover effort is sent only if the harness accepts it for any model.
        body: JSON.stringify({
          harness,
          model,
          ...(effort && effortOptions(catalog, harness, '').includes(effort) ? { effort } : {}),
        }),
      });
      if (!response.ok) throw new Error(await errorText(response));
      const entry = ((await response.json()) as { data: EditorCatalogModel }).data;
      onCatalogEntry?.(harness, entry);
      if (entry.verificationStatus === 'failed') {
        setRegisterStatus((current) => ({
          ...current,
          [name]: `${model} failed: ${entry.verificationError ?? 'the harness rejected it'}`,
        }));
      } else {
        if (harness === 'opencode')
          setProviders((current) => ({ ...current, [name]: entry.model.split('/')[0]! }));
        // Select it only if the stage still has the harness the test ran on.
        setForm((current) =>
          current.stages[name].harness === harness
            ? {
                ...current,
                stages: {
                  ...current.stages,
                  [name]: {
                    ...current.stages[name],
                    model: entry.model,
                    effort: '',
                    nativeProvider: harness.toLowerCase() === 'opencode',
                  },
                },
              }
            : current,
        );
        setNewModel((current) => ({ ...current, [name]: '' }));
        setRegisterStatus((current) => ({ ...current, [name]: `${model} works and is selected` }));
      }
    } catch (err) {
      setRegisterStatus((current) => ({
        ...current,
        [name]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setRegistering(null);
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const problem = formProblem(form) ?? staleEffortProblem(form, pipeline, catalog);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    try {
      const response = await fetch(
        pipeline ? `/api/pipelines/${encodeURIComponent(pipeline.id)}` : '/api/pipelines',
        {
          method: pipeline ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildPipelineRequest(form, pipeline)),
        },
      );
      if (!response.ok) throw new Error(await errorText(response));
      setError(null);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="cockpit-card pipeline-editor" data-testid="pipeline-editor" onSubmit={save}>
      <h3>{pipeline ? `Edit “${pipeline.name}”` : 'New pipeline'}</h3>
      <ModelUpdatesPanel
        testId="editor-model-updates"
        catalog={{ ...updates, harnesses: catalog }}
        automatic={Boolean(modelUpdates)}
        onCatalog={(next) => {
          setUpdates(next);
          setCatalog(next.harnesses);
          setCatalogBase(suppliedCatalog);
          onModelCatalog?.(next);
        }}
        pipelines={[
          {
            id: pipeline?.id ?? 'new',
            name: form.name || 'New pipeline',
            stages: Object.fromEntries(
              PIPELINE_STAGES.map((phase) => {
                const stage = form.stages[phase];
                const requested = buildPipelineRequest(form, pipeline)[phase] as
                  { parameters?: Record<string, unknown> } | undefined;
                return [
                  phase,
                  {
                    harness: stage.harness,
                    model: stage.model,
                    effort:
                      stage.effort ||
                      (pipeline && !canClearEffort(stage, original.stages[phase])
                        ? original.stages[phase].effort
                        : ''),
                    parameters: {
                      ...(requested?.parameters ?? stageParameters(pipeline, phase)),
                      connection: stage.connection,
                      ...(stage.localServer
                        ? { server: stage.localServer, endpoint: stage.localEndpoint }
                        : {}),
                    },
                  },
                ];
              }),
            ),
          },
        ]}
        onApply={(phase, suggestion) => {
          if (!PIPELINE_STAGES.includes(phase as PipelineStageName)) return;
          setStage(phase as PipelineStageName, {
            model: suggestion.proposedModel,
            effort: suggestion.effort ?? '',
          });
        }}
      />
      {queueRunning && (
        <p data-testid="pipeline-editor-running-note">
          A queue is running: saved changes apply to the next task that starts; running tasks keep
          their own copy.
        </p>
      )}
      {error && (
        <p role="alert" data-testid="pipeline-editor-error">
          {error}
        </p>
      )}
      <label>
        Name{' '}
        <input
          data-testid="pipeline-editor-name"
          value={form.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
        />
      </label>
      <label>
        Description{' '}
        <input
          data-testid="pipeline-editor-description"
          value={form.description}
          onChange={(event) => setForm({ ...form, description: event.target.value })}
        />
      </label>
      {skills === null && (
        <p role="note" data-testid="pipeline-editor-skills-unread">
          The list of skills could not be read: each stage keeps the skill it has.
        </p>
      )}
      {PIPELINE_STAGES.map((name) => {
        const stage = form.stages[name];
        const localCatalog = catalog.find((item) => item.harness === 'homelab');
        const homeLab = stage.harness.toLowerCase() === 'homelab' || Boolean(stage.localServer);
        const hosted = stage.harness.toLowerCase() === 'opencode';
        const local =
          hosted &&
          !stage.nativeProvider &&
          stage.model === original.stages[name].model &&
          stage.harness === original.stages[name].harness &&
          hasLocalRoute(stageParameters(pipeline, name));
        const claude = ['claude', 'claude-code'].includes(stage.harness.toLowerCase());
        const connection = stage.connection ?? 'subscription';
        const claudeCatalog = catalog.find((entry) => entry.harness === 'claude');
        const connections = claudeCatalog?.connections ?? [
          {
            id: 'subscription',
            name: 'Claude subscription',
            billingMode: 'subscription' as const,
            status: 'configured',
          },
        ];
        const selectedConnection = connections.find((entry) => entry.id === connection);
        const api = claude && connection !== 'subscription';
        const allModels = (
          homeLab
            ? (localCatalog?.models ?? [])
                .filter((entry) => entry.capabilities?.localRoute?.serverId === stage.localServer)
                .map((entry) => ({ ...entry, model: entry.capabilities!.localRoute!.apiModel }))
            : claude
              ? modelOptions(catalog, stage.harness)
                  .filter((entry) =>
                    api
                      ? entry.capabilities?.claudeRoute?.connectionId === connection
                      : !entry.capabilities?.claudeRoute,
                  )
                  .map((entry) => ({
                    ...entry,
                    model: entry.capabilities?.claudeRoute?.apiModel ?? entry.model,
                  }))
              : modelOptions(catalog, stage.harness)
        ).filter(
          (entry) =>
            !entry.capabilities?.hidden && (homeLab || !hosted || isNativeModel(entry.model)),
        );
        const provider = local
          ? ''
          : (providers[name] ?? (stage.model.includes('/') ? stage.model.split('/')[0]! : ''));
        const providerIds = [
          ...new Set(
            (hosted ? modelOptions(catalog, 'opencode') : allModels)
              .map((entry) => entry.capabilities?.provider ?? entry.model.split('/')[0]!)
              .filter(Boolean),
          ),
        ];
        if (provider && !providerIds.includes(provider)) providerIds.push(provider);
        const models =
          hosted && !homeLab && provider
            ? allModels.filter((entry) => entry.model.startsWith(`${provider}/`))
            : allModels;
        const efforts = effortOptions(
          catalog,
          stage.harness,
          api
            ? (claudeCatalog?.models.find(
                (entry) =>
                  entry.capabilities?.claudeRoute?.connectionId === connection &&
                  entry.capabilities.claudeRoute.apiModel === stage.model,
              )?.model ?? '')
            : stage.model,
        );
        const sandboxes = sandboxOptions(catalog, stage.harness);
        const known = models.some((entry) => entry.model === stage.model);
        const keptRetired =
          !known && stage.model !== '' && stage.model === original.stages[name].model;
        return (
          <fieldset key={name} data-testid={`stage-${name}`}>
            <legend>{name}</legend>
            <label>
              Harness{' '}
              <select
                data-testid={`stage-${name}-harness`}
                value={stage.harness}
                onChange={(event) => changeHarness(name, event.target.value)}
              >
                {!(EDITOR_HARNESSES as readonly string[]).includes(stage.harness) && (
                  <option value={stage.harness}>{stage.harness}</option>
                )}
                {EDITOR_HARNESSES.map((harness) => (
                  <option key={harness} value={harness}>
                    {harness}
                  </option>
                ))}
              </select>
            </label>
            {claude && (
              <>
                <label>
                  Connection{' '}
                  <select
                    data-testid={`stage-${name}-connection`}
                    value={connection}
                    onChange={(event) =>
                      setStage(name, { connection: event.target.value, model: '', effort: '' })
                    }
                  >
                    {!selectedConnection && (
                      <option value={connection}>{connection} (unavailable)</option>
                    )}
                    {connections.map((entry) => (
                      <option
                        key={entry.id}
                        value={entry.id}
                        disabled={entry.status === 'unavailable'}
                      >
                        {entry.name} ·{' '}
                        {entry.billingMode === 'api' ? 'API billing' : 'subscription'}
                      </option>
                    ))}
                  </select>
                </label>
                <p data-testid={`stage-${name}-billing`}>
                  {selectedConnection?.error ??
                    (api
                      ? `API billing · workspace ${selectedConnection?.workspaceId ?? 'key-scoped'} · estimated invocation budget $${selectedConnection?.maxBudgetUsd ?? '?'} (can overshoot). ${selectedConnection?.discovery?.online ? 'Discovery online' : 'Refresh discovery to check availability'}`
                      : 'Uses your native Claude subscription login. Authentication is checked before execution.')}
                </p>
                {api && (
                  <>
                    <button
                      type="button"
                      data-testid={`stage-${name}-verify-api`}
                      disabled={!stage.model || registering !== null}
                      onClick={async () => {
                        const entry = claudeCatalog?.models.find(
                          (item) =>
                            item.capabilities?.claudeRoute?.connectionId === connection &&
                            item.capabilities.claudeRoute.apiModel === stage.model,
                        );
                        if (!entry) return;
                        setRegistering(name);
                        try {
                          const response = await fetch('/api/harnesses/models/verify', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              harness: 'claude',
                              model: entry.model,
                              ...(stage.effort ? { effort: stage.effort } : {}),
                            }),
                          });
                          if (!response.ok) throw new Error(await errorText(response));
                          const verified = ((await response.json()) as { data: EditorCatalogModel })
                            .data;
                          onCatalogEntry?.('claude', verified);
                          setRegisterStatus((current) => ({
                            ...current,
                            [name]:
                              verified.verificationStatus === 'verified'
                                ? 'API model verified on this connection'
                                : `API verification failed: ${verified.verificationError ?? 'Unknown error'}`,
                          }));
                        } catch (error) {
                          setRegisterStatus((current) => ({
                            ...current,
                            [name]: error instanceof Error ? error.message : 'Verification failed',
                          }));
                        } finally {
                          setRegistering(null);
                        }
                      }}
                    >
                      Verify API model
                    </button>
                    {registerStatus[name] && <p role="status">{registerStatus[name]}</p>}
                  </>
                )}
              </>
            )}
            {homeLab && (
              <>
                <label>
                  Server{' '}
                  <select
                    data-testid={`stage-${name}-server`}
                    value={stage.localServer ?? ''}
                    onChange={(event) => {
                      const server = localCatalog?.servers?.find(
                        (item) => item.id === event.target.value,
                      );
                      setStage(name, {
                        localServer: event.target.value,
                        localEndpoint: server?.url ?? '',
                        model: '',
                        effort: '',
                        nativeProvider: false,
                      });
                    }}
                  >
                    <option value="">Choose a server…</option>
                    {stage.localServer &&
                      !localCatalog?.servers?.some((server) => server.id === stage.localServer) && (
                        <option value={stage.localServer}>
                          {stage.localServer} (not registered)
                        </option>
                      )}
                    {localCatalog?.servers?.map((server) => (
                      <option key={server.id} value={server.id}>
                        {server.name} ({server.id})
                      </option>
                    ))}
                  </select>
                </label>
                <p data-testid={`stage-${name}-local-endpoint`}>
                  {stage.localEndpoint || 'Select a server'} · advertised availability; loaded state
                  unknown
                </p>
                <button
                  type="button"
                  disabled={!stage.model || registering !== null}
                  data-testid={`stage-${name}-verify-local`}
                  onClick={async () => {
                    const entry = localCatalog?.models.find(
                      (item) =>
                        item.capabilities?.localRoute?.serverId === stage.localServer &&
                        item.capabilities?.localRoute?.apiModel === stage.model &&
                        homeLabEndpointsMatch(
                          item.capabilities?.localRoute?.endpointUrl,
                          stage.localEndpoint,
                        ),
                    );
                    if (!entry) {
                      setRegisterStatus((current) => ({
                        ...current,
                        [name]: 'Refresh discovery and select a current route',
                      }));
                      return;
                    }
                    setRegistering(name);
                    try {
                      const response = await fetch('/api/harnesses/models/verify', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ harness: 'homelab', model: entry.model }),
                      });
                      if (!response.ok) throw new Error(await errorText(response));
                      const verified = ((await response.json()) as { data: EditorCatalogModel })
                        .data;
                      onCatalogEntry?.('homelab', verified);
                      setRegisterStatus((current) => ({
                        ...current,
                        [name]:
                          verified.verificationStatus === 'verified'
                            ? 'Tool operation verified on this server/model'
                            : `Tool verification failed: ${verified.verificationError ?? 'Unknown error'}`,
                      }));
                    } catch (error) {
                      setRegisterStatus((current) => ({
                        ...current,
                        [name]: error instanceof Error ? error.message : 'Verification failed',
                      }));
                    } finally {
                      setRegistering(null);
                    }
                  }}
                >
                  Verify local tools
                </button>
                {registerStatus[name] && <p role="status">{registerStatus[name]}</p>}
              </>
            )}
            {hosted && (
              <>
                <label>
                  Provider{' '}
                  <select
                    data-testid={`stage-${name}-provider`}
                    value={provider}
                    onChange={(event) => {
                      setProviders((current) => ({ ...current, [name]: event.target.value }));
                      setStage(name, {
                        model: '',
                        effort: '',
                        nativeProvider: true,
                        localServer: '',
                        localEndpoint: '',
                      });
                    }}
                  >
                    <option value="">Choose a provider…</option>
                    {providerIds.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                </label>
                {local && (
                  <p data-testid={`stage-${name}-local-route`}>
                    This stage uses an explicit local route. Choosing a provider replaces its local
                    routing settings.
                  </p>
                )}
                <p data-testid={`stage-${name}-opencode-capabilities`}>
                  OpenCode uses its native provider login or environment key. Configure a provider
                  with opencode auth login, then refresh the model catalog. Structured outcome
                  reports are unavailable in this CLI; phases use report badges. Session replies are
                  supported.
                </p>
              </>
            )}
            <label>
              Model{' '}
              <select
                data-testid={`stage-${name}-model`}
                value={stage.model}
                onChange={(event) => changeModel(name, event.target.value)}
              >
                <option value="">Choose a model…</option>
                {(local || keptRetired) && (
                  <option value={stage.model}>
                    {stage.model} ({local ? 'explicit local route' : 'not in catalog'})
                  </option>
                )}
                {models
                  .filter((entry) => !local || entry.model !== stage.model)
                  .map((entry) => (
                    <option
                      key={entry.model}
                      value={entry.model}
                      disabled={
                        (!homeLab && entry.verificationStatus === 'failed') ||
                        entry.capabilities?.toolCall === false ||
                        ((hosted || homeLab || api) && entry.stale === true) ||
                        (api && entry.capabilities?.lifecycle === 'retired')
                      }
                      title={entry.verificationError}
                    >
                      {entry.displayName ?? entry.model} ·{' '}
                      {(hosted || homeLab || api) && entry.stale
                        ? 'retired — unavailable in the current provider listing'
                        : entry.verificationStatus === 'failed'
                          ? `failed: ${entry.verificationError ?? 'rejected'}`
                          : (hosted || api) &&
                              entry.verificationStatus === 'verified' &&
                              (entry.verifiedEffort ?? '') !== stage.effort
                            ? 'unverified for this variant'
                            : (entry.verificationStatus ?? 'unverified')}
                      {api && entry.capabilities?.lifecycle === 'deprecated'
                        ? ` · deprecated${entry.capabilities.retiresAt ? `; retires ${entry.capabilities.retiresAt}` : ''}`
                        : ''}
                      {hosted && entry.verificationStatus === 'verified'
                        ? ` · ${entry.stale ? 'historically tested' : 'tested'} ${entry.verifiedEffort ?? 'CLI default'}`
                        : ''}
                    </option>
                  ))}
              </select>
            </label>
            {efforts.length > 0 && (
              <label>
                Effort{' '}
                <select
                  data-testid={`stage-${name}-effort`}
                  value={stage.effort}
                  onChange={(event) => setStage(name, { effort: event.target.value })}
                >
                  <option value="">Default</option>
                  {efforts.map((effort) => (
                    <option key={effort} value={effort}>
                      {effort}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {stageStaleEffort(name, form, pipeline, catalog) && (
              <p role="note" data-testid={`stage-${name}-stale-effort`}>
                {stageStaleEffort(name, form, pipeline, catalog)}
              </p>
            )}
            <label>
              Skill{' '}
              <select
                data-testid={`stage-${name}-skill`}
                value={skillOf(name, stage)}
                onChange={(event) => setStage(name, { skill: event.target.value })}
              >
                {skillChoices(skills, skillOf(name, stage)).map((skill) => (
                  <option key={skill.key} value={skill.key}>
                    {skill.name === skill.key ? skill.key : `${skill.name} (${skill.key})`}
                  </option>
                ))}
              </select>
            </label>
            {(sandboxes.length > 0 || stage.sandbox) && (
              <label>
                Sandbox{' '}
                <select
                  data-testid={`stage-${name}-sandbox`}
                  value={stage.sandbox ?? ''}
                  // The browser endpoint holds only on one mode, so it never outlives a change.
                  onChange={(event) =>
                    setStage(name, {
                      sandbox: event.target.value,
                      browserEndpoint:
                        stage.browserEndpoint &&
                        stageCanUseBrowserEndpoint(stage.harness, event.target.value),
                    })
                  }
                >
                  <option value="">CLI default</option>
                  {stage.sandbox && !sandboxes.includes(stage.sandbox) && (
                    <option value={stage.sandbox}>{stage.sandbox}</option>
                  )}
                  {sandboxes.map((mode) => (
                    <option key={mode} value={mode}>
                      {mode}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {name === 'review' &&
              (stage.browserEndpoint ||
                stageCanUseBrowserEndpoint(stage.harness, stage.sandbox)) && (
                <div data-testid="stage-review-browser-endpoint-setting">
                  <label>
                    <input
                      type="checkbox"
                      data-testid="stage-review-browser-endpoint"
                      checked={stage.browserEndpoint === true}
                      onChange={(event) =>
                        setStage(name, { browserEndpoint: event.target.checked })
                      }
                    />{' '}
                    Browser endpoint for review checks
                  </label>
                  {BROWSER_ENDPOINT_NOTICE.map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </div>
              )}
            {sandboxWarnings(name, stage, catalog).map((warning) => (
              <p key={warning} role="alert" data-testid={`stage-${name}-sandbox-warning`}>
                {warning}
              </p>
            ))}
            {!homeLab && !api && (
              <div className="pipeline-editor-add-model">
                <input
                  aria-label={`Add a ${stage.harness} model for ${name}`}
                  placeholder="Add model…"
                  data-testid={`stage-${name}-add-model`}
                  value={newModel[name] ?? ''}
                  onChange={(event) =>
                    setNewModel((current) => ({ ...current, [name]: event.target.value }))
                  }
                  onKeyDown={(event) => {
                    // Enter tests the model; it must not submit the whole pipeline.
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      if (registering === null) void register(name);
                    }
                  }}
                />
                <button
                  type="button"
                  data-testid={`stage-${name}-add-model-submit`}
                  disabled={registering !== null || !(newModel[name] ?? '').trim()}
                  onClick={() => void register(name)}
                >
                  Test &amp; add
                </button>
                {registerStatus[name] && (
                  <span data-testid={`stage-${name}-add-model-status`}>{registerStatus[name]}</span>
                )}
              </div>
            )}
          </fieldset>
        );
      })}
      <label>
        Review rounds{' '}
        <input
          type="number"
          min="1"
          step="1"
          data-testid="pipeline-editor-rounds"
          value={form.maxReviewRounds}
          onChange={(event) => setForm({ ...form, maxReviewRounds: event.target.value })}
        />
      </label>
      <p data-testid="pipeline-editor-loop">
        review ⇄ rework, up to {form.maxReviewRounds || '?'} rounds
      </p>
      <div className="pipeline-actions">
        <button type="submit" disabled={saving} data-testid="pipeline-editor-save">
          Save
        </button>
        <button
          type="button"
          disabled={saving}
          data-testid="pipeline-editor-cancel"
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
