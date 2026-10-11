import type { HarnessKind } from '../../types/index.js';
import type {
  HarnessExecutionResult,
  HomeLabAdapterOptions,
  HomeLabEndpointConfig,
  HomeLabExecuteOptions,
} from '../types.js';
import { OpenCodeAdapter } from './opencode.js';

export const HOMELAB_SERVERS: Record<string, HomeLabEndpointConfig> = {
  'llm-server': {
    name: 'llm-server',
    url: 'http://llm-server:8080/v1',
    defaultModel: 'gemma-4-26b',
    description: 'Private home-lab inference node for Gemma 4 26B',
  },
  'tesla-server': {
    name: 'tesla-server',
    url: 'http://tesla-server:8080/v1',
    defaultModel: 'qwen-3.8-27b',
    description: 'Private home-lab inference node for Qwen 3.8 27B',
  },
} as const;

export const STATIC_MODEL_ROUTING: Record<
  string,
  { url: string; server: string; defaultModel: string }
> = {
  'gemma-4-26b': {
    url: HOMELAB_SERVERS['llm-server'].url,
    server: HOMELAB_SERVERS['llm-server'].name,
    defaultModel: 'gemma-4-26b',
  },
  'gemma-26b': {
    url: HOMELAB_SERVERS['llm-server'].url,
    server: HOMELAB_SERVERS['llm-server'].name,
    defaultModel: 'gemma-4-26b',
  },
  'qwen-3.8-27b': {
    url: HOMELAB_SERVERS['tesla-server'].url,
    server: HOMELAB_SERVERS['tesla-server'].name,
    defaultModel: 'qwen-3.8-27b',
  },
  'qwen-27b': {
    url: HOMELAB_SERVERS['tesla-server'].url,
    server: HOMELAB_SERVERS['tesla-server'].name,
    defaultModel: 'qwen-3.8-27b',
  },
};

/**
 * Normalizes an endpoint URL ensuring the /v1 path suffix required by OpenAI-compatible endpoints.
 */
export function normalizeEndpointUrl(endpoint: string): string {
  if (!endpoint || typeof endpoint !== 'string') {
    throw new Error('Endpoint URL must be a non-empty string');
  }

  let cleaned = endpoint.trim();
  // Remove trailing slashes
  while (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }

  if (!cleaned.endsWith('/v1')) {
    cleaned = `${cleaned}/v1`;
  }

  return cleaned;
}

/**
 * Resolves static endpoint configuration from a model identifier, explicit server, or explicit endpoint.
 * Enforces Architecture Decision 10: static explicit assignment, rejecting unconfigured dynamic dispatch.
 */
export function resolveHomeLabEndpoint(
  model?: string,
  explicitEndpoint?: string,
  server?: string,
): { url: string; server: string; model: string } {
  // 1. Explicit endpoint parameter override
  if (explicitEndpoint && explicitEndpoint.trim().length > 0) {
    const normalizedUrl = normalizeEndpointUrl(explicitEndpoint);
    let inferredServer = server ?? 'custom';
    if (!server) {
      if (normalizedUrl.includes('llm-server')) {
        inferredServer = 'llm-server';
      } else if (normalizedUrl.includes('tesla-server')) {
        inferredServer = 'tesla-server';
      }
    }
    const resolvedModel =
      model ??
      (inferredServer in HOMELAB_SERVERS
        ? HOMELAB_SERVERS[inferredServer].defaultModel
        : 'default');

    return {
      url: normalizedUrl,
      server: inferredServer,
      model: resolvedModel,
    };
  }

  // 2. Explicit server parameter
  if (server && server.trim().length > 0) {
    const srv = server.trim().toLowerCase();
    const config = HOMELAB_SERVERS[srv];
    if (config) {
      return {
        url: config.url,
        server: config.name,
        model: model ?? config.defaultModel,
      };
    }
    throw new Error(
      `Unknown home-lab server "${server}". Static routing requires a known server (llm-server, tesla-server) or explicit endpoint URL.`,
    );
  }

  // 3. Static model routing table lookup
  if (model && model.trim().length > 0) {
    const normalizedModel = model.trim().toLowerCase();
    const route = STATIC_MODEL_ROUTING[normalizedModel];
    if (route) {
      return {
        url: route.url,
        server: route.server,
        model,
      };
    }
    throw new Error(
      `No static home-lab route for model "${model}". Static routing requires explicit mapping or known models (gemma-4-26b, qwen-3.8-27b). Dynamic load balancing is disabled.`,
    );
  }

  throw new Error(
    'HomeLab adapter requires at least one of model, server, or explicit endpointUrl to resolve routing.',
  );
}

/**
 * Adapter for private home-lab inference servers over Tailscale using OpenCode CLI.
 * Enforces static deterministic routing (llm-server for Gemma 4 26B, tesla-server for Qwen 3.8 27B)
 * without dynamic load balancing.
 */
export class HomeLabAdapter extends OpenCodeAdapter {
  override readonly kind: HarnessKind = 'opencode';
  override readonly name: string = 'HomeLab OpenCode';
  private homelabOptions: HomeLabAdapterOptions;

  constructor(options?: HomeLabAdapterOptions) {
    const target = resolveHomeLabEndpoint(
      options?.model,
      options?.endpointUrl ?? options?.baseUrl,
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
    const explicitEndpoint = options?.endpointUrl ?? options?.baseUrl;
    const explicitServer = options?.server;
    const model = options?.model;

    if (explicitEndpoint || explicitServer || model) {
      return resolveHomeLabEndpoint(
        model ?? this.homelabOptions.model,
        explicitEndpoint ??
          (model ? undefined : (this.homelabOptions.endpointUrl ?? this.homelabOptions.baseUrl)),
        explicitServer ?? (model ? undefined : this.homelabOptions.server),
      );
    }

    return resolveHomeLabEndpoint(
      this.homelabOptions.model,
      this.homelabOptions.endpointUrl ?? this.homelabOptions.baseUrl,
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
    const target = this.resolveTarget(options);

    return super.execute(prompt, cwd, {
      ...options,
      model: options?.model ?? this.homelabOptions.model ?? target.model,
      baseUrl: target.url,
    });
  }
}

export function createHomeLabAdapter(options?: HomeLabAdapterOptions): HomeLabAdapter {
  return new HomeLabAdapter(options);
}
