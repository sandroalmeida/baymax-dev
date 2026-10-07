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
import { sandboxArgs } from '../../types/sandbox.js';
import { HarnessEventStream, createCodexEventParser } from '../events.js';

export class CodexAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'codex';
  readonly name = 'Codex';
  readonly readsEvents = true;
  readonly outputSchemaAs = 'file' as const;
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

    // Only a listed mode is ever passed; anything else throws before a process is started.
    args.push(...sandboxArgs(this.kind, options?.sandbox ?? this.options.sandbox));

    const extraArgs = options?.extraArgs ?? this.options.extraArgs;
    if (extraArgs && extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    // The last message of the run is then JSON text of this schema.
    if (options?.outputSchemaPath) {
      args.push('--output-schema', options.outputSchemaPath);
    }

    // The event stream: one JSON object per line, for every step of the run.
    args.push('--json');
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

    // Listeners get readable text rendered from the events, never the raw JSON lines.
    const events = new HarnessEventStream(createCodexEventParser(), {
      onEvent: options?.onEvent,
      onText: (text) => {
        this.emit('stdout', text);
        this.emit('data:stdout', text);
        options?.onStdoutChunk?.(text);
      },
    });

    const result = await this.supervisor.spawnProcess({
      command: binary,
      args,
      cwd,
      env,
      timeoutMs,
      onStdout: (chunk: string) => events.push(chunk),
      onStderr: (chunk: string) => {
        this.emit('stderr', chunk);
        this.emit('data:stderr', chunk);
        options?.onStderrChunk?.(chunk);
      },
    });

    events.flush();
    return {
      ...toHarnessResult(result),
      stdout: events.text,
      sessionId: events.sessionId,
      usage: events.usage,
      errorText: events.errorText,
      lastMessage: events.lastMessage,
      // With a schema, Codex's last message is the object as JSON text.
      structuredOutput: options?.outputSchemaPath ? events.lastMessage : undefined,
      renderedFromEvents: true,
    };
  }
}

export function createCodexAdapter(options?: CodexAdapterOptions): CodexAdapter {
  return new CodexAdapter(options);
}
