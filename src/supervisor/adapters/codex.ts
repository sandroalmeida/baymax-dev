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
import { ResumedSessionGuard } from '../sessionGuard.js';

export class CodexAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'codex';
  readonly name = 'Codex';
  readonly readsEvents = true;
  readonly outputSchemaAs = 'file' as const;
  readonly resumesSessions = true;
  readonly reportsSessionUsage = true;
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
    // `exec resume` continues a session: the prompt is its next message.
    const resume = options?.resumeSessionId;
    const args: string[] = resume ? ['exec', 'resume'] : ['exec'];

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
    // Reference repositories need nothing here, and nothing that grants writes may be added: the
    // read-only and workspace-write sandboxes read the whole disk and write only to the working
    // directory and temp folders (checked with `codex sandbox`, codex-cli 0.159.3).
    // danger-full-access has no sandbox at all.
    const sandbox = sandboxArgs(this.kind, options?.sandbox ?? this.options.sandbox);
    if (resume && sandbox.length > 0) {
      // `exec resume` has no --sandbox flag; the same mode is a config override there.
      args.push('-c', `sandbox_mode="${sandbox[1]}"`);
    } else {
      args.push(...sandbox);
    }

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
    // The message is free text, so the options end before the session ID and the message.
    if (resume) args.push('--', resume);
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

    const session = new ResumedSessionGuard(options?.resumeSessionId);
    // Listeners get readable text rendered from the events, never the raw JSON lines.
    const events = new HarnessEventStream(createCodexEventParser(), {
      onEvent: (event) => {
        session.observe(event);
        options?.onEvent?.(event);
      },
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
      onSpawn: (process) => session.attach(process),
      onStdout: (chunk: string) => events.push(chunk),
      onStderr: (chunk: string) => {
        this.emit('stderr', chunk);
        this.emit('data:stderr', chunk);
        options?.onStderrChunk?.(chunk);
      },
    });

    events.flush();
    const harnessResult = toHarnessResult(result);
    return {
      ...harnessResult,
      sessionLost: session.result(harnessResult.exitCode),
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
