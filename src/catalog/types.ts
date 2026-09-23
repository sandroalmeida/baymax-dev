import type { ReportKind, TaskStatus } from '../types/index.js';
export type { ReportKind, TaskStatus };

export interface TaskDocumentMetadata {
  id: string;
  title: string;
  status: TaskStatus;
  kind: ReportKind;
  type?: string;
  effort?: string;
  severity?: string;
  priority?: string;
  assignees: string[];
  labels: string[];
  summary?: string;
  companionLinks: string[];
  filePath: string;
}

export interface CatalogTaskEntry {
  id: string;
  title: string;
  status: TaskStatus;
  type: ReportKind;
  href: string;
  resolvedPath: string;
}

export interface TaskGroupMetadata {
  id: string;
  title: string;
  deps: string;
  tasks: CatalogTaskEntry[];
}

export interface MilestoneMetadata {
  id: string;
  title: string;
  weeks?: string;
  status?: string;
  goal?: string;
  childCatalogHref?: string;
  groups: TaskGroupMetadata[];
}

export interface CatalogHubMetadata {
  filePath: string;
  title: string;
  lastUpdated?: string;
  owner?: string;
  reportCountSummary?: string;
  status?: string;
  companions: string[];
  milestones: MilestoneMetadata[];
  childCatalogs: string[];
}

export interface CatalogParser {
  parseTaskDocument(content: string, filePath?: string): TaskDocumentMetadata;
  parseCatalogHub(content: string, filePath?: string): CatalogHubMetadata;
}

export interface BadgeMutationOptions {
  /** Optional target file path (used for logging or relative resolution) */
  filePath?: string;
  /** Encoding to use, defaults to 'utf-8' */
  encoding?: BufferEncoding;
}

export interface BadgeMutationResult {
  filePath: string;
  previousStatus?: TaskStatus | string;
  nextStatus: TaskStatus;
  changed: boolean;
  bytesWritten: number;
}

export class BadgeMutationError extends Error {
  readonly code: string;
  readonly filePath?: string;

  constructor(message: string, code: string, filePath?: string) {
    super(message);
    this.name = 'BadgeMutationError';
    this.code = code;
    this.filePath = filePath;
  }
}

export interface BadgeMutator {
  updateStatusBadge(content: string, nextStatus: TaskStatus): string;
  updateCatalogTaskStatusBadge(content: string, taskId: string, nextStatus: TaskStatus): string;
  mutateTaskDocumentBadgeOnDisk(
    filePath: string,
    nextStatus: TaskStatus,
    options?: BadgeMutationOptions,
  ): Promise<BadgeMutationResult>;
  mutateCatalogTaskBadgeOnDisk(
    filePath: string,
    taskId: string,
    nextStatus: TaskStatus,
    options?: BadgeMutationOptions,
  ): Promise<BadgeMutationResult>;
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

export interface GitFileStatus {
  /** Relative path from git repository root */
  path: string;
  /** Absolute path on filesystem */
  absolutePath: string;
  /** Index status character (e.g. 'M', 'A', 'D', '?', ' ') */
  indexStatus: string;
  /** Working tree status character (e.g. 'M', 'D', '?', ' ') */
  workingTreeStatus: string;
  /** Full 2-character raw status from porcelain (e.g. '??', ' M', 'M ', 'A ') */
  rawStatus: string;
}

export interface WorkingTreeStatus {
  clean: boolean;
  dirtyFiles: GitFileStatus[];
}

export interface WorkingTreeCleanlinessOptions {
  /** Target working directory or repo path to inspect. Defaults to process.cwd() */
  cwd?: string;
  /** Optional explicit repository root. If omitted, discovered via findGitRoot */
  repoRoot?: string;
  /** Allowed paths, globs, or RegExp patterns for dirty files */
  allowedPatterns?: (string | RegExp)[];
}

export interface WorkingTreeCleanlinessResult {
  /** True if there are zero dirty files or all dirty files match allowedPatterns */
  clean: boolean;
  /** All uncommitted/untracked files currently present */
  dirtyFiles: GitFileStatus[];
  /** Subset of dirty files that match allowedPatterns */
  allowedFiles: GitFileStatus[];
  /** Subset of dirty files that do NOT match allowedPatterns (foreign files) */
  foreignFiles: GitFileStatus[];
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
