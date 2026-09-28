import path from 'node:path';
import { execGit, findGitRoot } from './git.js';
import {
  type GitFileStatus,
  type WorkingTreeStatus,
  type WorkingTreeCleanlinessOptions,
  type WorkingTreeCleanlinessResult,
  GitSafetyError,
} from './types.js';

/**
 * Match a repository-relative file path against a string glob or RegExp pattern.
 */
export function matchPathPattern(filePath: string, pattern: string | RegExp): boolean {
  if (pattern instanceof RegExp) {
    return pattern.test(filePath);
  }

  const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const normalizedPattern = pattern.replace(/\\/g, '/').replace(/^\/+/, '');

  if (normalizedPath === normalizedPattern) {
    return true;
  }

  // Support wildcard patterns: * (single segment) and ** (any path segments)
  if (normalizedPattern.includes('*')) {
    const escaped = normalizedPattern
      .replace(/\*\*/g, '§§GLOBSTAR§§')
      .replace(/\*/g, '§§STAR§§')
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/§§STAR§§/g, '[^/]*')
      .replace(/§§GLOBSTAR§§/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    return regex.test(normalizedPath);
  }

  return false;
}

/**
 * Checks if a relative file path matches any pattern in the allowed list.
 */
export function isPathAllowed(filePath: string, allowedPatterns: (string | RegExp)[]): boolean {
  return allowedPatterns.some((pattern) => matchPathPattern(filePath, pattern));
}

/**
 * Parses git status --porcelain=v1 output lines into structured GitFileStatus items.
 */
export function parsePorcelainStatus(output: string, repoRoot: string): GitFileStatus[] {
  const lines = output.split(/\r?\n/).filter((l) => l.length >= 3);
  const results: GitFileStatus[] = [];

  for (const line of lines) {
    const rawStatus = line.slice(0, 2);
    const indexStatus = rawStatus[0];
    const workingTreeStatus = rawStatus[1];
    let rawPath = line.slice(3).trim();

    // Only in rename/copy status (e.g. "R  old -> new"), extract the destination path
    const isRenameOrCopy =
      indexStatus === 'R' ||
      indexStatus === 'C' ||
      workingTreeStatus === 'R' ||
      workingTreeStatus === 'C';
    if (isRenameOrCopy && rawPath.includes(' -> ')) {
      const parts = rawPath.split(' -> ');
      rawPath = parts[parts.length - 1].trim();
    }

    // Strip wrapping double quotes and unescape C-style escape sequences if git quoted a path
    if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
      rawPath = rawPath.slice(1, -1).replace(/\\([\\abfnrtv"'])/g, (_, c: string) => {
        const escapes: Record<string, string> = {
          '\\': '\\',
          a: '\x07',
          b: '\b',
          f: '\f',
          n: '\n',
          r: '\r',
          t: '\t',
          v: '\v',
          '"': '"',
          "'": "'",
        };
        return escapes[c] ?? c;
      });
    }

    const normalizedRelPath = rawPath.replace(/\\/g, '/');
    const absolutePath = path.resolve(repoRoot, normalizedRelPath);

    results.push({
      path: normalizedRelPath,
      absolutePath,
      indexStatus,
      workingTreeStatus,
      rawStatus,
    });
  }

  return results;
}

/**
 * Retrieve the current working-tree cleanliness status and list of dirty files.
 */
export async function getWorkingTreeStatus(cwd: string): Promise<WorkingTreeStatus> {
  const root = await findGitRoot(cwd);
  const { stdout } = await execGit(['status', '--porcelain=v1', '-uall'], { cwd: root });
  const dirtyFiles = parsePorcelainStatus(stdout, root);

  return {
    clean: dirtyFiles.length === 0,
    dirtyFiles,
  };
}

/**
 * Evaluates whether dirty files in the working tree are confined to allowed task patterns.
 */
export async function checkWorkingTreeCleanliness(
  options: WorkingTreeCleanlinessOptions,
): Promise<WorkingTreeCleanlinessResult> {
  if (options.repoRoot !== undefined && options.repoRoot.trim() === '') {
    throw new Error('checkWorkingTreeCleanliness requires a non-empty repoRoot');
  }
  const root =
    options.repoRoot !== undefined
      ? path.resolve(options.repoRoot)
      : await findGitRoot(options.cwd);
  const { dirtyFiles } = await getWorkingTreeStatus(root);

  if (dirtyFiles.length === 0) {
    return {
      clean: true,
      dirtyFiles: [],
      allowedFiles: [],
      foreignFiles: [],
    };
  }

  const allowedPatterns = options?.allowedPatterns ?? [];

  if (allowedPatterns.length === 0) {
    return {
      clean: false,
      dirtyFiles,
      allowedFiles: [],
      foreignFiles: dirtyFiles,
    };
  }

  const allowedFiles: GitFileStatus[] = [];
  const foreignFiles: GitFileStatus[] = [];

  for (const file of dirtyFiles) {
    if (isPathAllowed(file.path, allowedPatterns)) {
      allowedFiles.push(file);
    } else {
      foreignFiles.push(file);
    }
  }

  return {
    clean: foreignFiles.length === 0,
    dirtyFiles,
    allowedFiles,
    foreignFiles,
  };
}

/**
 * Asserts that the working tree is clean or contains only expected task-scoped changes.
 * Throws a GitSafetyError if foreign dirty files are detected.
 */
export async function assertWorkingTreeCleanliness(
  options: WorkingTreeCleanlinessOptions,
): Promise<WorkingTreeCleanlinessResult> {
  const result = await checkWorkingTreeCleanliness(options);

  if (result.foreignFiles.length > 0) {
    const fileList = result.foreignFiles.map((f) => `  - [${f.rawStatus}] ${f.path}`).join('\n');
    throw new GitSafetyError(
      `Working tree has ${result.foreignFiles.length} unexpected dirty/uncommitted file(s) outside task scope:\n${fileList}\nClean the working tree or add files to allowedPatterns before continuing.`,
    );
  }

  return result;
}
