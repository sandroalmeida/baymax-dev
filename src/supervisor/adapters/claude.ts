import { EventEmitter } from 'node:events';
import type { HarnessKind } from '../../types/index.js';
import type {
  ClaudeAdapterOptions,
  ClaudeExecuteOptions,
  HarnessAdapter,
  HarnessExecutionResult,
} from '../types.js';
import { ProcessSupervisor } from '../supervisor.js';
import { describeInvocation, toHarnessResult } from '../invocation.js';
import { sandboxArgs } from '../../types/sandbox.js';
import { HarnessEventStream, createClaudeEventParser } from '../events.js';

/**
 * Environment for headless `claude -p` phase runs. In print mode the process exits
 * as soon as the agent ends its turn, killing any backgrounded command (e.g. local CI)
 * and leaving the report badge un-flipped. Disabling background tasks forces every
 * command to run in the foreground; the raised Bash timeouts let long CI runs finish
 * in the foreground instead of being pushed to the background.
 */
export const CLAUDE_HEADLESS_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  BASH_DEFAULT_TIMEOUT_MS: String(30 * 60 * 1000),
  BASH_MAX_TIMEOUT_MS: String(60 * 60 * 1000),
};

export class ClaudeCodeAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'claude';
  readonly name = 'Claude Code';
  readonly readsEvents = true;
  readonly outputSchemaAs = 'argument' as const;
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

    // Only a listed mode is ever passed; anything else throws before a process is started.
    args.push(...sandboxArgs(this.kind, options?.sandbox ?? this.options.sandbox));

    const dangerouslySkipPermissions =
      options?.dangerouslySkipPermissions ?? this.options.dangerouslySkipPermissions;
    if (dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    }

    const extraArgs = options?.extraArgs ?? this.options.extraArgs;
    if (extraArgs && extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    // The run must then end with an object of this schema, returned on the `result` event.
    if (options?.outputSchema) {
      args.push('--json-schema', JSON.stringify(options.outputSchema));
    }

    // The event stream: one JSON object per line, for every step of the run.
    args.push('--output-format', 'stream-json', '--verbose');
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
    const env = { ...CLAUDE_HEADLESS_ENV, ...options?.env };
    options?.onInvocation?.(describeInvocation(binary, args, cwd, env));

    // Listeners get readable text rendered from the events, never the raw JSON lines.
    const events = new HarnessEventStream(createClaudeEventParser(), {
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
      structuredOutput: events.structuredOutput,
      renderedFromEvents: true,
    };
  }
}

export function createClaudeAdapter(options?: ClaudeAdapterOptions): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(options);
}
