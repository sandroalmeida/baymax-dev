import type { HarnessKind } from '../../types/index.js';
import type {
  HarnessExecutionResult,
  HomeLabAdapterOptions,
  HomeLabEndpointConfig,
  HomeLabExecuteOptions,
} from '../types.js';
import { probeHomeLabServer } from '../homelabProbe.js';
import { OpenCodeAdapter } from './opencode.js';
import { effectiveHomeLabEndpoint, normalizeEndpointUrl } from '../../types/homeLabRoute.js';
export { normalizeEndpointUrl } from '../../types/homeLabRoute.js';

export const HOMELAB_SERVERS: Record<string, HomeLabEndpointConfig> = {
  'llm-server': {
    name: 'llm-server',
    url: 'http://llm-server:8080/v1',
    defaultModel: '',
    description: 'Initial private inference endpoint',
  },
  'tesla-server': {
    name: 'tesla-server',
    url: 'http://tesla-server:8080/v1',
    defaultModel: '',
    description: 'Initial private inference endpoint',
  },
} as const;

/**
 * Resolves an explicit route, preserving the exact API model. Family-name inference is forbidden.
 */
export function resolveHomeLabEndpoint(
  model?: string,
  explicitEndpoint?: string,
  server?: string,
): { url: string; server: string; model: string } {
  // eslint-disable-next-line no-control-regex -- Advertised model IDs must be safe CLI strings.
  if (!model || !model.trim() || /[\s\x00-\x1f]/.test(model))
    throw new Error('HomeLab requires an exact advertised model ID; discover and select a model');
  if (explicitEndpoint)
    return { url: normalizeEndpointUrl(explicitEndpoint), server: server ?? 'custom', model };
  if (server && HOMELAB_SERVERS[server]) return { url: HOMELAB_SERVERS[server].url, server, model };
  throw new Error(
    'HomeLab requires an explicit endpoint URL and exact model; choose a registered server (legacy initial server IDs remain supported)',
  );
}

/**
 * Adapter for private home-lab inference servers over Tailscale using OpenCode CLI.
 * Checks the saved endpoint without substituting servers or models.
 */
export class HomeLabAdapter extends OpenCodeAdapter {
  override readonly kind: HarnessKind = 'opencode';
  override readonly name: string = 'HomeLab OpenCode';
  private homelabOptions: HomeLabAdapterOptions;

  constructor(options?: HomeLabAdapterOptions) {
    const target = resolveHomeLabEndpoint(
      options?.model,
      effectiveHomeLabEndpoint(options),
      options?.server,
    );

    super({
      ...options,
      model: options?.model ?? target.model,
      baseUrl: target.url,
    });

    this.homelabOptions = {
      ...options,
    };
  }

  private resolveTarget(options?: HomeLabExecuteOptions): {
    url: string;
    server: string;
    model: string;
  } {
    const explicitEndpoint = effectiveHomeLabEndpoint(options);
    const explicitServer = options?.server;
    const model = options?.model;

    if (explicitEndpoint || explicitServer || model) {
      return resolveHomeLabEndpoint(
        model ?? this.homelabOptions.model,
        explicitEndpoint ?? effectiveHomeLabEndpoint(this.homelabOptions),
        explicitServer ?? this.homelabOptions.server,
      );
    }

    return resolveHomeLabEndpoint(
      this.homelabOptions.model,
      effectiveHomeLabEndpoint(this.homelabOptions),
      this.homelabOptions.server,
    );
  }

  getEndpointConfig(): { url: string; server: string; model: string } {
    return this.resolveTarget();
  }

  override buildAddedEnv(options?: HomeLabExecuteOptions): NodeJS.ProcessEnv {
    const target = this.resolveTarget(options);

    const env = super.buildAddedEnv({
      ...options,
      baseUrl: target.url,
    });

    env.HOMELAB_SERVER = target.server;
    env.HOMELAB_MODEL = target.model;

    return env;
  }

  override buildArgs(prompt: string, options?: HomeLabExecuteOptions, cwd?: string): string[] {
    const target = this.resolveTarget(options);

    return super.buildArgs(
      prompt,
      {
        ...options,
        model: options?.model ?? this.homelabOptions.model ?? target.model,
        baseUrl: target.url,
      },
      cwd,
    );
  }

  override async execute(
    prompt: string,
    cwd: string,
    options?: HomeLabExecuteOptions,
  ): Promise<HarnessExecutionResult> {
    const started = Date.now();
    const supervisor = this.getSupervisor();
    const revision = supervisor.getCancellationRevision();
    const timeoutMs =
      options?.timeoutMs ?? this.homelabOptions.timeoutMs ?? supervisor.options.defaultTimeoutMs;
    const target = this.resolveTarget(options);
    const interrupted = (): HarnessExecutionResult | undefined => {
      const canceled = revision !== supervisor.getCancellationRevision();
      const timedOut = Boolean(timeoutMs && Date.now() - started >= timeoutMs);
      if (!canceled && !timedOut) return undefined;
      return {
        exitCode: canceled ? 130 : 124,
        stdout: '',
        stderr: canceled ? 'HomeLab discovery canceled' : 'HomeLab discovery timed out',
        durationMs: Date.now() - started,
        timedOut,
      };
    };
    const before = interrupted();
    if (before) return before;
    const controller = new AbortController();
    let interval: ReturnType<typeof setInterval> | undefined;
    const canceled = new Promise<undefined>((resolve) => {
      interval = setInterval(() => {
        if (interrupted()) {
          controller.abort();
          resolve(undefined);
        }
      }, 10);
    });
    let health;
    try {
      health = await Promise.race([
        probeHomeLabServer(target.server, target.url, {
          fetchFn: this.homelabOptions.fetchFn,
          signal: controller.signal,
          timeoutMs: Math.max(1, Math.min(2000, timeoutMs ?? 2000)),
        }),
        canceled,
      ]);
    } finally {
      clearInterval(interval);
      controller.abort();
    }
    const stopped = interrupted();
    if (stopped) return stopped;
    if (!health?.online)
      throw new Error(
        `HomeLab server "${target.server}" is unavailable at ${target.url}; refresh discovery or fix the saved endpoint`,
      );
    if (!health.models.includes(target.model))
      throw new Error(
        `HomeLab model "${target.model}" is no longer advertised by "${target.server}"; refresh discovery and choose a model explicitly`,
      );
    const result = await super.execute(prompt, cwd, {
      ...options,
      model: target.model,
      baseUrl: target.url,
      timeoutMs: timeoutMs ? Math.max(1, timeoutMs - (Date.now() - started)) : undefined,
    });
    return { ...result, durationMs: Date.now() - started };
  }
}

export function createHomeLabAdapter(options?: HomeLabAdapterOptions): HomeLabAdapter {
  return new HomeLabAdapter(options);
}
