import path from 'node:path';

/** A drain run must receive its repository from project configuration. */
export function requireRepositoryDirectory(repositoryPath?: string): string {
  if (!repositoryPath || !path.isAbsolute(repositoryPath)) {
    throw new Error('A configured absolute repository path is required for task execution');
  }
  return path.resolve(repositoryPath);
}
