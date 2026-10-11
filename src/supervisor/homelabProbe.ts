import { HOMELAB_SERVERS, normalizeEndpointUrl } from './adapters/homelab.js';
import type { HomeLabProbeOptions, HomeLabProbeSummary, HomeLabServerHealth } from './types.js';
import type { PipelineRecord } from '../db/types.js';
import { parseStageParameters } from '../orchestrator/stageParameters.js';
import { resolveHomeLabEndpoint } from './adapters/homelab.js';
import { effectiveHomeLabEndpoint } from '../types/homeLabRoute.js';

export const DEFAULT_HOMELAB_PROBE_TIMEOUT_MS = 2000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Strict, bounded advertisement probe. Empty is authoritative; malformed is not. */
export async function probeHomeLabServer(
  serverKey: string,
  serverUrl?: string,
  options?: HomeLabProbeOptions,
): Promise<HomeLabServerHealth> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HOMELAB_PROBE_TIMEOUT_MS;
  const baseUrl = normalizeEndpointUrl(serverUrl ?? HOMELAB_SERVERS[serverKey]?.url ?? '');
  const checkedAt = new Date().toISOString();
  const started = performance.now();
  const controller = new AbortController();
  const externalAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', externalAbort, { once: true });
  if (options?.signal?.aborted) controller.abort();
  const aborted = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) reject(new Error('Probe canceled'));
    else
      controller.signal.addEventListener('abort', () => reject(new Error('Probe canceled')), {
        once: true,
      });
  });
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new Error(`Probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  const common = () => ({
    server: serverKey,
    url: baseUrl,
    checkedAt,
    latencyMs: Math.max(1, Math.round(performance.now() - started)),
    loadedStatus: 'unknown' as const,
  });
  try {
    const models = await Promise.race([
      timeout,
      aborted,
      (async () => {
        const response = await (options?.fetchFn ?? globalThis.fetch)(`${baseUrl}/models`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (!response.body) throw new Error('Invalid model listing');
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_RESPONSE_BYTES) throw new Error('Model listing exceeds 2 MiB');
            chunks.push(value);
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const list = data.data ?? data.models;
        if (!Array.isArray(list)) throw new Error('Invalid model listing');
        const ids = list.map((entry) =>
          typeof entry === 'string'
            ? entry
            : entry && typeof entry === 'object'
              ? (entry as { id?: unknown }).id
              : undefined,
        );
        // eslint-disable-next-line no-control-regex -- Reject malformed advertised IDs.
        if (ids.some((id) => typeof id !== 'string' || !id || /[\s\x00-\x1f]/.test(id)))
          throw new Error('Invalid model ID in listing');
        return [...new Set(ids as string[])];
      })(),
    ]);
    return {
      ...common(),
      online: true,
      models,
      defaultModel: models[0] ?? '',
      lastSuccessfulAt: checkedAt,
    };
  } catch (error) {
    return {
      ...common(),
      online: false,
      models: [],
      defaultModel: '',
      error: controller.signal.aborted
        ? `Probe timed out after ${timeoutMs}ms`
        : error instanceof Error && /^(HTTP \d+|Invalid model|Model listing)/.test(error.message)
          ? error.message
          : 'Unable to discover server models',
    };
  } finally {
    clearTimeout(timeoutId);
    options?.signal?.removeEventListener('abort', externalAbort);
    controller.abort();
  }
}

export async function probeAllHomeLabServers(
  options?: HomeLabProbeOptions,
): Promise<HomeLabProbeSummary> {
  const results = await Promise.all(
    Object.entries(options?.servers ?? HOMELAB_SERVERS).map(([key, config]) =>
      probeHomeLabServer(key, config.url, options),
    ),
  );
  const onlineCount = results.filter((result) => result.online).length;
  return {
    servers: results,
    allOnline: results.length > 0 && onlineCount === results.length,
    onlineCount,
    totalCount: results.length,
    checkedAt: new Date().toISOString(),
  };
}

/** Check every selected local model before a new task captures its pipeline snapshot. */
export async function assertHomeLabPipelineAvailable(
  pipeline: PipelineRecord,
  options?: HomeLabProbeOptions,
): Promise<void> {
  const observations = new Map<string, HomeLabServerHealth>();
  for (const phase of ['refine', 'implement', 'review', 'rework'] as const) {
    const stage = pipeline[phase];
    if (!['opencode', 'homelab'].includes(stage.harness.toLowerCase())) continue;
    const parameters = parseStageParameters(stage.parameters ?? pipeline.stageOverrides?.[phase]);
    const endpoint = effectiveHomeLabEndpoint(parameters);
    if (stage.harness.toLowerCase() !== 'homelab' && !parameters.server && !endpoint) continue;
    const route = resolveHomeLabEndpoint(stage.model, endpoint, parameters.server);
    let observation = observations.get(route.url);
    if (!observation) {
      observation = await probeHomeLabServer(route.server, route.url, options);
      observations.set(route.url, observation);
    }
    if (!observation.online)
      throw new Error(
        `HomeLab preflight: ${phase} server "${route.server}" is unavailable at ${route.url}; refresh discovery or fix the saved endpoint`,
      );
    if (!observation.models.includes(route.model))
      throw new Error(
        `HomeLab preflight: ${phase} model "${route.model}" is no longer advertised by "${route.server}"; refresh discovery and choose a model explicitly`,
      );
  }
}
