import { EventEmitter } from 'node:events';
import { AGY_REPLY_REASON, agyEffortProblem } from '../../types/agy.js';
import { sandboxArgs } from '../../types/sandbox.js';
import { HarnessEventStream, createAgyEventParser } from '../events.js';
import { describeInvocation, toHarnessResult } from '../invocation.js';
import { ProcessSupervisor } from '../supervisor.js';
import type {
  HarnessAdapter,
  HarnessExecuteOptions,
  HarnessExecutionResult,
  ProcessExecutionResult,
  SupervisorSpawnOptions,
} from '../types.js';

export interface AgyAdapterOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: string;
  sandbox?: string;
  timeoutMs?: number;
  supervisor?: ProcessSupervisor;
}

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

/** Runs the owner's installed CLI with its own saved login; Baymax handles no credentials. */
export class AgyAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind = 'agy' as const;
  readonly name = 'Antigravity CLI';
  readonly readsEvents = true;
  readonly outputSchemaAs = 'argument' as const;
  readonly resumesSessions = false;
  private readonly supervisor: ProcessSupervisor;

  constructor(private readonly options: AgyAdapterOptions = {}) {
    super();
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
  }

  getSupervisor(): ProcessSupervisor {
    return this.supervisor;
  }

  dispose(): void {
    if (!this.options.supervisor) this.supervisor.dispose();
  }

  buildArgs(prompt: string, options: HarnessExecuteOptions = {}): string[] {
    if (options.resumeSessionId) throw new Error(AGY_REPLY_REASON);
    const model = options.model ?? this.options.model;
    const effort = options.reasoningEffort ?? this.options.reasoningEffort;
    const problem = agyEffortProblem(effort);
    if (problem) throw new Error(problem);
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new Error('Invalid Antigravity timeout');
    const args = [
      '--output-format',
      'stream-json',
      '--print-timeout',
      `${Math.ceil(timeoutMs / 1000)}s`,
    ];
    if (model !== undefined && model !== '') {
      if (typeof model !== 'string' || !model.trim()) throw new Error('Invalid Antigravity model');
      args.push('--model', model);
    }
    if (effort) args.push('--effort', String(effort));
    args.push(
      ...sandboxArgs(this.kind, (options.sandbox ?? this.options.sandbox) as string | undefined),
    );
    if (options.outputSchema) args.push('--json-schema', JSON.stringify(options.outputSchema));
    // Reference repositories are only named in the prompt: `--add-dir` (CLI 1.3.5) adds a
    // workspace folder the agent may also write, and the CLI has no rule that denies the writes.
    // Keep skill expansion enabled. A single prompt is a flag value, including a reply starting '-'.
    args.push('-p', prompt);
    return args;
  }

  async execute(
    prompt: string,
    cwd: string,
    options: HarnessExecuteOptions = {},
  ): Promise<HarnessExecutionResult> {
    if (!prompt || typeof prompt !== 'string') throw new Error('Prompt must be a non-empty string');
    if (!cwd || typeof cwd !== 'string')
      throw new Error('Working directory (cwd) must be provided');
    const binary = this.options.binaryPath ?? 'agy';
    const args = this.buildArgs(prompt, options);
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    options.onInvocation?.(describeInvocation(binary, args, cwd, undefined));
    let results = 0;
    let status: unknown;
    const events = new HarnessEventStream(
      createAgyEventParser(),
      {
        onEvent: (event) => {
          if (event.kind === 'turn_completed') {
            results += 1;
            status = (event.raw as { result?: { status?: unknown } }).result?.status;
          }
          options.onEvent?.(event);
        },
        onText: (text) => {
          this.emit('stdout', text);
          this.emit('data:stdout', text);
          options.onStdoutChunk?.(text);
        },
      },
      'event',
    );
    const spawnOptions: SupervisorSpawnOptions = {
      command: binary,
      args,
      cwd,
      timeoutMs,
      onStdout: (chunk) => events.push(chunk),
      onStderr: (chunk) => {
        this.emit('stderr', chunk);
        this.emit('data:stderr', chunk);
        options.onStderrChunk?.(chunk);
      },
    };
    // No env override: the official CLI owns its existing subscription authentication.
    const result: ProcessExecutionResult = await this.supervisor.spawnProcess(spawnOptions);
    events.flush();
    const run = toHarnessResult(result);
    const completionProblem =
      run.exitCode !== 0 || run.timedOut
        ? events.errorText
        : results !== 1 || status !== 'SUCCESS'
          ? `Antigravity did not complete successfully (${results === 0 ? 'missing final result' : results !== 1 ? 'multiple final results' : String(status ?? 'missing status')})`
          : (events.errorText ??
            (options.outputSchema && events.structuredOutput == null
              ? 'Antigravity returned no structured output for the requested schema'
              : undefined));
    return {
      ...run,
      exitCode: run.exitCode === 0 && completionProblem ? 1 : run.exitCode,
      stdout: events.text,
      sessionId: events.sessionId,
      usage: events.usage,
      errorText:
        [events.errorText, completionProblem]
          .filter(Boolean)
          .filter((v, i, a) => a.indexOf(v) === i)
          .join('\n') || undefined,
      lastMessage: events.lastMessage,
      structuredOutput: completionProblem ? undefined : events.structuredOutput,
      renderedFromEvents: true,
    };
  }
}
