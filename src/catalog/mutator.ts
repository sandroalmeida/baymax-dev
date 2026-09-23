import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BadgeMutationOptions,
  BadgeMutationResult,
  BadgeMutator,
  TaskStatus,
} from './types.js';
import { BadgeMutationError } from './types.js';

/**
 * Regex to locate the status badge inside a Window Tide task/feature document.
 * Constrained strictly to the <b>Status</b> header element to avoid mutating
 * adjacent metadata badges (Type, Effort, Priority, Severity, Labels).
 */
const TASK_STATUS_REGEX =
  /(<b>\s*Status\s*<\/b>\s*(?:[-—–]|&mdash;)?\s*<span\s+(?:[^>]*?\s+)?class=["'])([^"']*)(["'](?:\s+[^>]*?)?>)([^<]*)(<\/span>)/i;

/**
 * Returns the canonical Window Tide CSS class for a given task status.
 *
 * @param status - The target task status
 * @param isCatalogTask - Whether this badge is within a catalog hub task row (appends `tstatus`)
 */
export function getBadgeClassForStatus(status: TaskStatus, isCatalogTask = false): string {
  let modifier: string;

  switch (status) {
    case 'Done':
    case 'Ready':
      modifier = 'badge--good';
      break;
    case 'In progress':
    case 'Needs clarification':
      modifier = 'badge--warn';
      break;
    case 'In Review':
    case 'QA':
    case 'Open':
    case 'Proposed':
    default:
      modifier = 'badge--slate';
      break;
  }

  if (isCatalogTask) {
    return modifier ? `badge ${modifier} tstatus` : 'badge tstatus';
  }

  return modifier ? `badge ${modifier}` : 'badge';
}

/**
 * Extracts the current status string from a task document HTML string.
 */
export function extractStatusFromDocument(content: string): TaskStatus | string | undefined {
  const match = content.match(TASK_STATUS_REGEX);
  if (!match) return undefined;
  return match[4].trim();
}

/**
 * Escapes special regex characters in a string.
 */
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a regex to match a specific task item's status badge in a catalog hub document.
 */
function buildCatalogTaskStatusRegex(taskId: string): RegExp {
  const normalizedId = taskId.replace(/^#/, '').trim();
  if (!normalizedId) {
    throw new BadgeMutationError('Invalid task ID', 'INVALID_TASK_ID');
  }

  const escapedId = escapeRegExp(normalizedId);

  // Matches from the specific <span class="tid">#?ID</span> up to its status badge span
  return new RegExp(
    `(<span\\s+class=["']tid["']>#?${escapedId}<\\/span>[\\s\\S]*?<span\\s+(?:[^>]*?\\s+)?class=["'])([^"']*(?:\\btstatus\\b|\\bbadge\\b)[^"']*)(["'](?:\\s+[^>]*?)?>)([^<]*)(<\\/span>)`,
    'i',
  );
}

/**
 * Extracts the current status string for a task from a catalog hub document HTML string.
 */
export function extractTaskStatusFromCatalog(
  content: string,
  taskId: string,
): TaskStatus | string | undefined {
  const regex = buildCatalogTaskStatusRegex(taskId);
  const match = content.match(regex);
  if (!match) return undefined;
  return match[4].trim();
}

/**
 * Safely updates the status badge inside a task or feature document HTML string.
 * Strictly preserves surrounding markup, whitespace, indentation, and adjacent metadata.
 *
 * @param content - Document HTML content
 * @param nextStatus - Target task status
 * @returns Updated HTML content
 */
export function updateStatusBadge(content: string, nextStatus: TaskStatus): string {
  if (typeof content !== 'string') {
    throw new BadgeMutationError('Document content must be a string', 'INVALID_ARGUMENT');
  }

  const match = content.match(TASK_STATUS_REGEX);
  if (!match) {
    throw new BadgeMutationError(
      'Could not find Status badge in document content',
      'STATUS_BADGE_NOT_FOUND',
    );
  }

  const badgeClass = getBadgeClassForStatus(nextStatus, false);
  return content.replace(TASK_STATUS_REGEX, `$1${badgeClass}$3${nextStatus}$5`);
}

/**
 * Safely updates the status badge for a specific task row in a catalog hub document HTML string.
 * Strictly preserves surrounding markup, whitespace, indentation, and all other task rows.
 *
 * @param content - Catalog hub HTML content
 * @param taskId - Task ID (e.g. "M2.2·3" or "#M2.2·3")
 * @param nextStatus - Target task status
 * @returns Updated HTML content
 */
export function updateCatalogTaskStatusBadge(
  content: string,
  taskId: string,
  nextStatus: TaskStatus,
): string {
  if (typeof content !== 'string') {
    throw new BadgeMutationError('Catalog content must be a string', 'INVALID_ARGUMENT');
  }

  const regex = buildCatalogTaskStatusRegex(taskId);
  const match = content.match(regex);

  if (!match) {
    throw new BadgeMutationError(
      `Task entry with ID "${taskId}" not found in catalog content`,
      'TASK_NOT_FOUND',
    );
  }

  const catalogBadgeClass = getBadgeClassForStatus(nextStatus, true);
  return content.replace(regex, `$1${catalogBadgeClass}$3${nextStatus}$5`);
}

/**
 * Performs an atomic file write by saving to a sibling temporary file and renaming.
 */
async function atomicWriteFile(
  targetPath: string,
  content: string,
  encoding: BufferEncoding,
): Promise<number> {
  const dir = path.dirname(targetPath);
  const tempPath = path.join(dir, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);

  try {
    await fs.writeFile(tempPath, content, encoding);
    await fs.rename(tempPath, targetPath);
    return Buffer.byteLength(content, encoding);
  } catch (err) {
    // Attempt cleanup of temp file if it was created
    try {
      await fs.unlink(tempPath);
    } catch {
      // Ignore cleanup error if temp file does not exist
    }

    const message = err instanceof Error ? err.message : String(err);
    throw new BadgeMutationError(
      `Failed to atomically write file "${targetPath}": ${message}`,
      'WRITE_FAILED',
      targetPath,
    );
  }
}

/**
 * Mutates a task document's status badge on disk atomically.
 *
 * @param filePath - Path to the task document HTML file
 * @param nextStatus - Target task status
 * @param options - Mutation options (encoding, etc.)
 */
export async function mutateTaskDocumentBadgeOnDisk(
  filePath: string,
  nextStatus: TaskStatus,
  options?: BadgeMutationOptions,
): Promise<BadgeMutationResult> {
  const targetPath = path.resolve(filePath);
  const encoding = options?.encoding || 'utf-8';

  let rawContent: string;
  try {
    rawContent = await fs.readFile(targetPath, encoding);
  } catch (err: unknown) {
    const isEnoent =
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code: string }).code === 'ENOENT';
    if (isEnoent) {
      throw new BadgeMutationError(`File not found: "${targetPath}"`, 'FILE_NOT_FOUND', targetPath);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new BadgeMutationError(
      `Failed to read file "${targetPath}": ${message}`,
      'READ_FAILED',
      targetPath,
    );
  }

  const previousStatus = extractStatusFromDocument(rawContent);
  const updatedContent = updateStatusBadge(rawContent, nextStatus);

  if (updatedContent === rawContent) {
    return {
      filePath: targetPath,
      previousStatus,
      nextStatus,
      changed: false,
      bytesWritten: 0,
    };
  }

  const bytesWritten = await atomicWriteFile(targetPath, updatedContent, encoding);

  return {
    filePath: targetPath,
    previousStatus,
    nextStatus,
    changed: true,
    bytesWritten,
  };
}

/**
 * Mutates a task row status badge inside a catalog hub document on disk atomically.
 *
 * @param filePath - Path to the catalog hub HTML file
 * @param taskId - Task ID (e.g. "M2.2·3" or "#M2.2·3")
 * @param nextStatus - Target task status
 * @param options - Mutation options (encoding, etc.)
 */
export async function mutateCatalogTaskBadgeOnDisk(
  filePath: string,
  taskId: string,
  nextStatus: TaskStatus,
  options?: BadgeMutationOptions,
): Promise<BadgeMutationResult> {
  const targetPath = path.resolve(filePath);
  const encoding = options?.encoding || 'utf-8';

  let rawContent: string;
  try {
    rawContent = await fs.readFile(targetPath, encoding);
  } catch (err: unknown) {
    const isEnoent =
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code: string }).code === 'ENOENT';
    if (isEnoent) {
      throw new BadgeMutationError(`File not found: "${targetPath}"`, 'FILE_NOT_FOUND', targetPath);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new BadgeMutationError(
      `Failed to read file "${targetPath}": ${message}`,
      'READ_FAILED',
      targetPath,
    );
  }

  const previousStatus = extractTaskStatusFromCatalog(rawContent, taskId);
  const updatedContent = updateCatalogTaskStatusBadge(rawContent, taskId, nextStatus);

  if (updatedContent === rawContent) {
    return {
      filePath: targetPath,
      previousStatus,
      nextStatus,
      changed: false,
      bytesWritten: 0,
    };
  }

  const bytesWritten = await atomicWriteFile(targetPath, updatedContent, encoding);

  return {
    filePath: targetPath,
    previousStatus,
    nextStatus,
    changed: true,
    bytesWritten,
  };
}

/**
 * Default singleton instance implementing the BadgeMutator interface.
 */
export const defaultBadgeMutator: BadgeMutator = {
  updateStatusBadge,
  updateCatalogTaskStatusBadge,
  mutateTaskDocumentBadgeOnDisk,
  mutateCatalogTaskBadgeOnDisk,
};
