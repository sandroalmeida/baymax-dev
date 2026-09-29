import { EventEmitter } from 'node:events';
import type { HarnessKind } from '../../types/index.js';
import type {
  ClaudeAdapterOptions,
  ClaudeExecuteOptions,
  HarnessAdapter,
  HarnessExecutionResult,
} from '../types.js';
import { ProcessSupervisor } from '../supervisor.js';

export class ClaudeCodeAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'claude';
  readonly name = 'Claude Code';
  private supervisor: ProcessSupervisor;
  private options: ClaudeAdapterOptions;

  constructor(options?: ClaudeAdapterOptions) {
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

  buildArgs(prompt: string, options?: ClaudeExecuteOptions): string[] {
    const args: string[] = [];

    const model = options?.model ?? this.options.model;
    if (model) {
      args.push('--model', model);
    }

    const reasoningEffort = options?.reasoningEffort ?? this.options.reasoningEffort;
    if (reasoningEffort) {
      args.push('--effort', reasoningEffort);
    }

    const dangerouslySkipPermissions =
      options?.dangerouslySkipPermissions ?? this.options.dangerouslySkipPermissions;
    if (dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    }

    const extraArgs = options?.extraArgs ?? this.options.extraArgs;
    if (extraArgs && extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    args.push('-p', prompt);
    return args;
  }

  async execute(
    prompt: string,
    cwd: string,
    options?: ClaudeExecuteOptions,
  ): Promise<HarnessExecutionResult> {
    if (!prompt || typeof prompt !== 'string') {
      throw new Error('Prompt must be a non-empty string');
    }
    if (!cwd || typeof cwd !== 'string') {
      throw new Error('Working directory (cwd) must be provided');
    }

    const binary = options?.binaryPath ?? this.options.binaryPath ?? 'claude';
    const args = this.buildArgs(prompt, options);
    const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs;
    const env = options?.env;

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

    return {
      exitCode: result.exitCode ?? (result.timedOut ? 124 : 1),
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
    };
  }
}

export function createClaudeAdapter(options?: ClaudeAdapterOptions): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(options);
}
