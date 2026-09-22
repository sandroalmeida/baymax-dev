import type { HarnessKind } from '../types/index.js';

export interface SupervisorOptions {
  workingDirectory?: string;
  defaultTimeoutMs?: number;
  autoCleanupOnExit?: boolean;
}

export interface SupervisorSpawnOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdin?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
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
}

export interface ActiveProcess {
  id: string;
  pid: number | undefined;
  command: string;
  args: string[];
  startedAt: number;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface HarnessExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface HarnessExecuteOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  [key: string]: unknown;
}

export interface HarnessAdapter {
  kind: HarnessKind;
  name: string;
  execute(
    prompt: string,
    cwd: string,
    options?: HarnessExecuteOptions,
  ): Promise<HarnessExecutionResult>;
}

export interface ClaudeAdapterOptions {
  binaryPath?: string;
  model?: string;
  dangerouslySkipPermissions?: boolean;
  timeoutMs?: number;
  extraArgs?: string[];
  supervisor?: unknown;
}

export interface ClaudeExecuteOptions extends HarnessExecuteOptions {
  binaryPath?: string;
  model?: string;
  dangerouslySkipPermissions?: boolean;
  extraArgs?: string[];
}

export interface CodexAdapterOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | string;
  timeoutMs?: number;
  extraArgs?: string[];
  supervisor?: unknown;
}

export interface CodexExecuteOptions extends HarnessExecuteOptions {
  binaryPath?: string;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | string;
  extraArgs?: string[];
}

export interface OpenCodeAdapterOptions {
  binaryPath?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  extraArgs?: string[];
  supervisor?: unknown;
}

export interface OpenCodeExecuteOptions extends HarnessExecuteOptions {
  binaryPath?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  extraArgs?: string[];
}
