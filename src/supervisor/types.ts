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

export interface HarnessAdapter {
  kind: HarnessKind;
  name: string;
  execute(prompt: string, cwd: string): Promise<HarnessExecutionResult>;
}
