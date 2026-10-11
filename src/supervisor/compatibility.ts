import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PipelineStageConfig } from '../db/types.js';
import { sandboxFlag } from '../types/sandbox.js';
import { AGY_REPLY_REASON } from '../types/agy.js';

export function unsupportedReplyReason(harness: string): string | undefined {
  return harness.toLowerCase() === 'agy' ? AGY_REPLY_REASON : undefined;
}

const execFileAsync = promisify(execFile);

export type CompatibilityIssueKind =
  'missing-binary' | 'unreadable-help' | 'unsupported-flag' | 'no-adapter';

/** Why a pipeline stage cannot run on this machine, stated for the operator. */
export interface CompatibilityIssue {
  kind: CompatibilityIssueKind;
  harness: string;
  phase?: string;
  binary?: string;
  flag?: string;
  version?: string;
  message: string;
}

/**
 * Runs a CLI and returns its combined output. Rejects with code ENOENT when the binary cannot be
 * found, and with any other error when it is present but its output cannot be read.
 */
export type HelpRunner = (binary: string, args: string[]) => Promise<string>;

/**
 * Identifies the file a binary name resolves to on PATH right now (path, size, mtime), or null
 * when nothing on PATH has that name. An install, upgrade or PATH change gives a new fingerprint.
 */
export type BinaryFingerprint = (binary: string) => Promise<string | null>;

/** The binary, help invocation and flags an adapter would use for one stage. */
export interface StageCommand {
  binary: string;
  helpArgs: string[];
  flags: string[];
}

const HELP_TIMEOUT_MS = 10_000;

export function createHelpRunner(timeoutMs = HELP_TIMEOUT_MS): HelpRunner {
  return async (binary, args) => {
    try {
      const { stdout, stderr } = await execFileAsync(binary, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      return `${stdout}\n${stderr}`;
    } catch (error) {
      const err = error as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        killed?: boolean;
      };
      if (err.code === 'ENOENT') throw err;
      if (err.killed) throw new Error(`timed out after ${timeoutMs / 1000} s`, { cause: error });
      // A string code is a spawn failure (EACCES, …): the binary is there but did not run.
      if (typeof err.code === 'string') throw new Error(err.code, { cause: error });
      const output = `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
      // 127 is "command not found": a wrapper or shim whose real CLI is not installed.
      if (err.code === 127) {
        const reason = output.trim().split('\n')[0] || 'command not found';
        throw Object.assign(new Error(reason, { cause: error }), { code: 'ENOENT' });
      }
      if (!output.trim())
        throw new Error(`exited ${String(err.code)} with no output`, { cause: error });
      // Some CLIs print help and exit non-zero; their output still lists the flags.
      return output;
    }
  };
}

export const defaultHelpRunner: HelpRunner = createHelpRunner();

export const defaultFingerprint: BinaryFingerprint = async (binary) => {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      const real = await fs.realpath(path.join(dir, binary));
      const stat = await fs.stat(real);
      if (stat.isFile()) return `${real}\0${stat.size}\0${stat.mtimeMs}`;
    } catch {
      // Not in this directory.
    }
  }
  return null;
};

/**
 * The command line an adapter emits for a stage, reduced to what the preflight checks. Mirrors
 * the adapters' `buildArgs` for the options a pipeline stage can set.
 */
export function stageCommand(stage: PipelineStageConfig): StageCommand | null {
  const harness = stage.harness.toLowerCase();
  if (harness === 'claude' || harness === 'claude-code') {
    const flags = ['--model'];
    if (stage.effort) flags.push('--effort');
    if (stage.sandbox) flags.push(sandboxFlag(harness)!);
    return {
      binary: 'claude',
      helpArgs: ['--help'],
      flags: [...flags, '--json-schema', '--output-format', '--verbose', '-p'],
    };
  }
  if (harness === 'codex') {
    const flags = ['--model'];
    if (stage.effort) flags.push('-c');
    if (stage.sandbox) flags.push(sandboxFlag(harness)!);
    return {
      binary: 'codex',
      helpArgs: ['exec', '--help'],
      flags: [...flags, '--output-schema', '--json'],
    };
  }
  if (harness === 'agy') {
    return {
      binary: 'agy',
      helpArgs: ['--help'],
      flags: [
        '--model',
        '--output-format',
        '--json-schema',
        '--print-timeout',
        '-p',
        ...(stage.effort ? ['--effort'] : []),
        ...(stage.sandbox ? [stage.sandbox === 'sandbox' ? '--sandbox' : '--mode'] : []),
      ],
    };
  }
  if (harness === 'opencode' || harness === 'homelab') {
    return {
      binary: 'opencode',
      helpArgs: ['run', '--help'],
      flags: ['--model', '--dir', '--format', ...(stage.effort ? ['--variant'] : [])],
    };
  }
  return null;
}

/**
 * The command line an adapter emits to continue a session with a reply, reduced to what is
 * checked before one is sent. Null for a harness whose adapter cannot continue a session.
 */
export function replyCommand(stage: PipelineStageConfig): StageCommand | null {
  const harness = stage.harness.toLowerCase();
  if (harness === 'claude' || harness === 'claude-code') {
    const command = stageCommand(stage)!;
    return {
      ...command,
      flags: [...command.flags.filter((flag) => flag !== '-p'), '--resume', '-p'],
    };
  }
  if (harness === 'codex') {
    // `exec resume` takes the sandbox as a config override, as it takes the effort.
    const flags = ['--model'];
    if (stage.effort || stage.sandbox) flags.push('-c');
    return {
      binary: 'codex',
      helpArgs: ['exec', 'resume', '--help'],
      flags: [...flags, '--output-schema', '--json'],
    };
  }
  if (harness === 'opencode' || harness === 'homelab') {
    const command = stageCommand(stage)!;
    return { ...command, flags: [...command.flags, '--session'] };
  }
  return null;
}

function listsFlag(help: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[\\s,\\[])${escaped}([\\s,=\\]<]|$)`, 'm').test(help);
}

/**
 * Checks, without running any agent, that each stage's CLI is installed and lists every flag the
 * adapter would pass. Help is cached per resolved binary file and reported version.
 */
export class HarnessCompatibilityChecker {
  private readonly cache = new Map<string, Promise<string>>();

  constructor(
    private readonly runHelp: HelpRunner = defaultHelpRunner,
    private readonly fingerprint: BinaryFingerprint = defaultFingerprint,
  ) {}

  /** The file PATH resolves `binary` to now, or null when nothing on PATH has that name. */
  async locate(binary: string): Promise<string | null> {
    return this.fingerprint(binary);
  }

  /**
   * The first line of `<binary> --version`, read fresh: a wrapper or shim on PATH can stay the
   * same file while the CLI behind it is upgraded. '' when it cannot be read (some CLIs have no
   * --version; a missing one is caught by the help read).
   */
  async version(binary: string): Promise<string> {
    try {
      return (await this.runHelp(binary, ['--version'])).trim().split('\n')[0] ?? '';
    } catch {
      return '';
    }
  }

  /**
   * Help output for the CLI installed now. Only successful reads are cached, keyed by the file
   * PATH resolves to and the version it reports, so an install, an upgrade (also behind a
   * wrapper) or a PATH change is read again at the next start.
   */
  private async help(
    binary: string,
    args: string[],
    fingerprint: string,
    version: string,
  ): Promise<string> {
    const key = `${fingerprint}\0${version}\0${args.join(' ')}`;
    let entry = this.cache.get(key);
    if (!entry) {
      entry = this.runHelp(binary, args);
      this.cache.set(key, entry);
      entry.catch(() => this.cache.delete(key));
    }
    return entry;
  }

  /**
   * Checks one stage. `versions` shares each CLI's `--version` read across the stages of one
   * check, so a start reads it once per CLI, and never across starts.
   */
  async checkStage(
    phase: string,
    stage: PipelineStageConfig,
    versions: Map<string, Promise<string>> = new Map(),
  ): Promise<CompatibilityIssue[]> {
    return this.checkCommand(phase, stage, stageCommand(stage), versions);
  }

  /** Checks the command that continues one of this stage's sessions with a reply. */
  async checkReply(phase: string, stage: PipelineStageConfig): Promise<CompatibilityIssue[]> {
    return this.checkCommand(phase, stage, replyCommand(stage), new Map());
  }

  private async checkCommand(
    phase: string,
    stage: PipelineStageConfig,
    command: StageCommand | null,
    versions: Map<string, Promise<string>>,
  ): Promise<CompatibilityIssue[]> {
    if (!command) {
      return [
        {
          kind: 'no-adapter',
          harness: stage.harness,
          phase,
          message: `${phase}: harness "${stage.harness}" has no adapter`,
        },
      ];
    }
    let help: string;
    let version: string;
    try {
      const fingerprint = await this.fingerprint(command.binary);
      if (fingerprint === null) {
        throw Object.assign(new Error(`${command.binary} not found on PATH`), { code: 'ENOENT' });
      }
      let read = versions.get(command.binary);
      if (!read) {
        read = this.version(command.binary);
        versions.set(command.binary, read);
      }
      version = await read;
      help = await this.help(command.binary, command.helpArgs, fingerprint, version);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        return [
          {
            kind: 'missing-binary',
            harness: stage.harness,
            phase,
            binary: command.binary,
            message: `${phase}: "${command.binary}" is not installed or not on PATH (harness ${stage.harness})`,
          },
        ];
      }
      return [
        {
          kind: 'unreadable-help',
          harness: stage.harness,
          phase,
          binary: command.binary,
          message: `${phase}: could not read "${[command.binary, ...command.helpArgs].join(' ')}": ${err.message} (harness ${stage.harness})`,
        },
      ];
    }
    return command.flags
      .filter((flag) => !listsFlag(help, flag))
      .map((flag) => ({
        kind: 'unsupported-flag' as const,
        harness: stage.harness,
        phase,
        binary: command.binary,
        flag,
        version,
        message: `${phase}: ${command.binary} ${version || '(unknown version)'} does not accept ${flag} (harness ${stage.harness})`,
      }));
  }

  /** Checks every stage of the given pipelines; returns each distinct issue once. */
  async checkPipelines(
    pipelines: Array<Record<'refine' | 'implement' | 'review' | 'rework', PipelineStageConfig>>,
  ): Promise<CompatibilityIssue[]> {
    const issues: CompatibilityIssue[] = [];
    const seen = new Set<string>();
    const versions = new Map<string, Promise<string>>();
    for (const pipeline of pipelines) {
      for (const phase of ['refine', 'implement', 'review', 'rework'] as const) {
        for (const issue of await this.checkStage(phase, pipeline[phase], versions)) {
          if (!seen.has(issue.message)) {
            seen.add(issue.message);
            issues.push(issue);
          }
        }
      }
    }
    return issues;
  }
}
