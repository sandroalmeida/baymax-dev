import type { CockpitLifecyclePhase } from './components/CockpitHeader.js';
import type { QueueExecutionState } from './components/QueueControls.js';

/** How often the cockpit refreshes the server run while it is active. */
export const RUN_POLL_INTERVAL_MS = 2_000;

/** `GET /api/queue/execution`: the daemon's queue run, the only source of run progress. */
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
}

/** `GET /api/queue/halt-status`: the halt holding the run, if any. */
export interface ServerHalt {
  taskId?: string;
  reason: string;
  message: string;
  error?: string;
  exitCode?: number;
  failedRounds?: number;
  maxReworkRounds?: number;
  clarificationQuestions?: string[];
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
  run: ServerRunStatus;
  halt: ServerHalt | null;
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

/** Loads the run and its halt together, so the cockpit never shows one without the other. */
export async function fetchRunSnapshot(
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ServerRunSnapshot> {
  const [execution, haltStatus] = await Promise.all([
    fetchImpl('/api/queue/execution', { signal }),
    fetchImpl('/api/queue/halt-status', { signal }),
  ]);
  if (!execution.ok) throw new Error(await errorMessage(execution));
  if (!haltStatus.ok) throw new Error(await errorMessage(haltStatus));
  const run = ((await execution.json()) as { data: ServerRunStatus }).data;
  const halt = ((await haltStatus.json()) as { data: { currentHalt: ServerHalt | null } }).data
    .currentHalt;
  return { run, halt };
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
    const response = await fetchImpl('/api/queue/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId }),
    });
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
