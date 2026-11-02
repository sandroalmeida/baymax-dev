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
import { ResumedSessionGuard } from '../sessionGuard.js';
import {
  ClaudeConnectionRegistry,
  isolatedClaudeEnv,
  supervisedClaudeAuth,
} from '../claudeConnections.js';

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

/**
 * The `--settings` permissions that let a run read the reference repositories and deny it writes
 * there. Verified on Claude Code 2.1.300 with `--setting-sources ''` (subscription) and `--bare`
 * (API): flag settings still apply, the read rule also admits read-only shell commands (cat, grep,
 * find, ls), and the denials hold in every permission mode, `bypassPermissions` and
 * `--dangerously-skip-permissions` included, for Edit/Write and for shell writes Claude Code
 * recognizes (redirects, touch, cp, mkdir, sed -i, tee). In those two unsandboxed modes a command
 * that writes by other means (an interpreter, `git -C <ref> add`) is not stopped; every other mode
 * asks for approval there, which a headless run refuses. The repositories are not added as working
 * directories (`--add-dir`), which would let edits and file commands in under acceptEdits.
 */
export function claudeReferenceSettings(referenceRepositories: readonly string[]): string {
  // A leading `//` makes a rule path absolute; validation keeps pattern characters out of paths.
  const rules = (tool: string) =>
    referenceRepositories.map((reference) => `${tool}(/${reference}/**)`);
  return JSON.stringify({
    permissions: {
      allow: rules('Read'),
      deny: [...rules('Edit'), ...rules('Write'), ...rules('NotebookEdit')],
    },
  });
}

/** The connection's arguments with this turn's budget in place of the connection's own. */
function withBudget(args: string[], maxBudgetUsd?: number): string[] {
  const flag = args.indexOf('--max-budget-usd');
  if (maxBudgetUsd === undefined || flag < 0) return args;
  return args.with(flag + 1, String(maxBudgetUsd));
}

export class ClaudeCodeAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'claude';
  readonly name = 'Claude Code';
  readonly readsEvents = true;
  readonly outputSchemaAs = 'argument' as const;
  readonly resumesSessions = true;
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

    if (options?.referenceRepositories && options.referenceRepositories.length > 0) {
      args.push('--settings', claudeReferenceSettings(options.referenceRepositories));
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
    // Continues that session: the prompt is its next message, not the start of a new one. The
    // message is free text, so the options end before it: a reply may begin with a hyphen.
    if (options?.resumeSessionId) {
      args.push('--resume', options.resumeSessionId, '-p', '--', prompt);
      return args;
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
    let args = this.buildArgs(prompt, options);
    const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs;
    const started = Date.now();
    const cancellationRevision = this.supervisor.getCancellationRevision();
    const registry =
      this.options.connectionRegistry === null
        ? null
        : (this.options.connectionRegistry ?? new ClaudeConnectionRegistry());
    const connection = registry
      ? await registry.prepare(
          this.options.connection,
          binary,
          Math.min(timeoutMs ?? 10_000, 10_000),
          this.options.connectionBinding,
          supervisedClaudeAuth(this.supervisor, cwd),
        )
      : undefined;
    if (this.supervisor.getCancellationRevision() !== cancellationRevision)
      throw new Error('Claude execution canceled during authentication');
    if (timeoutMs !== undefined && Date.now() - started >= timeoutMs)
      throw new Error('Claude phase timed out during authentication');
    if (connection)
      args = [
        ...withBudget(connection.args, options?.maxBudgetUsd),
        ...(connection.binding.billingMode === 'api' ? ['--add-dir', cwd] : []),
        ...args,
      ];
    const env = {
      ...CLAUDE_HEADLESS_ENV,
      ...options?.env,
      ...(connection
        ? { ...isolatedClaudeEnv({ ...process.env, ...options?.env }), ...connection.env }
        : {}),
    };
    const invocation = describeInvocation(binary, args, cwd, env);
    if (connection) invocation.connection = connection.binding;
    options?.onInvocation?.(invocation);
    const redact = connection?.redact ?? ((text: string) => text);
    const stdoutRedactor = connection?.streamRedactor();
    const stderrRedactor = connection?.streamRedactor();
    let reportedCostUsd: number | undefined;

    const session = new ResumedSessionGuard(options?.resumeSessionId);
    // Listeners get readable text rendered from the events, never the raw JSON lines.
    const events = new HarnessEventStream(createClaudeEventParser(), {
      onEvent: (event) => {
        if (event.kind === 'turn_completed' && event.raw && typeof event.raw === 'object') {
          const cost = (event.raw as Record<string, unknown>).total_cost_usd;
          if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0)
            reportedCostUsd = cost;
        }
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
      quiet: connection?.binding.billingMode === 'api',
      args,
      cwd,
      env,
      timeoutMs:
        timeoutMs === undefined ? undefined : Math.max(1, timeoutMs - (Date.now() - started)),
      onSpawn: (process) => session.attach(process),
      onStdout: (chunk: string) => events.push(stdoutRedactor?.push(chunk) ?? chunk),
      onStderr: (chunk: string) => {
        const safe = stderrRedactor?.push(chunk) ?? chunk;
        this.emit('stderr', safe);
        this.emit('data:stderr', safe);
        options?.onStderrChunk?.(safe);
      },
    });

    if (stdoutRedactor) events.push(stdoutRedactor.flush());
    if (stderrRedactor) {
      const safe = stderrRedactor.flush();
      if (safe) {
        this.emit('stderr', safe);
        this.emit('data:stderr', safe);
        options?.onStderrChunk?.(safe);
      }
    }
    events.flush();
    const harnessResult = toHarnessResult(result);
    return {
      ...harnessResult,
      durationMs: Date.now() - started,
      stderr: redact(harnessResult.stderr),
      reportedCostUsd,
      sessionLost: session.result(harnessResult.exitCode),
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
