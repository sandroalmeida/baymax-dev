import { HOMELAB_SERVERS, normalizeEndpointUrl } from './adapters/homelab.js';
import type { HomeLabProbeOptions, HomeLabProbeSummary, HomeLabServerHealth } from './types.js';

export const DEFAULT_HOMELAB_PROBE_TIMEOUT_MS = 2000;

/**
 * Pings the /v1/models endpoint of a single home-lab server with a strict 2-second timeout.
 * Measures response latency in milliseconds and extracts loaded model IDs.
 */
export async function probeHomeLabServer(
  serverKey: string,
  serverUrl?: string,
  options?: HomeLabProbeOptions,
): Promise<HomeLabServerHealth> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HOMELAB_PROBE_TIMEOUT_MS;
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const defaultModel =
    HOMELAB_SERVERS[serverKey]?.defaultModel ??
    (serverKey.includes('tesla') ? 'qwen-3.8-27b' : 'gemma-4-26b');

  const rawUrl = serverUrl ?? HOMELAB_SERVERS[serverKey]?.url ?? `http://${serverKey}:8080/v1`;
  const baseUrl = normalizeEndpointUrl(rawUrl);
  const modelsUrl = `${baseUrl}/models`;
  const checkedAt = new Date().toISOString();

  const startTime = performance.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const response = await fetchFn(modelsUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    const durationMs = Math.max(1, Math.round(performance.now() - startTime));

    if (!response.ok) {
      return {
        server: serverKey,
        url: baseUrl,
        online: false,
        latencyMs: durationMs,
        models: [],
        defaultModel,
        error: `HTTP ${response.status} ${response.statusText}`,
        checkedAt,
      };
    }

    const data = (await response.json()) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ id?: string } | string>;
    };

    let modelList: string[] = [];
    if (Array.isArray(data.data)) {
      modelList = data.data
        .map((m) => (typeof m === 'object' && m !== null ? m.id : String(m)))
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
    } else if (Array.isArray(data.models)) {
      modelList = data.models
        .map((m) => (typeof m === 'object' && m !== null ? m.id : String(m)))
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
    }

    return {
      server: serverKey,
      url: baseUrl,
      online: true,
      latencyMs: durationMs,
      models: modelList,
      defaultModel,
      checkedAt,
    };
  } catch (err) {
    const durationMs = Math.max(1, Math.round(performance.now() - startTime));
    const errorMsg =
      err instanceof Error
        ? err.name === 'AbortError' || err.name === 'TimeoutError'
          ? `Probe timed out after ${timeoutMs}ms`
          : err.message
        : String(err);

    return {
      server: serverKey,
      url: baseUrl,
      online: false,
      latencyMs: durationMs,
      models: [],
      defaultModel,
      error: errorMsg,
      checkedAt,
    };
  }
}

/**
 * Pings all configured home-lab servers concurrently and aggregates the health status.
 */
export async function probeAllHomeLabServers(
  options?: HomeLabProbeOptions,
): Promise<HomeLabProbeSummary> {
  const serversConfig = options?.servers ?? HOMELAB_SERVERS;
  const serverEntries = Object.entries(serversConfig);

  const results = await Promise.all(
    serverEntries.map(([key, config]) => probeHomeLabServer(key, config.url, options)),
  );

  const onlineCount = results.filter((r) => r.online).length;

  return {
    servers: results,
    allOnline: results.length > 0 && onlineCount === results.length,
    onlineCount,
    totalCount: results.length,
    checkedAt: new Date().toISOString(),
  };
}
