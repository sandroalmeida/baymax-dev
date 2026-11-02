import type { HarnessKind } from '../types/index.js';
import type { HarnessEvent, HarnessUsage } from './events.js';

export interface SupervisorOptions {
  workingDirectory?: string;
  defaultTimeoutMs?: number;
  autoCleanupOnExit?: boolean;
}

export interface CancellationOptions {
  gracePeriodMs?: number;
  signal?: NodeJS.Signals;
  escalationSignal?: NodeJS.Signals;
  killProcessTree?: boolean;
}

export interface CancellationResult {
  processId?: string;
  pid?: number;
  success: boolean;
  signalUsed: NodeJS.Signals;
  escalated: boolean;
  durationMs: number;
}

export interface SupervisorSpawnOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdin?: string;
  /** Keep JSON-RPC metadata transports open for dependent requests. */
  stdinOpen?: boolean;
  detached?: boolean;
  /** Private native CLI listing capture; omitted for normal streamed agent runs. */
  stdoutFileDescriptor?: number;
  maxStderrBytes?: number;
  /** Suppress stdout/stderr broadcast events for internal metadata queries. */
  quiet?: boolean;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** Called once the process has started, with the handle that stops it. */
  onSpawn?: (process: ActiveProcess) => void;
}

export interface ProcessExecutionResult {
  command: string;
  args: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** An explicit kill/cancel was requested, even if the child gracefully exited zero. */
  canceled?: boolean;
  outputLimitExceeded?: boolean;
}

export interface ActiveProcess {
  id: string;
  pid: number | undefined;
  command: string;
  args: string[];
  startedAt: number;
  kill(signal?: NodeJS.Signals): boolean;
  cancel?(options?: CancellationOptions): Promise<CancellationResult>;
  writeStdin?(input: string): boolean;
  endStdin?(): void;
}

export interface HarnessExecutionResult {
  /** Claude's estimated conversation total; resumed-turn accounting subtracts the prior total. */
  reportedCostUsd?: number;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** The supervisor stopped the process at its time limit. A CLI may still exit 0 then. */
  timedOut?: boolean;
  /** The signal that ended the process, when one did. */
  signal?: NodeJS.Signals | null;
  /** The exit code the process itself reported; null when a signal ended it (`exitCode` is then 124 or 1). */
  processExitCode?: number | null;
  /** The session (Claude) or thread (Codex) ID the CLI reported, for adapters that read events. */
  sessionId?: string;
  /** The token counts the CLI reported; undefined when no usage event arrived. */
  usage?: HarnessUsage;
  /** The errors the CLI reported in its events, one per line; undefined when it reported none. */
  errorText?: string;
  /** The assistant's last message, for adapters that read events. */
  lastMessage?: string;
  /**
   * What the CLI returned for the schema it was given: an object (Claude), or the last message as
   * the JSON text it is (Codex). Undefined when no schema was given or nothing came back.
   */
  structuredOutput?: unknown;
  /**
   * True when `stdout` is text rendered from the CLI's event stream. It then holds tool output,
   * so nothing in it is the CLI's own usage report.
   */
  renderedFromEvents?: boolean;
  /**
   * Set on a run that was to continue a session and did not: `reported` is the other session
   * that answered (the process was then stopped), or null when the run ended without naming one.
   */
  sessionLost?: { expected: string; reported: string | null };
}

/** The process an adapter is about to spawn. `env` holds only the variables Baymax added. */
export interface HarnessInvocation {
  connection?: import('../types/claudeConnection.js').ClaudeConnectionBinding;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface HarnessExecuteOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  /** Called once, immediately before the process is spawned. */
  onInvocation?: (invocation: HarnessInvocation) => void;
  /** Called for every structured event, in the order the CLI printed them. */
  onEvent?: (event: HarnessEvent) => void;
  /**
   * A JSON schema the run must end with an object of. Only an adapter that names how it takes
   * one (`outputSchemaAs`) passes it on; the result then carries `structuredOutput`.
   */
  outputSchema?: Readonly<Record<string, unknown>>;
  /** The same schema as a file, for an adapter whose CLI reads it from one. */
  outputSchemaPath?: string;
  /**
   * The session to continue: the prompt is then its next message. Only an adapter that says it
   * can (`resumesSessions`) takes it, and it stops the process when another session answers.
   */
  resumeSessionId?: string;
  /** The budget of this turn, in place of the connection's own. */
  maxBudgetUsd?: number;
  /**
   * Real paths of repositories outside the working directory the run may read but never write.
   * Only an adapter whose harness can deny the writes grants access (Claude); others ignore it.
   */
  referenceRepositories?: readonly string[];
  [key: string]: unknown;
}

export interface HarnessAdapter {
  kind: HarnessKind;
  name: string;
  /**
   * True when the adapter reads its CLI's output as events. Its stdout chunks are then readable
   * text rendered from those events, not the CLI's raw output.
   */
  readsEvents?: boolean;
  /**
   * How the adapter's CLI takes an output schema: as an argument or as a file. Unset when it
   * takes none, and a run through it then returns no `structuredOutput`.
   */
  outputSchemaAs?: 'argument' | 'file';
  /** True when the adapter can continue a session by its ID (`resumeSessionId`). */
  resumesSessions?: boolean;
  /**
   * True when the usage its CLI reports on a continued session is the session's total, not the
   * turn's (Codex). Unset when it is the turn's.
   */
  reportsSessionUsage?: boolean;
  execute(
    prompt: string,
    cwd: string,
    options?: HarnessExecuteOptions,
  ): Promise<HarnessExecutionResult>;
}

export interface ClaudeAdapterOptions {
  connection?: string;
  connectionBinding?: import('../types/claudeConnection.js').ClaudeConnectionBinding;
  /** Trusted runtime injection; null only for offline CLI protocol fixtures. */
  connectionRegistry?: import('./claudeConnections.js').ClaudeConnectionRegistry | null;
  binaryPath?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | string;
  /** One of Claude's `--permission-mode` choices; unset passes no flag. */
  sandbox?: string;
  dangerouslySkipPermissions?: boolean;
  timeoutMs?: number;
  extraArgs?: string[];
  supervisor?: unknown;
}

export interface ClaudeExecuteOptions extends HarnessExecuteOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | string;
  sandbox?: string;
  dangerouslySkipPermissions?: boolean;
  extraArgs?: string[];
}

export interface CodexAdapterOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | string;
  /** One of Codex's `--sandbox` modes; unset passes no flag. */
  sandbox?: string;
  timeoutMs?: number;
  extraArgs?: string[];
  supervisor?: unknown;
}

export interface CodexExecuteOptions extends HarnessExecuteOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | string;
  sandbox?: string;
  extraArgs?: string[];
}

export interface OpenCodeAdapterOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: string;
  /** Injectable strict listing for adapter validation and offline fixtures. */
  modelRunner?: import('./opencodeModels.js').OpenCodeModelRunner;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  extraArgs?: string[];
  supervisor?: unknown;
}

export interface OpenCodeExecuteOptions extends HarnessExecuteOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: string;
  baseUrl?: string;
  apiKey?: string;
  extraArgs?: string[];
}

export interface HomeLabEndpointConfig {
  name: string;
  url: string;
  defaultModel: string;
  description?: string;
}

export interface HomeLabAdapterOptions extends OpenCodeAdapterOptions {
  server?: string;
  endpoint?: string;
  endpointUrl?: string;
  fetchFn?: typeof fetch;
}

export interface HomeLabExecuteOptions extends OpenCodeExecuteOptions {
  server?: string;
  endpoint?: string;
  endpointUrl?: string;
}

export interface HomeLabServerHealth {
  server: string;
  name?: string;
  lastSuccessfulAt?: string;
  /** /models advertises availability; it does not prove a backend has loaded the model. */
  loadedStatus?: 'unknown';
  url: string;
  online: boolean;
  latencyMs: number;
  models: string[];
  defaultModel: string;
  error?: string;
  checkedAt: string;
}

export interface HomeLabProbeOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  servers?: Record<string, { name: string; url: string; defaultModel: string }>;
}

export interface HomeLabProbeSummary {
  servers: HomeLabServerHealth[];
  allOnline: boolean;
  onlineCount: number;
  totalCount: number;
  checkedAt: string;
}

export interface HarnessProbeResult {
  kind: HarnessKind;
  name: string;
  command: string;
  available: boolean;
  path?: string;
  version?: string;
  installHint?: string;
}

export interface ProbeHarnessOptions {
  envPath?: string;
  timeoutMs?: number;
  customPaths?: Partial<Record<HarnessKind, string>>;
}
