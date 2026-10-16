import fs from 'node:fs/promises';
import path from 'node:path';
import { findGitRoot } from '../catalog/git.js';
import { mutateCatalogTaskBadgeOnDisk, mutateTaskDocumentBadgeOnDisk } from '../catalog/mutator.js';
import { BadgeMutationError } from '../catalog/types.js';
import { parseTaskDocument } from '../catalog/parser.js';
import { findCatalogPages, updateCatalogRowForReport } from '../catalog/catalogRows.js';
import { refreshCatalogTallies } from './catalogTallies.js';
import { executeAtomicCommitAndPush } from './gitCommit.js';
import { resolveCompanionWriteupPath } from './phases/finalize.js';
import { assertRepositoryFileContained, requireRepositoryDirectory } from './repository.js';
import type {
  PostPushDoneOptions,
  PostPushDoneResult,
  TaskCompletedEventPayload,
} from './types.js';

const WRITEUP_STATUS_REGEX =
  /(<b>\s*Status\s*<\/b>\s*(?:[-—–]|&mdash;)?\s*<span\s+(?:[^>]*?\s+)?class=["'])([^"']*)(["'](?:\s+[^>]*?)?>)([^<]*)(<\/span>)/i;

/**
 * Atomically mutates a PR writeup's status badge to "Shipped". Returns false when the writeup has
 * no status badge or already reads Shipped; read and write failures propagate to the caller.
 */
async function mutateWriteupStatusToShipped(filePath: string): Promise<boolean> {
  const rawContent = await fs.readFile(filePath, 'utf-8');
  if (!WRITEUP_STATUS_REGEX.test(rawContent)) {
    return false;
  }
  const updatedContent = rawContent.replace(WRITEUP_STATUS_REGEX, '$1badge badge--good$3Shipped$5');
  if (updatedContent === rawContent) {
    return false;
  }
  const tempFile = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(tempFile, updatedContent, 'utf-8');
    await fs.rename(tempFile, filePath);
  } catch (err) {
    await fs.rm(tempFile, { force: true });
    throw err;
  }
  return true;
}

/** The calendar date where the daemon runs, as the catalog writes it: `YYYY-MM-DD`. */
function localDate(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function isMissingFile(err: unknown): boolean {
  return (
    (err as NodeJS.ErrnoException)?.code === 'ENOENT' ||
    (err instanceof BadgeMutationError && err.code === 'FILE_NOT_FOUND')
  );
}

/**
 * Executes post-push status mutations, promoting the task badge to Done on disk,
 * updating companion writeup to Shipped, updating catalog rows, committing docs,
 * and broadcasting task:completed events.
 */
export async function mutatePostPushDone(
  options: PostPushDoneOptions,
): Promise<PostPushDoneResult> {
  const startTime = Date.now();

  // 1. Locate repository root
  let repoRoot: string;
  try {
    repoRoot = await fs.realpath(
      await findGitRoot(requireRepositoryDirectory(options.workingDirectory ?? options.repoRoot)),
    );
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'ENVIRONMENT_INTEGRITY_COMPROMISED',
      message: `Failed to determine Git repository root: ${err instanceof Error ? err.message : String(err)}`,
      taskFilePath: options.taskFilePath,
      updatedFiles: [],
      eventEmitted: false,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 2. Validate task report presence
  const resolvedTaskPath = path.isAbsolute(options.taskFilePath)
    ? options.taskFilePath
    : path.resolve(repoRoot, options.taskFilePath);

  const rawWriteupPath =
    options.writeupFilePath ?? resolveCompanionWriteupPath(options.taskFilePath, repoRoot);
  const candidateWriteupPath = path.isAbsolute(rawWriteupPath)
    ? rawWriteupPath
    : path.resolve(repoRoot, rawWriteupPath);
  const candidateCatalogPath = options.catalogPath
    ? path.isAbsolute(options.catalogPath)
      ? options.catalogPath
      : path.resolve(repoRoot, options.catalogPath)
    : path.resolve(repoRoot, 'docs/tasks/index.html');

  // Every document read and rewritten below must be a regular file inside the repository,
  // so the Done commit never publishes content reached through a symlink.
  try {
    for (const file of [resolvedTaskPath, candidateWriteupPath, candidateCatalogPath]) {
      await assertRepositoryFileContained(repoRoot, file);
    }
  } catch (err) {
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'ENVIRONMENT_INTEGRITY_COMPROMISED',
      message: `Done document containment failed: ${err instanceof Error ? err.message : String(err)}`,
      taskFilePath: options.taskFilePath,
      updatedFiles: [],
      eventEmitted: false,
      durationMs: Date.now() - startTime,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let taskContent: string;
  try {
    taskContent = await fs.readFile(resolvedTaskPath, 'utf-8');
  } catch {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'MISSING_TASK_FILE',
      message: `Target task document not found at: ${resolvedTaskPath}`,
      taskFilePath: options.taskFilePath,
      updatedFiles: [],
      eventEmitted: false,
      durationMs,
    };
  }

  // 3. Extract metadata if needed
  let taskId = options.taskId;
  let taskTitle = options.taskTitle;

  try {
    const docMeta = parseTaskDocument(taskContent, resolvedTaskPath);
    if (docMeta) {
      if (!taskId && docMeta.id) taskId = docMeta.id;
      if (!taskTitle && docMeta.title) taskTitle = docMeta.title;
    }
  } catch {
    // Ignore extraction errors
  }

  const updatedFiles: string[] = [];

  // 4. Mutate task document badge to Done
  try {
    const taskMutation = await mutateTaskDocumentBadgeOnDisk(resolvedTaskPath, 'Done');
    if (taskMutation.changed) {
      updatedFiles.push(path.relative(repoRoot, resolvedTaskPath));
    }
  } catch (err) {
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'UNEXPECTED_STATUS',
      message: `Failed to mutate task document badge to Done: ${err instanceof Error ? err.message : String(err)}`,
      taskFilePath: options.taskFilePath,
      taskId,
      taskTitle,
      updatedFiles,
      eventEmitted: false,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 5. Mutate companion writeup badge to Shipped if present. A missing writeup is only a warning;
  // any other failure halts, so a Done commit never ships with a stale writeup badge.
  const warnings: string[] = [];
  const documentFailure = (label: string, err: unknown): PostPushDoneResult => {
    const error = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      shouldHalt: true,
      haltReason: 'UNEXPECTED_STATUS',
      message: `Failed to mutate ${label} badge: ${error}`,
      taskFilePath: options.taskFilePath,
      taskId,
      taskTitle,
      updatedFiles,
      warnings,
      eventEmitted: false,
      durationMs: Date.now() - startTime,
      error,
    };
  };
  let resolvedWriteupPath: string | undefined;
  try {
    const writeupChanged = await mutateWriteupStatusToShipped(candidateWriteupPath);
    if (writeupChanged) {
      resolvedWriteupPath = candidateWriteupPath;
      updatedFiles.push(path.relative(repoRoot, candidateWriteupPath));
    }
  } catch (err) {
    if (!isMissingFile(err)) return documentFailure('companion writeup', err);
    warnings.push(`No companion writeup at ${path.relative(repoRoot, candidateWriteupPath)}`);
  }

  // 6. Mirror Done on the catalog, as commit-push-task does: the `<a class="task">` row that links
  // this report, on the hub or on the per-milestone page that lists it, then the tallies and the
  // Last updated dates. A missing catalog or row is only a warning; a catalog page that exists but
  // cannot be read or rewritten halts.
  let resolvedCatalogPath: string | undefined;
  const catalogPages: string[] = [];
  let rowFound = false;
  try {
    const pages = options.catalogPath ? [candidateCatalogPath] : await findCatalogPages(repoRoot);
    const reportReal = await fs.realpath(resolvedTaskPath);
    for (const page of pages) {
      await assertRepositoryFileContained(repoRoot, page);
      const content = await fs.readFile(page, 'utf8');
      const row = updateCatalogRowForReport(content, path.dirname(page), reportReal, 'Done');
      if (!row.found) continue;
      rowFound = true;
      catalogPages.push(page);
      if (!row.changed) continue;
      await fs.writeFile(page, row.content, 'utf8');
      resolvedCatalogPath ??= page;
      updatedFiles.push(path.relative(repoRoot, page));
    }
  } catch (err) {
    if (!isMissingFile(err)) return documentFailure('catalog', err);
  }
  // A catalog that names its rows by task ID only, as the hub's rows once did.
  if (!rowFound && taskId) {
    try {
      const catalogMutation = await mutateCatalogTaskBadgeOnDisk(
        candidateCatalogPath,
        taskId,
        'Done',
      );
      rowFound = true;
      catalogPages.push(candidateCatalogPath);
      if (catalogMutation.changed) {
        resolvedCatalogPath = candidateCatalogPath;
        updatedFiles.push(path.relative(repoRoot, candidateCatalogPath));
      }
    } catch (err) {
      const catalogRelative = path.relative(repoRoot, candidateCatalogPath);
      if (err instanceof BadgeMutationError && err.code === 'TASK_NOT_FOUND') {
        warnings.push(`Task ${taskId} has no row in ${catalogRelative}`);
      } else if (isMissingFile(err)) {
        warnings.push(`No catalog at ${catalogRelative}`);
      } else {
        return documentFailure('catalog', err);
      }
    }
  } else if (!rowFound) {
    warnings.push(`No catalog row links ${path.relative(repoRoot, resolvedTaskPath)}`);
  }
  if (resolvedCatalogPath) {
    try {
      const tallies = await refreshCatalogTallies(
        repoRoot,
        catalogPages,
        localDate(options.now ?? new Date()),
      );
      warnings.push(...tallies.warnings);
      for (const file of tallies.changed) {
        if (!updatedFiles.includes(file)) updatedFiles.push(file);
      }
    } catch (err) {
      warnings.push(
        `The catalog tallies were not refreshed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 7. Commit and push doc changes directly to main if requested
  let commitSha: string | undefined;
  let shortSha: string | undefined;
  let pushedRemote: string | undefined;
  let pushedBranch: string | undefined;

  if (!options.skipCommit && updatedFiles.length > 0) {
    const commitMsg =
      options.commitMessage ?? `docs(tasks): mark ${taskTitle ?? taskId ?? 'task'} as done`;

    const commitResult = await executeAtomicCommitAndPush({
      files: updatedFiles,
      commitMessage: commitMsg,
      repoRoot,
      workingDirectory: repoRoot,
      skipPush: options.skipPush,
      pushRetries: options.pushRetries,
      pushRetryDelayMs: options.pushRetryDelayMs,
      commitTimeoutMs: options.commitTimeoutMs,
      pushTimeoutMs: options.pushTimeoutMs,
    });

    if (!commitResult.success) {
      const durationMs = Date.now() - startTime;
      return {
        success: false,
        shouldHalt: commitResult.shouldHalt,
        haltReason: commitResult.haltReason,
        message: `Failed to commit post-push documentation updates: ${commitResult.message}`,
        taskId,
        taskTitle,
        taskFilePath: options.taskFilePath,
        updatedFiles,
        warnings,
        commitSha: commitResult.commitSha,
        shortSha: commitResult.shortSha,
        eventEmitted: false,
        durationMs,
        error: commitResult.error,
      };
    }

    commitSha = commitResult.commitSha;
    shortSha = commitResult.shortSha;
    pushedRemote = commitResult.pushedRemote;
    pushedBranch = commitResult.pushedBranch;
  }

  // 8. Emit task:completed event
  let eventEmitted = false;
  const eventPayload: TaskCompletedEventPayload = {
    taskId,
    taskTitle,
    taskFilePath: path.relative(repoRoot, resolvedTaskPath),
    writeupFilePath: resolvedWriteupPath ? path.relative(repoRoot, resolvedWriteupPath) : undefined,
    catalogPath: resolvedCatalogPath ? path.relative(repoRoot, resolvedCatalogPath) : undefined,
    commitSha,
    timestamp: new Date().toISOString(),
  };

  if (options.onTaskCompleted) {
    try {
      options.onTaskCompleted(eventPayload);
      eventEmitted = true;
    } catch {
      // Non-blocking listener error
    }
  }

  if (options.multiplexer) {
    try {
      options.multiplexer.broadcast({
        type: 'task:completed',
        timestamp: new Date().toISOString(),
        taskId,
        data: eventPayload,
      });
      eventEmitted = true;
    } catch {
      // Non-blocking broadcast error
    }
  }

  const durationMs = Date.now() - startTime;
  return {
    success: true,
    shouldHalt: false,
    message: `Successfully promoted task to Done on disk${commitSha ? ` with doc commit ${shortSha}` : ''}.${warnings.length ? ` Warnings: ${warnings.join('; ')}.` : ''}`,
    taskId,
    taskTitle,
    taskFilePath: options.taskFilePath,
    updatedFiles,
    warnings,
    commitSha,
    shortSha,
    pushedRemote,
    pushedBranch,
    eventEmitted,
    durationMs,
  };
}
