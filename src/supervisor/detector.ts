import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessKind } from '../types/index.js';
import type { HarnessProbeResult, ProbeHarnessOptions } from './types.js';

export interface HarnessMetadata {
  kind: HarnessKind;
  name: string;
  defaultCommand: string;
  versionArgs: string[];
  installHint: string;
}

export const HARNESS_METADATA: Record<HarnessKind, HarnessMetadata> = {
  claude: {
    kind: 'claude',
    name: 'Claude Code',
    defaultCommand: 'claude',
    versionArgs: ['--version'],
    installHint: 'Install Claude Code CLI via npm install -g @anthropic-ai/claude-code',
  },
  codex: {
    kind: 'codex',
    name: 'Codex CLI',
    defaultCommand: 'codex',
    versionArgs: ['--version'],
    installHint: 'Install Codex CLI via npm install -g @openai/codex',
  },
  opencode: {
    kind: 'opencode',
    name: 'OpenCode Interpreter',
    defaultCommand: 'opencode',
    versionArgs: ['--version'],
    installHint: 'Install OpenCode CLI via npm install -g opencode-ai',
  },
  agy: {
    kind: 'agy',
    name: 'Antigravity CLI',
    defaultCommand: 'agy',
    versionArgs: ['--version'],
    installHint:
      'Install Antigravity CLI using https://antigravity.google/docs/cli/install/ and sign in with agy',
  },
};

export const SUPPORTED_HARNESS_KINDS: HarnessKind[] = ['claude', 'codex', 'opencode', 'agy'];

export function findExecutable(command: string, envPath?: string): string | null {
  if (command.includes(path.sep)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      const stat = fs.statSync(command);
      if (!stat.isDirectory()) {
        return path.resolve(command);
      }
    } catch {
      return null;
    }
  }

  const systemPath = envPath !== undefined ? envPath : (process.env.PATH ?? '');
  const pathDirs = systemPath.split(path.delimiter);
  const extensions =
    process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];

  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const ext of extensions) {
      const fullPath = path.join(dir, `${command}${ext}`);
      try {
        fs.accessSync(fullPath, fs.constants.X_OK);
        const stat = fs.statSync(fullPath);
        if (!stat.isDirectory()) {
          return fullPath;
        }
      } catch {
        // continue
      }
    }
  }

  return null;
}

export async function probeHarness(
  kind: HarnessKind,
  options?: ProbeHarnessOptions,
): Promise<HarnessProbeResult> {
  const meta = HARNESS_METADATA[kind];
  if (!meta) {
    throw new Error(`Unsupported harness kind: ${kind}`);
  }

  const customPath = options?.customPaths?.[kind];
  const executablePath = customPath
    ? findExecutable(customPath, options?.envPath)
    : findExecutable(meta.defaultCommand, options?.envPath);

  if (!executablePath) {
    return {
      kind,
      name: meta.name,
      command: meta.defaultCommand,
      available: false,
      installHint: meta.installHint,
    };
  }

  const timeoutMs = options?.timeoutMs ?? 4000;

  try {
    const versionOutput = await new Promise<string>((resolve) => {
      let resolved = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (output: string) => {
        if (resolved) return;
        resolved = true;
        if (timer) clearTimeout(timer);
        resolve(output);
      };

      const child = spawn(executablePath, meta.versionArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish('unknown');
      }, timeoutMs);

      let stdout = '';
      let stderr = '';

      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString();
      });

      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      child.on('error', () => {
        finish('unknown');
      });

      child.on('close', () => {
        finish(stdout.trim() || stderr.trim());
      });
    });

    const firstLine = versionOutput.split('\n')[0]?.trim();

    return {
      kind,
      name: meta.name,
      command: meta.defaultCommand,
      available: true,
      path: executablePath,
      version: firstLine || 'unknown',
    };
  } catch {
    return {
      kind,
      name: meta.name,
      command: meta.defaultCommand,
      available: true,
      path: executablePath,
      version: 'unknown',
    };
  }
}

export async function probeAllHarnesses(
  options?: ProbeHarnessOptions,
): Promise<HarnessProbeResult[]> {
  return Promise.all(SUPPORTED_HARNESS_KINDS.map((kind) => probeHarness(kind, options)));
}
