import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { type GitRepoInfo, GitNotRepositoryError, GitSafetyError } from './types.js';

const execFileAsync = promisify(execFile);

export interface ExecGitOptions {
  cwd: string;
  timeoutMs?: number;
  /** Aborting kills the Git child, so a stop is not held up by a slow network call. */
  signal?: AbortSignal;
}

/** Read-only inspection calls (status, rev-parse, diff) stay short. */
export const DEFAULT_GIT_TIMEOUT_MS = 5_000;
/** Commits run hooks (lint, format, tests) and pushes cross the network; both get minutes. */
export const DEFAULT_GIT_COMMIT_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_GIT_PUSH_TIMEOUT_MS = 5 * 60_000;

/**
 * Execute a git command via child_process.execFile with consistent environment settings.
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
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      signal: options.signal,
      env: {
        ...process.env,
        LANG: 'C',
        LC_ALL: 'C',
      },
    });

    return {
      stdout: stdout.toString(),
      stderr: stderr.toString(),
    };
  } catch (err: unknown) {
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
