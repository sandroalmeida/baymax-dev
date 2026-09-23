import type { ReportKind, TaskStatus } from '../types/index.js';

export interface TaskDocumentMetadata {
  id: string;
  title: string;
  status: TaskStatus;
  kind: ReportKind;
  effort?: string;
  filePath: string;
}

export interface CatalogParser {
  parseTaskDocument(content: string, filePath: string): TaskDocumentMetadata;
}

export interface BadgeMutator {
  updateStatusBadge(content: string, nextStatus: TaskStatus): string;
}

export interface GitRepoInfo {
  root: string;
  currentBranch: string;
  isMain: boolean;
  isDetached: boolean;
  trackingBranch: string | null;
  aheadCount: number;
  behindCount: number;
}

export class GitError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'GitError';
    this.code = code;
  }
}

export class GitNotRepositoryError extends GitError {
  readonly targetPath: string;

  constructor(targetPath: string, details?: string) {
    super(
      `Directory is not a Git repository: "${targetPath}"${details ? ` (${details})` : ''}`,
      'GIT_NOT_REPOSITORY',
    );
    this.name = 'GitNotRepositoryError';
    this.targetPath = targetPath;
  }
}

export class GitSafetyError extends GitError {
  constructor(message: string) {
    super(message, 'GIT_SAFETY_VIOLATION');
    this.name = 'GitSafetyError';
  }
}
