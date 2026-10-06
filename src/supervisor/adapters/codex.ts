import { EventEmitter } from 'node:events';
import type { HarnessKind } from '../../types/index.js';
import type {
  CodexAdapterOptions,
  CodexExecuteOptions,
  HarnessAdapter,
  HarnessExecutionResult,
} from '../types.js';
import { ProcessSupervisor } from '../supervisor.js';
import { describeInvocation, toHarnessResult } from '../invocation.js';

export class CodexAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'codex';
  readonly name = 'Codex';
  private supervisor: ProcessSupervisor;
  private options: CodexAdapterOptions;

  constructor(options?: CodexAdapterOptions) {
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

  buildArgs(prompt: string, options?: CodexExecuteOptions): string[] {
    const args: string[] = ['exec'];

    const model = options?.model ?? this.options.model;
    if (model) {
      args.push('--model', model);
    }

    const reasoningEffort = options?.reasoningEffort ?? this.options.reasoningEffort;
    if (reasoningEffort) {
      // codex exec has no --reasoning-effort flag; effort is a config override.
      args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    }

    const extraArgs = options?.extraArgs ?? this.options.extraArgs;
    if (extraArgs && extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    args.push(prompt);
    return args;
  }

  async execute(
    prompt: string,
    cwd: string,
    options?: CodexExecuteOptions,
  ): Promise<HarnessExecutionResult> {
    if (!prompt || typeof prompt !== 'string') {
      throw new Error('Prompt must be a non-empty string');
    }
    if (!cwd || typeof cwd !== 'string') {
      throw new Error('Working directory (cwd) must be provided');
    }

    const binary = options?.binaryPath ?? this.options.binaryPath ?? 'codex';
    const args = this.buildArgs(prompt, options);
    const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs;
    const env = options?.env;
    options?.onInvocation?.(describeInvocation(binary, args, cwd, env));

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

export function createCodexAdapter(options?: CodexAdapterOptions): CodexAdapter {
  return new CodexAdapter(options);
}
