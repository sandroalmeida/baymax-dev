import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { type GitRepoInfo, GitNotRepositoryError, GitSafetyError } from './types.js';

const execFileAsync = promisify(execFile);

export interface ExecGitOptions {
  cwd?: string;
  timeoutMs?: number;
}

/**
 * Execute a git command via child_process.execFile with consistent environment settings.
 */
export async function execGit(
  args: string[],
  options?: ExecGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  const cwd = options?.cwd ? path.resolve(options.cwd) : process.cwd();
  const timeoutMs = options?.timeoutMs ?? 5000;

  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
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
export async function findGitRoot(cwd?: string): Promise<string> {
  const targetDir = cwd ? path.resolve(cwd) : process.cwd();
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
export async function getGitBranch(cwd?: string): Promise<string> {
  const root = await findGitRoot(cwd);
  const { stdout } = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
  return stdout.trim();
}

/**
 * Inspect the git environment, extracting root, branch, tracking remote, and ahead/behind counts.
 */
export async function inspectGitEnvironment(cwd?: string): Promise<GitRepoInfo> {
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
export async function assertMainBranch(cwd?: string): Promise<GitRepoInfo> {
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
