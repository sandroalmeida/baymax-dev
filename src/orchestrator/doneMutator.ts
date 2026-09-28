import fs from 'node:fs/promises';
import path from 'node:path';
import { findGitRoot } from '../catalog/git.js';
import { mutateCatalogTaskBadgeOnDisk, mutateTaskDocumentBadgeOnDisk } from '../catalog/mutator.js';
import { parseTaskDocument } from '../catalog/parser.js';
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
 * Atomically mutates a PR writeup's status badge to "Shipped".
 */
async function mutateWriteupStatusToShipped(filePath: string): Promise<boolean> {
  try {
    const rawContent = await fs.readFile(filePath, 'utf-8');
    if (!WRITEUP_STATUS_REGEX.test(rawContent)) {
      return false;
    }
    const updatedContent = rawContent.replace(
      WRITEUP_STATUS_REGEX,
      '$1badge badge--good$3Shipped$5',
    );
    if (updatedContent === rawContent) {
      return false;
    }
    const tempFile = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
    );
    await fs.writeFile(tempFile, updatedContent, 'utf-8');
    await fs.rename(tempFile, filePath);
    return true;
  } catch {
    return false;
  }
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

  // 5. Mutate companion writeup badge to Shipped if present
  let resolvedWriteupPath: string | undefined;
  try {
    await fs.access(candidateWriteupPath);
    const writeupChanged = await mutateWriteupStatusToShipped(candidateWriteupPath);
    if (writeupChanged) {
      resolvedWriteupPath = candidateWriteupPath;
      updatedFiles.push(path.relative(repoRoot, candidateWriteupPath));
    }
  } catch {
    // Writeup does not exist; continue
  }

  // 6. Mutate catalog index row if present
  let resolvedCatalogPath: string | undefined;

  if (taskId) {
    try {
      await fs.access(candidateCatalogPath);
      const catalogMutation = await mutateCatalogTaskBadgeOnDisk(
        candidateCatalogPath,
        taskId,
        'Done',
      );
      if (catalogMutation.changed) {
        resolvedCatalogPath = candidateCatalogPath;
        updatedFiles.push(path.relative(repoRoot, candidateCatalogPath));
      }
    } catch {
      // Catalog hub does not exist or task ID not in catalog; continue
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
    message: `Successfully promoted task to Done on disk${commitSha ? ` with doc commit ${shortSha}` : ''}.`,
    taskId,
    taskTitle,
    taskFilePath: options.taskFilePath,
    updatedFiles,
    commitSha,
    shortSha,
    pushedRemote,
    pushedBranch,
    eventEmitted,
    durationMs,
  };
}
