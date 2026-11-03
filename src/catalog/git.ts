import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type GitRepoInfo,
  GitNotRepositoryError,
  GitSafetyError,
  GitTimeoutError,
} from './types.js';

const execFileAsync = promisify(execFile);

export interface ExecGitOptions {
  cwd: string;
  timeoutMs?: number;
  /** Aborting kills the Git child, so a stop is not held up by a slow network call. */
  signal?: AbortSignal;
  /**
   * For commands that run hooks: Git gets its own process group, so stopping it also stops what
   * its hooks started. Git then has no controlling terminal, so it cannot prompt on one.
   */
  ownProcessGroup?: boolean;
}

/** Read-only inspection calls (status, rev-parse, diff) stay short. */
export const DEFAULT_GIT_TIMEOUT_MS = 5_000;
/** Commits run hooks (lint, format, tests) and pushes cross the network; both get minutes. */
export const DEFAULT_GIT_COMMIT_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_GIT_PUSH_TIMEOUT_MS = 5 * 60_000;
/** Hooks print to Git's stderr, and a long one prints a lot; only the end of it is kept. */
const GIT_KEPT_OUTPUT_CHARS = 1024 * 1024;
/** How long a stopped Git and what its hooks started get to end on SIGTERM before SIGKILL. */
const GIT_GROUP_STOP_GRACE_MS = 1_000;

/** Process groups of Git commands under way; outside the daemon's group, nothing else ends them. */
const gitGroups = new Set<number>();
let gitGroupExitHandlerInstalled = false;

function signalGitGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal);
  } catch {
    // The group is already gone.
  }
}

function trackGitGroup(group: number): void {
  if (!gitGroupExitHandlerInstalled) {
    gitGroupExitHandlerInstalled = true;
    // SIGTERM, not SIGKILL: Git removes its lock files on SIGTERM, and a stale index.lock would
    // stop the next run.
    process.once('exit', () => {
      for (const running of gitGroups) signalGitGroup(running, 'SIGTERM');
    });
  }
  gitGroups.add(group);
}

function gitEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, LANG: 'C', LC_ALL: 'C' };
}

/** `execFile` cannot start a process group, so commands that run hooks are spawned directly. */
function execGitInOwnGroup(
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnvironment(),
    });
    const group = child.pid;
    if (group !== undefined) trackGitGroup(group);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout = (stdout + chunk.toString()).slice(-GIT_KEPT_OUTPUT_CHARS);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-GIT_KEPT_OUTPUT_CHARS);
    });

    let stopped: Error | undefined;
    const stop = (reason: Error) => {
      if (stopped) return;
      stopped = reason;
      if (group !== undefined) signalGitGroup(group, 'SIGTERM');
      // Not cleared on `close`: a process with its output redirected can outlive the pipes.
      setTimeout(() => {
        if (group !== undefined) {
          signalGitGroup(group, 'SIGKILL');
          gitGroups.delete(group);
        }
        // A process that left the group may still hold the pipes open; `close` must not wait.
        child.stdout.destroy();
        child.stderr.destroy();
      }, GIT_GROUP_STOP_GRACE_MS).unref();
    };
    const timer = setTimeout(() => stop(new GitTimeoutError(args[0], timeoutMs)), timeoutMs);
    const onAbort = () => stop(new Error(`git ${args[0]} was stopped`));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // A Git that ended by itself keeps what its hooks left: only a stopped call cleans up.
      if (group !== undefined && !stopped) gitGroups.delete(group);
    };
    child.once('error', (error) => {
      finish();
      reject(error);
    });
    child.once('close', (code) => {
      finish();
      if (stopped) reject(stopped);
      else if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Command failed: git ${args.join(' ')}\n${stderr}`));
    });
  });
}

/**
 * Execute a git command with consistent environment settings.
 * The working directory is always explicit: Git never runs against the daemon's own directory.
 */
export async function execGit(
  args: string[],
  options: ExecGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  if (typeof options?.cwd !== 'string' || options.cwd.trim() === '') {
    throw new Error('execGit requires an explicit cwd');
  }
  const cwd = path.resolve(options.cwd);
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  try {
    if (options.ownProcessGroup) {
      return await execGitInOwnGroup(args, cwd, timeoutMs, options.signal);
    }
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      signal: options.signal,
      env: gitEnvironment(),
    });

    return {
      stdout: stdout.toString(),
      stderr: stderr.toString(),
    };
  } catch (err: unknown) {
    // execFile sets `killed` only when it stopped Git itself; here that is always the time limit.
    if ((err as { killed?: boolean }).killed) throw new GitTimeoutError(args[0], timeoutMs);
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (errorMsg.includes('not a git repository') || errorMsg.includes('Not a git repository')) {
      throw new GitNotRepositoryError(cwd, errorMsg);
    }
    throw err;
  }
}

/**
 * Locate the root directory of the Git working tree.
 */
export async function findGitRoot(cwd: string): Promise<string> {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new Error('findGitRoot requires an explicit cwd');
  }
  const targetDir = path.resolve(cwd);
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], { cwd: targetDir });
    return stdout.trim();
  } catch (err) {
    if (err instanceof GitNotRepositoryError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new GitNotRepositoryError(targetDir, msg);
  }
}

/**
 * Retrieve the active branch name or 'HEAD' if in detached state.
 */
export async function getGitBranch(cwd: string): Promise<string> {
  const root = await findGitRoot(cwd);
  const { stdout } = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
  return stdout.trim();
}

/**
 * Inspect the git environment, extracting root, branch, tracking remote, and ahead/behind counts.
 */
export async function inspectGitEnvironment(cwd: string): Promise<GitRepoInfo> {
  const root = await findGitRoot(cwd);
  const currentBranch = await getGitBranch(root);
  const isDetached = currentBranch === 'HEAD';
  const isMain = currentBranch === 'main';

  let trackingBranch: string | null = null;
  let aheadCount = 0;
  let behindCount = 0;

  if (!isDetached) {
    try {
      const { stdout: upstreamOut } = await execGit(['rev-parse', '--abbrev-ref', '@{u}'], {
        cwd: root,
      });
      const upstream = upstreamOut.trim();
      if (upstream && !upstream.includes('@{u}')) {
        trackingBranch = upstream;

        const { stdout: countsOut } = await execGit(
          ['rev-list', '--left-right', '--count', 'HEAD...@{u}'],
          { cwd: root },
        );
        const parts = countsOut.trim().split(/\s+/);
        if (parts.length >= 2) {
          aheadCount = parseInt(parts[0], 10) || 0;
          behindCount = parseInt(parts[1], 10) || 0;
        }
      }
    } catch {
      // No upstream tracking branch configured or no commits yet; defaults to null/0/0
      trackingBranch = null;
      aheadCount = 0;
      behindCount = 0;
    }
  }

  return {
    root,
    currentBranch,
    isMain,
    isDetached,
    trackingBranch,
    aheadCount,
    behindCount,
  };
}

/**
 * Asserts that the working directory is in a Git repository and on the 'main' branch.
 * Throws GitSafetyError if on a feature branch or detached HEAD.
 */
export async function assertMainBranch(cwd: string): Promise<GitRepoInfo> {
  const info = await inspectGitEnvironment(cwd);

  if (info.isDetached) {
    throw new GitSafetyError(
      'Repository is in a detached HEAD state; Baymax execution is strictly restricted to the "main" branch.',
    );
  }

  if (!info.isMain) {
    throw new GitSafetyError(
      `Active branch is "${info.currentBranch}"; Baymax execution is strictly restricted to the "main" branch.`,
    );
  }

  return info;
}

export interface RemoteDivergence {
  /** False when the remote is not configured; there is then nothing to compare against. */
  hasRemote: boolean;
  /** Local commits missing from the remote branch, oldest first. */
  ahead: string[];
  /** Number of remote commits missing locally. */
  behind: number;
}

/**
 * Compare local `branch` with `remote/branch`. With `fetch`, the remote's branches are fetched
 * (pruning deleted ones) first. When the remote has no such branch, for example an empty remote,
 * every local commit counts as ahead.
 */
export async function getRemoteDivergence(
  cwd: string,
  options: {
    remote?: string;
    branch?: string;
    fetch?: boolean;
    fetchTimeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<RemoteDivergence> {
  const remote = options.remote ?? 'origin';
  const branch = options.branch ?? 'main';
  const { stdout: remotes } = await execGit(['remote'], { cwd });
  if (!remotes.split('\n').some((name) => name.trim() === remote)) {
    return { hasRemote: false, ahead: [], behind: 0 };
  }
  if (options.fetch) {
    await execGit(['fetch', '--quiet', '--prune', remote], {
      cwd,
      timeoutMs: options.fetchTimeoutMs ?? DEFAULT_GIT_PUSH_TIMEOUT_MS,
      signal: options.signal,
    });
  }
  const tracking = `refs/remotes/${remote}/${branch}`;
  let hasTracking = true;
  try {
    await execGit(['rev-parse', '--verify', '--quiet', tracking], { cwd });
  } catch {
    hasTracking = false;
  }
  const range = hasTracking ? [`${tracking}..refs/heads/${branch}`] : [`refs/heads/${branch}`];
  const { stdout: aheadOut } = await execGit(['rev-list', '--reverse', ...range], { cwd });
  let behind = 0;
  if (hasTracking) {
    const { stdout: behindOut } = await execGit(
      ['rev-list', '--count', `refs/heads/${branch}..${tracking}`],
      { cwd },
    );
    behind = parseInt(behindOut.trim(), 10) || 0;
  }
  return {
    hasRemote: true,
    ahead: aheadOut.split('\n').filter((sha) => sha.trim().length > 0),
    behind,
  };
}
