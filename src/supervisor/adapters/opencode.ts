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
import { HarnessEventStream, createOpenCodeEventParser } from '../events.js';
import { ResumedSessionGuard } from '../sessionGuard.js';
import {
  defaultOpenCodeModelRunner,
  OpenCodeModelRunError,
  openCodeModelProblem,
  openCodeSettingProblem,
  parseOpenCodeModels,
} from '../opencodeModels.js';

/** A phase invocation asks OpenCode's native skill tool to load the aligned complete skill. */
export function openCodePrompt(prompt: string): string {
  const call = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)\s+([\s\S]+)$/.exec(prompt);
  return call
    ? `Use the skill tool to load ${call[1]} and follow its complete instructions.\nTask arguments: ${call[2]}`
    : prompt;
}

export class OpenCodeAdapter extends EventEmitter implements HarnessAdapter {
  readonly kind: HarnessKind = 'opencode';
  readonly name: string = 'OpenCode';
  readonly readsEvents = true;
  readonly resumesSessions = true;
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

  buildArgs(prompt: string, options?: OpenCodeExecuteOptions, cwd?: string): string[] {
    const args: string[] = ['run'];

    const model = this.effectiveModel(options);
    if (model) {
      const problem = openCodeModelProblem(model);
      if (problem) throw new Error(problem);
      args.push('--model', model);
    }

    const variant = options?.reasoningEffort ?? this.options.reasoningEffort;
    if (variant) args.push('--variant', variant);
    if (options?.resumeSessionId) args.push('--session', options.resumeSessionId);

    const extraArgs = options?.extraArgs ?? this.options.extraArgs;
    if (extraArgs && extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    // Reference repositories are only named in the prompt: no OpenCode permission setting that
    // reads outside the project while denying writes there has been verified, so none is granted.
    if (cwd) args.push('--dir', cwd);
    args.push('--format', 'json', '--', openCodePrompt(prompt));
    return args;
  }

  private effectiveModel(options?: OpenCodeExecuteOptions): string | undefined {
    const model = options?.model ?? this.options.model;
    const baseUrl = options?.baseUrl ?? this.options.baseUrl;
    return baseUrl && model ? `baymax-local/${model}` : model;
  }

  /** The variables this adapter sets on top of the inherited environment. */
  buildAddedEnv(options?: OpenCodeExecuteOptions): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...options?.env };

    const baseUrl = options?.baseUrl ?? this.options.baseUrl;
    if (baseUrl) {
      const model = options?.model ?? this.options.model;
      if (!model) throw new Error('An explicit local endpoint requires a model');
      const url = new URL(baseUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error('OpenCode endpoint must be an http(s) URL without embedded credentials');
      const inherited = env.OPENCODE_CONFIG_CONTENT ?? process.env.OPENCODE_CONFIG_CONTENT;
      const config = inherited ? (JSON.parse(inherited) as Record<string, unknown>) : {};
      const providers =
        config.provider && typeof config.provider === 'object' ? config.provider : {};
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        ...config,
        provider: {
          ...providers,
          'baymax-local': {
            npm: '@ai-sdk/openai-compatible',
            name: 'Baymax local endpoint',
            options: { baseURL: baseUrl, apiKey: '{env:BAYMAX_OPENCODE_API_KEY}' },
            models: { [model]: { name: model } },
          },
        },
      });
      env.BAYMAX_OPENCODE_API_KEY = options?.apiKey ?? this.options.apiKey ?? 'local';
    }

    const apiKey = options?.apiKey ?? this.options.apiKey;
    if (apiKey && !baseUrl)
      throw new Error(
        'Configure hosted credentials with the native OpenCode login or provider environment key',
      );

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

    const startedAt = Date.now();
    const cancellationRevision = this.supervisor.getCancellationRevision();

    const binary = options?.binaryPath ?? this.options.binaryPath ?? 'opencode';
    const args = this.buildArgs(prompt, options, cwd);
    const env = { ...this.buildEnv(options), PWD: cwd };
    const timeoutMs =
      options?.timeoutMs ?? this.options.timeoutMs ?? this.supervisor.options.defaultTimeoutMs;
    const deadline = timeoutMs && timeoutMs > 0 ? startedAt + timeoutMs : undefined;
    const stopped = (error?: OpenCodeModelRunError): HarnessExecutionResult | undefined => {
      const canceled =
        error?.result.canceled ||
        cancellationRevision !== this.supervisor.getCancellationRevision();
      const timedOut =
        error?.phaseTimedOut === true || (deadline !== undefined && Date.now() >= deadline);
      if (!canceled && !timedOut) return undefined;
      const message = canceled
        ? 'OpenCode execution canceled during model validation'
        : 'OpenCode execution timed out during model validation';
      return {
        exitCode: canceled ? 130 : 124,
        stdout: '',
        stderr: message,
        errorText: message,
        durationMs: Date.now() - startedAt,
        timedOut,
        signal: error?.result.signal ?? null,
        processExitCode: error?.result.exitCode ?? null,
      };
    };
    const stoppedBeforeValidation = stopped();
    if (stoppedBeforeValidation) return stoppedBeforeValidation;
    const model = this.effectiveModel(options);
    if (model) {
      const provider = model.slice(0, model.indexOf('/'));
      const runner = this.options.modelRunner ?? defaultOpenCodeModelRunner;
      let models;
      try {
        models = parseOpenCodeModels(
          await runner(binary, ['models', provider, '--verbose'], cwd, env, {
            supervisor: this.supervisor,
            timeoutMs: deadline === undefined ? undefined : Math.max(1, deadline - Date.now()),
          }),
        );
      } catch (error) {
        const interrupted = stopped(error instanceof OpenCodeModelRunError ? error : undefined);
        if (interrupted) return interrupted;
        // eslint-disable-next-line preserve-caught-error -- Native provider errors may contain credentials.
        throw new Error(
          `OpenCode provider "${provider}" is unavailable or its model listing failed. Configure it with opencode auth login or its documented environment key, then refresh the model catalog.`,
        );
      }
      const interrupted = stopped();
      if (interrupted) return interrupted;
      const selected = models.find((entry) => entry.model === model);
      if (!selected)
        throw new Error(
          `OpenCode model "${model}" is unavailable on its configured provider; refresh the model catalog`,
        );
      const problem = openCodeSettingProblem(
        selected,
        options?.reasoningEffort ?? this.options.reasoningEffort,
      );
      if (problem) throw new Error(problem);
    }
    const interrupted = stopped();
    if (interrupted) return interrupted;
    options?.onInvocation?.(describeInvocation(binary, args, cwd, this.buildAddedEnv(options)));

    const session = new ResumedSessionGuard(options?.resumeSessionId);
    const events = new HarnessEventStream(createOpenCodeEventParser(), {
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

    const stoppedBeforeRun = stopped();
    if (stoppedBeforeRun) return stoppedBeforeRun;

    const result = await this.supervisor.spawnProcess({
      command: binary,
      args,
      cwd,
      env,
      timeoutMs: deadline === undefined ? timeoutMs : Math.max(1, deadline - Date.now()),
      onSpawn: (process) => session.attach(process),
      onStdout: (chunk: string) => events.push(chunk),
      onStderr: (chunk: string) => {
        this.emit('stderr', chunk);
        this.emit('data:stderr', chunk);
        options?.onStderrChunk?.(chunk);
      },
    });

    events.flush();
    const native = toHarnessResult(result);
    return {
      ...native,
      exitCode: result.canceled
        ? 130
        : native.exitCode === 0 && events.errorText
          ? 1
          : native.exitCode,
      durationMs: Date.now() - startedAt,
      timedOut: native.timedOut === true || (deadline !== undefined && Date.now() >= deadline),
      stdout: events.text,
      errorText: events.errorText,
      lastMessage: events.lastMessage,
      sessionId: events.sessionId,
      usage: events.usage,
      renderedFromEvents: true,
      sessionLost: session.result(native.exitCode),
    };
  }
}

export function createOpenCodeAdapter(options?: OpenCodeAdapterOptions): OpenCodeAdapter {
  return new OpenCodeAdapter(options);
}
