import type { CockpitLifecyclePhase } from './components/CockpitHeader.js';
import type { QueueExecutionState } from './components/QueueControls.js';

/** How often the cockpit refreshes the server run while it is active. */
export const RUN_POLL_INTERVAL_MS = 2_000;

/** `GET /api/projects/:id/run`: a project's queue run, the only source of run progress. */
export interface ServerRunStatus {
  runId: string | null;
  state: 'idle' | 'running' | 'paused' | 'halted' | 'completed' | 'aborted';
  projectId: string | null;
  taskId: string | null;
  phase: string | null;
  completedTasks: number;
  message: string | null;
  skippedTaskIds?: string[];
  haltReason?: string | null;
  /** Set while the run's next phase waits for a free slot on its home-lab server. */
  waitingFor?: string | null;
}

/** `GET /api/projects/:id/run/halt`: the halt holding the run, if any. */
export interface ServerHalt {
  taskId?: string;
  reason: string;
  message: string;
  error?: string;
  exitCode?: number;
  failedRounds?: number;
  maxReworkRounds?: number;
  clarificationQuestions?: string[];
  /** Set on a halt on the budget limit: the limit, and what the task spent over all its runs. */
  budget?: { limitUsd: number; taskSpentUsd: number };
  /** The summary the agent ended its run with, and what it asked the owner. */
  agentSummary?: string;
  agentQuestions?: string[];
  /** The harness execution the halt followed; unset when no agent ran for it. */
  executionId?: string;
  /** True when the run raised the halt from what the report shows, before any dispatch. */
  readFromReport?: boolean;
  foreignFiles?: string[];
  timestamp?: string;
}

export interface ServerRunSnapshot {
  /** The selected project's run (idle when it has none) and its halt. */
  run: ServerRunStatus;
  halt: ServerHalt | null;
  /**
   * A run under way in any project, with its halt, from `GET /api/runs`: the selected project's
   * when it has one under way, else the first other.
   */
  underWay: { run: ServerRunStatus; halt: ServerHalt | null } | null;
  /** Every run under way, each with its halt, in the daemon's order: one chip each. */
  runsUnderWay: Array<{ run: ServerRunStatus; halt: ServerHalt | null }>;
}

/** The run routes of one project. */
export function projectRunPath(projectId: string, action?: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/run${action ? `/${action}` : ''}`;
}

const UNDER_WAY = new Set<ServerRunStatus['state']>(['running', 'paused', 'halted']);

/** A project that has no run yet: nothing to show but idle. */
function idleRun(projectId: string | null): ServerRunStatus {
  return {
    runId: null,
    state: 'idle',
    projectId,
    taskId: null,
    phase: null,
    completedTasks: 0,
    message: null,
  };
}

const SERVER_PHASES = new Set<CockpitLifecyclePhase>([
  'refine',
  'implement',
  'review',
  'rework',
  'finalize',
]);

/** The server phase as a cockpit phase, or null when the server reports none. */
export function toCockpitPhase(phase: string | null): CockpitLifecyclePhase | null {
  return phase && SERVER_PHASES.has(phase as CockpitLifecyclePhase)
    ? (phase as CockpitLifecyclePhase)
    : null;
}

/** An aborted run is over; the queue is idle again. */
export function toQueueState(state: ServerRunStatus['state']): QueueExecutionState {
  return state === 'aborted' ? 'idle' : state;
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message ?? `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

/**
 * Loads the selected project's run and its halt together, so the cockpit never shows one without
 * the other, and the runs of every project, so a run under way elsewhere still shows.
 */
export async function fetchRunSnapshot(
  fetchImpl: typeof fetch,
  projectId: string | null,
  signal?: AbortSignal,
): Promise<ServerRunSnapshot> {
  const [runs, execution, haltStatus] = await Promise.all([
    fetchImpl('/api/runs', { signal }),
    projectId ? fetchImpl(projectRunPath(projectId), { signal }) : null,
    projectId ? fetchImpl(projectRunPath(projectId, 'halt'), { signal }) : null,
  ]);
  if (!runs.ok) throw new Error(await errorMessage(runs));
  // A 404 from a known project's run is "no run yet"; any other failure is shown.
  const noRun = (response: Response | null) => !response || response.status === 404;
  if (execution && !execution.ok && !noRun(execution))
    throw new Error(await errorMessage(execution));
  if (haltStatus && !haltStatus.ok && !noRun(haltStatus))
    throw new Error(await errorMessage(haltStatus));
  const run =
    execution && execution.ok
      ? ((await execution.json()) as { data: ServerRunStatus }).data
      : idleRun(projectId);
  const halt =
    haltStatus && haltStatus.ok
      ? ((await haltStatus.json()) as { data: { currentHalt: ServerHalt | null } }).data.currentHalt
      : null;
  const all = (
    (await runs.json()) as { data: Array<{ run: ServerRunStatus; halt: ServerHalt | null }> }
  ).data;
  const active = all.filter((entry) => UNDER_WAY.has(entry.run.state));
  const underWay = active.find((entry) => entry.run.projectId === projectId) ?? active[0] ?? null;
  return { run, halt, underWay, runsUnderWay: active };
}

/**
 * Why a start was refused. A start refused over skills lists the stages in `error.skills`; the
 * keys of those skills, each once, are what the cockpit links to.
 */
async function startRefusal(response: Response): Promise<{ message: string; skills?: string[] }> {
  try {
    const body = (await response.json()) as {
      error?: { message?: string; skills?: Array<{ skill?: unknown; status?: unknown }> };
    };
    const message = body.error?.message ?? `Request failed (${response.status})`;
    const listed = Array.isArray(body.error?.skills) ? body.error.skills : [];
    const keys = [
      ...new Set(
        listed
          // A skill the registry does not hold has no page to open.
          .filter((stage) => stage?.status !== 'unknown')
          .map((stage) => stage?.skill)
          .filter((key): key is string => typeof key === 'string'),
      ),
    ];
    return keys.length > 0 ? { message, skills: keys } : { message };
  } catch {
    return { message: `Request failed (${response.status})` };
  }
}

/** Asks the daemon to start a run; the cockpit shows it only once a snapshot reports it. */
export async function requestServerStart(
  projectId: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true } | { ok: false; message: string; skills?: string[] }> {
  try {
    const response = await fetchImpl(projectRunPath(projectId, 'start'), { method: 'POST' });
    if (!response.ok) {
      const refusal = await startRefusal(response);
      return { ok: false, ...refusal };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: `Start request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** `GET /api/projects/:id/run/availability`: whether a start would be refused now, and why. */
export interface StartAvailability {
  canStart: boolean;
  reason: string | null;
}

/** Reads whether the project's queue could start now; null when the daemon cannot say. */
export async function fetchStartAvailability(
  projectId: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<StartAvailability | null> {
  try {
    const response = await fetchImpl(projectRunPath(projectId, 'availability'), { signal });
    if (!response.ok) return null;
    return ((await response.json()) as { data: StartAvailability }).data;
  } catch {
    return null;
  }
}

/** `GET /api/settings`: the limit on projects with a run under way at once. */
export async function fetchMaxRunningProjects(fetchImpl: typeof fetch): Promise<number> {
  const response = await fetchImpl('/api/settings');
  if (!response.ok) throw new Error(await errorMessage(response));
  return ((await response.json()) as { data: { maxRunningProjects: number } }).data
    .maxRunningProjects;
}

/** `PUT /api/settings`: saves the limit; the daemon's refusal comes back as the error. */
export async function saveMaxRunningProjects(
  maxRunningProjects: number,
  fetchImpl: typeof fetch,
): Promise<number> {
  const response = await fetchImpl('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxRunningProjects }),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  return ((await response.json()) as { data: { maxRunningProjects: number } }).data
    .maxRunningProjects;
}
