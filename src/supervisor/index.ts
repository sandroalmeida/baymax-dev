/**
 * Baymax Multi-Harness Process Supervisor Subsystem
 */

import type { HarnessKind } from '../types/index.js';

export interface SupervisorOptions {
  workingDirectory: string;
  defaultTimeoutMs?: number;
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

export interface ProcessSupervisor {
  options: SupervisorOptions;
  getAdapter(kind: HarnessKind): HarnessAdapter | undefined;
}

export function createProcessSupervisor(options: SupervisorOptions): ProcessSupervisor {
  return {
    options,
    getAdapter(_kind: HarnessKind) {
      return undefined;
    },
  };
}

export const SUPERVISOR_SUBSYSTEM = 'supervisor';
