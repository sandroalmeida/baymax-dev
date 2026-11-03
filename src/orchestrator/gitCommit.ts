import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_GIT_COMMIT_TIMEOUT_MS,
  DEFAULT_GIT_PUSH_TIMEOUT_MS,
  execGit,
  findGitRoot,
  inspectGitEnvironment,
} from '../catalog/git.js';
import { parseTaskDocument } from '../catalog/parser.js';
import { GitTimeoutError } from '../catalog/types.js';
import { requireRepositoryDirectory } from './repository.js';
import type { AtomicCommitAndPushOptions, AtomicCommitAndPushResult } from './types.js';

export interface FormatCommitMessageOptions {
  taskTitle?: string;
  taskType?: string;
  taskId?: string;
  commitMessage?: string;
  commitBody?: string;
  trailers?: Record<string, string>;
  convention?: 'window-tide' | 'conventional';
}

/**
 * Formats a commit message adhering to Window Tide or Conventional Commit rules.
 */
export function formatTaskCommitMessage(options: FormatCommitMessageOptions): string {
  if (options.commitMessage && options.commitMessage.trim().length > 0) {
    let msg = options.commitMessage.trim();
    if (options.commitBody && options.commitBody.trim().length > 0) {
      msg += `\n\n${options.commitBody.trim()}`;
    }
    if (options.trailers && Object.keys(options.trailers).length > 0) {
      const trailerLines = Object.entries(options.trailers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n');
      msg += `\n\n${trailerLines}`;
    }
    return msg;
  }

  const rawTitle = (options.taskTitle ?? 'atomic commit').trim();
  let subject: string;

  if (options.convention === 'conventional') {
    const rawType = (options.taskType ?? 'chore').toLowerCase().trim();
    const prefix =
      rawType === 'feature'
        ? 'feat'
        : rawType === 'bug'
          ? 'fix'
          : rawType === 'refactor'
            ? 'refactor'
            : rawType === 'test'
              ? 'test'
              : rawType === 'docs'
                ? 'docs'
                : 'chore';
    subject = `${prefix}: ${rawTitle}`;
  } else {
    // Window Tide standard: task: <title>
    subject = `task: ${rawTitle}`;
  }

  let fullMessage = subject;

  if (options.commitBody && options.commitBody.trim().length > 0) {
    fullMessage += `\n\n${options.commitBody.trim()}`;
  }

  const trailers: Record<string, string> = { ...(options.trailers ?? {}) };
  if (options.taskId && !trailers['Task-ID'] && !trailers['Issue-ID']) {
    trailers['Task-ID'] = options.taskId;
  }

  if (Object.keys(trailers).length > 0) {
    const trailerLines = Object.entries(trailers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n');
    fullMessage += `\n\n${trailerLines}`;
  }

  return fullMessage;
}

export interface PushBranchOptions {
  remote?: string;
  branch?: string;
  /** Commit to publish as the branch tip; defaults to the local branch itself. */
  source?: string;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  /** Aborting kills an in-flight push and stops further attempts. */
  signal?: AbortSignal;
}

/** What the operator can do about a timed-out push, for the halt message. */
export const PUSH_TIMEOUT_ADVICE =
  "It was not retried. If a pre-push hook needs longer, raise the project's push timeout" +
  ' (Settings, Managed repositories).';

/**
 * Pushes `branch` to `remote` with bounded retries. Never forces: a rejected push stays rejected.
 * A timeout ends the loop: another attempt would run the same hooks and time out the same way.
 */
export async function pushBranch(
  repoRoot: string,
  options: PushBranchOptions = {},
): Promise<{ success: boolean; attempts: number; error?: string; timedOut?: boolean }> {
  const remote = options.remote ?? 'origin';
  const branch = options.branch ?? 'main';
  const maxRetries = Math.max(1, options.retries ?? 3);
  const retryDelayMs = options.retryDelayMs ?? 500;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_PUSH_TIMEOUT_MS;
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) return { success: false, attempts: attempt - 1, error: 'aborted' };
    try {
      const refspec = options.source ? `${options.source}:refs/heads/${branch}` : branch;
      await execGit(['push', remote, refspec], {
        cwd: repoRoot,
        timeoutMs,
        signal: options.signal,
        ownProcessGroup: true,
      });
      return { success: true, attempts: attempt };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (err instanceof GitTimeoutError) {
        return { success: false, attempts: attempt, error: lastError, timedOut: true };
      }
      if (attempt < maxRetries) {
        const delay = retryDelayMs * Math.pow(2, attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  return { success: false, attempts: maxRetries, error: lastError };
}

/**
 * Executes atomic git staging, commit creation directly on main, and push to remote.
 */
export async function executeAtomicCommitAndPush(
  options: AtomicCommitAndPushOptions = {},
): Promise<AtomicCommitAndPushResult> {
  const startTime = Date.now();

  // 1. Locate repository root
  let repoRoot: string;
  try {
    repoRoot = await findGitRoot(
      requireRepositoryDirectory(options.workingDirectory ?? options.repoRoot),
    );
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'ENVIRONMENT_INTEGRITY_COMPROMISED',
      message: `Failed to determine Git repository root: ${err instanceof Error ? err.message : String(err)}`,
      stagedFiles: [],
      retriesAttempted: 0,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 2. Validate branch safety: must be on designated branch (default: main) and not detached
  const expectedBranch = options.branch ?? 'main';
  try {
    const gitInfo = await inspectGitEnvironment(repoRoot);

    if (gitInfo.isDetached) {
      const durationMs = Date.now() - startTime;
      return {
        success: false,
        shouldHalt: true,
        haltReason: 'BRANCH_MISMATCH',
        message:
          'Repository is in a detached HEAD state; atomic commits are strictly restricted to the main branch.',
        stagedFiles: [],
        retriesAttempted: 0,
        durationMs,
      };
    }

    if (gitInfo.currentBranch !== expectedBranch) {
      const durationMs = Date.now() - startTime;
      return {
        success: false,
        shouldHalt: true,
        haltReason: 'BRANCH_MISMATCH',
        message: `Active branch is "${gitInfo.currentBranch}"; atomic commits are restricted to "${expectedBranch}".`,
        stagedFiles: [],
        retriesAttempted: 0,
        durationMs,
      };
    }
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'BRANCH_MISMATCH',
      message: `Failed to inspect git branch status: ${err instanceof Error ? err.message : String(err)}`,
      stagedFiles: [],
      retriesAttempted: 0,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 3. Resolve task metadata if taskFilePath is given and metadata fields are missing
  let resolvedTitle = options.taskTitle;
  let resolvedId = options.taskId;
  let resolvedType = options.taskType;

  if (options.taskFilePath && (!resolvedTitle || !resolvedId || !resolvedType)) {
    try {
      const resolvedTaskPath = path.isAbsolute(options.taskFilePath)
        ? options.taskFilePath
        : path.resolve(repoRoot, options.taskFilePath);
      const content = await fs.readFile(resolvedTaskPath, 'utf-8');
      const docMeta = parseTaskDocument(content, resolvedTaskPath);
      if (docMeta) {
        if (!resolvedTitle && docMeta.title) resolvedTitle = docMeta.title;
        if (!resolvedId && docMeta.id) resolvedId = docMeta.id;
        if (!resolvedType && docMeta.type) resolvedType = docMeta.type;
      }
    } catch {
      // Gracefully fall back to existing resolved variables
    }
  }

  // 4. Stage target files or whole tree; an explicit empty list never widens to the whole tree
  if (options.files && options.files.length === 0) {
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'NOTHING_TO_COMMIT',
      message: 'Explicit file list is empty; refusing to stage the whole working tree.',
      stagedFiles: [],
      retriesAttempted: 0,
      durationMs: Date.now() - startTime,
    };
  }
  try {
    if (options.files && options.files.length > 0) {
      // Removed paths (rm, git rm, git mv sources) cannot be added; stage them as removals.
      const present: string[] = [];
      const removed: string[] = [];
      for (const file of options.files) {
        try {
          await fs.lstat(path.resolve(repoRoot, file));
          present.push(file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          removed.push(file);
        }
      }
      if (present.length > 0) await execGit(['add', '--', ...present], { cwd: repoRoot });
      if (removed.length > 0) {
        await execGit(['rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...removed], {
          cwd: repoRoot,
        });
      }
    } else {
      await execGit(['add', '-A'], { cwd: repoRoot });
    }
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'GIT_COMMIT_FAILED',
      message: `Git add failed: ${err instanceof Error ? err.message : String(err)}`,
      stagedFiles: [],
      retriesAttempted: 0,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 5. Verify staged changes exist
  let stagedFiles: string[];
  try {
    const stagedArgs = ['diff', '--staged', '--name-only', '--no-renames', '-z'];
    if (options.files?.length) stagedArgs.push('--', ...options.files);
    const { stdout: stagedDiff } = await execGit(stagedArgs, {
      cwd: repoRoot,
    });
    stagedFiles = stagedDiff.split('\0').filter((line) => line.length > 0);
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'GIT_COMMIT_FAILED',
      message: `Failed to inspect staged files: ${err instanceof Error ? err.message : String(err)}`,
      stagedFiles: [],
      retriesAttempted: 0,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (stagedFiles.length === 0) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'NOTHING_TO_COMMIT',
      message: 'No staged changes detected to commit.',
      stagedFiles: [],
      retriesAttempted: 0,
      durationMs,
    };
  }

  // 6. Format commit message
  const commitMessage = formatTaskCommitMessage({
    taskTitle: resolvedTitle,
    taskId: resolvedId,
    taskType: resolvedType,
    commitMessage: options.commitMessage,
    commitBody: options.commitBody,
    trailers: options.trailers,
  });

  const targetRemote = options.remote ?? 'origin';
  const targetBranch = expectedBranch;

  // 7. Handle Dry Run mode
  if (options.dryRun) {
    const durationMs = Date.now() - startTime;
    return {
      success: true,
      shouldHalt: false,
      message: 'Dry run: commit and push simulated successfully.',
      stagedFiles,
      commitSha: '0000000000000000000000000000000000000000',
      shortSha: '0000000',
      commitMessage,
      pushedRemote: targetRemote,
      pushedBranch: targetBranch,
      retriesAttempted: 0,
      durationMs,
    };
  }

  // 8. Execute git commit
  const commitArgs = ['commit', '-m', commitMessage];
  if (options.author?.name && options.author?.email) {
    commitArgs.push(`--author=${options.author.name} <${options.author.email}>`);
  }
  if (options.files?.length) commitArgs.push('--only', '--', ...options.files);

  try {
    await execGit(commitArgs, {
      cwd: repoRoot,
      timeoutMs: options.commitTimeoutMs ?? DEFAULT_GIT_COMMIT_TIMEOUT_MS,
      ownProcessGroup: true,
    });
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'GIT_COMMIT_FAILED',
      message:
        err instanceof GitTimeoutError
          ? `${err.message}. If a commit hook needs longer, raise the project's commit timeout` +
            ' (Settings, Managed repositories).'
          : `Git commit failed: ${err instanceof Error ? err.message : String(err)}`,
      stagedFiles,
      retriesAttempted: 0,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 9. Capture commit SHA
  let commitSha: string;
  let shortSha: string;
  try {
    const { stdout: headSha } = await execGit(['rev-parse', 'HEAD'], { cwd: repoRoot });
    commitSha = headSha.trim();
    shortSha = commitSha.slice(0, 7);
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'GIT_COMMIT_FAILED',
      message: `Failed to retrieve commit SHA: ${err instanceof Error ? err.message : String(err)}`,
      stagedFiles,
      retriesAttempted: 0,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 10. Execute git push (unless skipPush is true)
  if (options.skipPush) {
    const durationMs = Date.now() - startTime;
    return {
      success: true,
      shouldHalt: false,
      message: `Created commit ${shortSha} on ${targetBranch}; push skipped as requested.`,
      stagedFiles,
      commitSha,
      shortSha,
      commitMessage,
      pushedRemote: targetRemote,
      pushedBranch: targetBranch,
      retriesAttempted: 0,
      durationMs,
    };
  }

  const pushed = await pushBranch(repoRoot, {
    remote: targetRemote,
    branch: targetBranch,
    retries: options.pushRetries,
    retryDelayMs: options.pushRetryDelayMs,
    timeoutMs: options.pushTimeoutMs,
  });
  const retriesAttempted = pushed.attempts;
  const pushSuccess = pushed.success;
  const lastPushError = pushed.error;

  if (!pushSuccess) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'GIT_PUSH_FAILED',
      message: pushed.timedOut
        ? `${lastPushError} pushing to ${targetRemote}/${targetBranch}. ${PUSH_TIMEOUT_ADVICE}`
        : `Git push failed to ${targetRemote}/${targetBranch} after ${retriesAttempted} attempts: ${lastPushError}`,
      stagedFiles,
      commitSha,
      shortSha,
      commitMessage,
      pushedRemote: targetRemote,
      pushedBranch: targetBranch,
      retriesAttempted,
      durationMs,
      error: lastPushError,
    };
  }

  const durationMs = Date.now() - startTime;
  return {
    success: true,
    shouldHalt: false,
    message: `Successfully created commit ${shortSha} and pushed to ${targetRemote}/${targetBranch}.`,
    stagedFiles,
    commitSha,
    shortSha,
    commitMessage,
    pushedRemote: targetRemote,
    pushedBranch: targetBranch,
    retriesAttempted,
    durationMs,
  };
}
