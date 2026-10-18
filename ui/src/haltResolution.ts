import type { HaltResolutionAction } from './components/HaltModal.js';
import { projectRunPath } from './serverRunState.js';

export interface HaltResolutionRequest {
  action: HaltResolutionAction;
  taskId?: string;
  note?: string;
  answers?: string[];
  /** The text of a `reply`: the next message of the halted agent's own session. */
  reply?: string;
}

/** The server run as the resolve response reports it. */
export interface HaltResolutionRun {
  state: 'idle' | 'running' | 'halted' | 'completed' | 'aborted';
  taskId: string | null;
  message: string | null;
  skippedTaskIds: string[];
}

export type HaltResolutionOutcome =
  { ok: true; message: string; run: HaltResolutionRun | null } | { ok: false; message: string };

/**
 * Posts a halt resolution to the named project's run and reports what the server actually did.
 * The cockpit updates only from an `ok` outcome; a refused action (4xx) or a failed request leaves
 * the halt in place.
 */
export async function submitHaltResolution(
  projectId: string,
  request: HaltResolutionRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<HaltResolutionOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(projectRunPath(projectId, 'resolve'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
  } catch (error) {
    return {
      ok: false,
      message: `Resolve request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let body: {
    data?: { message?: string; run?: HaltResolutionRun | null };
    error?: { message?: string };
  } = {};
  try {
    body = await response.json();
  } catch {
    // An empty or non-JSON body still reports the status below.
  }
  if (!response.ok) {
    return {
      ok: false,
      message: body.error?.message ?? `Resolve failed with status ${response.status}`,
    };
  }
  return { ok: true, message: body.data?.message ?? '', run: body.data?.run ?? null };
}
