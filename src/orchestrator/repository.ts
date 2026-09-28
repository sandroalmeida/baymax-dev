import fs from 'node:fs/promises';
import path from 'node:path';

/** A drain run must receive its repository from project configuration. */
export function requireRepositoryDirectory(repositoryPath?: string): string {
  if (!repositoryPath || !path.isAbsolute(repositoryPath)) {
    throw new Error('A configured absolute repository path is required for task execution');
  }
  return path.resolve(repositoryPath);
}

/** Keep task documents in the registered repository's actual docs/tasks directory. */
export async function resolveRepositoryTaskRoot(repositoryPath: string): Promise<string> {
  const expected = path.join(repositoryPath, 'docs', 'tasks');
  const actual = await fs.realpath(expected);
  if (actual !== expected) {
    throw new Error('Task directory escapes the registered repository docs/tasks tree');
  }
  return actual;
}

/** Reject a repository file that is a symlink or sits under a symlinked directory. */
export async function assertRepositoryFileContained(
  repositoryPath: string,
  filePath: string,
): Promise<void> {
  const relative = path.relative(repositoryPath, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`File is outside the registered repository: ${filePath}`);
  }
  const directory = path.dirname(filePath);
  try {
    if ((await fs.realpath(directory)) !== directory) {
      throw new Error(`Directory escapes the registered repository: ${directory}`);
    }
    if ((await fs.lstat(filePath)).isSymbolicLink()) {
      throw new Error(`File is a symlink: ${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
