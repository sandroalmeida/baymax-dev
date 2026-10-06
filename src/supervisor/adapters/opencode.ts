import { EventEmitter } from 'node:events';
import type { HarnessKind } from '../../types/index.js';
import type {
  HarnessAdapter,
  HarnessExecutionResult,
  OpenCodeAdapterOptions,
  OpenCodeExecuteOptions,
} from '../types.js';
import { ProcessSupervisor } from '../supervisor.js';
import { describeInvocation, toHarnessResult } from '../invocation.js';

export class OpenCodeAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'opencode';
  readonly name: string = 'OpenCode';
  private supervisor: ProcessSupervisor;
  private options: OpenCodeAdapterOptions;

  constructor(options?: OpenCodeAdapterOptions) {
    super();
    this.options = { ...options };
    this.supervisor = (options?.supervisor as ProcessSupervisor) ?? new ProcessSupervisor();
  }

  getSupervisor(): ProcessSupervisor {
    return this.supervisor;
  }

  dispose(): void {
    if (!this.options.supervisor) {
      this.supervisor.destroy();
    }
  }

  buildArgs(prompt: string, options?: OpenCodeExecuteOptions): string[] {
    const args: string[] = ['run'];

    const model = options?.model ?? this.options.model;
    if (model) {
      args.push('--model', model);
    }

    const extraArgs = options?.extraArgs ?? this.options.extraArgs;
    if (extraArgs && extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    args.push(prompt);
    return args;
  }

  /** The variables this adapter sets on top of the inherited environment. */
  buildAddedEnv(options?: OpenCodeExecuteOptions): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...options?.env };

    const baseUrl = options?.baseUrl ?? this.options.baseUrl;
    if (baseUrl) {
      env.OPENAI_BASE_URL = baseUrl;
      env.OPENCODE_BASE_URL = baseUrl;
    }

    const apiKey = options?.apiKey ?? this.options.apiKey;
    if (apiKey) {
      env.OPENAI_API_KEY = apiKey;
      env.OPENCODE_API_KEY = apiKey;
    }

    return env;
  }

  buildEnv(options?: OpenCodeExecuteOptions): NodeJS.ProcessEnv {
    return { ...process.env, ...this.buildAddedEnv(options) };
  }

  async execute(
    prompt: string,
    cwd: string,
    options?: OpenCodeExecuteOptions,
  ): Promise<HarnessExecutionResult> {
    if (!prompt || typeof prompt !== 'string') {
      throw new Error('Prompt must be a non-empty string');
    }
    if (!cwd || typeof cwd !== 'string') {
      throw new Error('Working directory (cwd) must be provided');
    }

    const binary = options?.binaryPath ?? this.options.binaryPath ?? 'opencode';
    const args = this.buildArgs(prompt, options);
    const env = this.buildEnv(options);
    const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs;
    options?.onInvocation?.(describeInvocation(binary, args, cwd, this.buildAddedEnv(options)));

    const result = await this.supervisor.spawnProcess({
      command: binary,
      args,
      cwd,
      env,
      timeoutMs,
      onStdout: (chunk: string) => {
        this.emit('stdout', chunk);
        this.emit('data:stdout', chunk);
        options?.onStdoutChunk?.(chunk);
      },
      onStderr: (chunk: string) => {
        this.emit('stderr', chunk);
        this.emit('data:stderr', chunk);
        options?.onStderrChunk?.(chunk);
      },
    });

    return toHarnessResult(result);
  }
}

export function createOpenCodeAdapter(options?: OpenCodeAdapterOptions): OpenCodeAdapter {
  return new OpenCodeAdapter(options);
}
