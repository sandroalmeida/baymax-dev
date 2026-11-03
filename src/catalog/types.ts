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

/**
 * A problem found while discovering tasks. Files are relative to docs/tasks; id is set only for
 * duplicate-id; message is the one line the daemon logs and the staging drawer shows.
 */
export interface CatalogDiscoveryIssue {
  kind: 'unreadable' | 'missing-id' | 'missing-title' | 'duplicate-id';
  files: string[];
  id?: string;
  message: string;
}

/**
 * Task catalog discovered from the files under docs/tasks: first-level folders are milestones,
 * deeper folder paths are groups. Skipped files and shared task IDs are reported in warnings.
 */
export interface DiscoveredTaskCatalog {
  tasksDir: string;
  milestones: MilestoneMetadata[];
  warnings: CatalogDiscoveryIssue[];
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

/** Either an explicit repository root or a working directory to discover it from; never neither. */
export type WorkingTreeCleanlinessOptions = (
  | { /** Explicit repository root. */ repoRoot: string; cwd?: string }
  | {
      /** Working directory the repository root is discovered from. */ cwd: string;
      repoRoot?: undefined;
    }
) & {
  /** Allowed paths, globs, or RegExp patterns for dirty files */
  allowedPatterns?: (string | RegExp)[];
};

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

/** Git was stopped at its time limit; output it had printed so far is not an error message. */
export class GitTimeoutError extends GitError {
  readonly timeoutMs: number;

  constructor(subcommand: string, timeoutMs: number) {
    const minutes = Math.round((timeoutMs / 60_000) * 10) / 10;
    const seconds = Math.round(timeoutMs / 100) / 10;
    const limit =
      minutes >= 1
        ? `${minutes} minute${minutes === 1 ? '' : 's'}`
        : `${seconds} second${seconds === 1 ? '' : 's'}`;
    super(`git ${subcommand} timed out after ${limit}`, 'GIT_TIMEOUT');
    this.name = 'GitTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class GitSafetyError extends GitError {
  constructor(message: string) {
    super(message, 'GIT_SAFETY_VIOLATION');
    this.name = 'GitSafetyError';
  }
}

export type ReviewVerdict =
  | 'Approved'
  | 'Changes requested'
  | 'Promoted to QA'
  | 'Shipped'
  | 'Addressed'
  | 'Needs human input'
  | 'Other';

export interface ReviewRound {
  /** 1-indexed round number */
  round: number;
  /** Extracted date string (e.g. '2026-09-22') */
  date?: string;
  /** Review confidence score (0-100) if present */
  confidence?: number;
  /** High-level verdict parsed from heading */
  verdict: ReviewVerdict | string;
  /** Raw heading text (e.g. 'Review 2026-09-22 — confidence 95 — Approved → QA') */
  rawHeading: string;
  /** Summary or detail text beneath heading */
  summary?: string;
  /** Whether this round resulted in changes requested / failure */
  isBlocker: boolean;
  /**
   * How the review that wrote this round verified the change (`live`, `ci-only`,
   * `could-not-run`), from its execution record; absent when none recorded it.
   */
  verification?: string;
  /**
   * The review's verdict on each acceptance criterion of the report, in its order, read from the
   * round's own callout (`ul.review-criteria`). Absent for a round written without them.
   */
  criteria?: ReviewCriterion[];
  /** Work in the change the report did not ask for (`ul.review-unrequested`); absent likewise. */
  unrequested?: string[];
}

export type CriterionVerdict = 'met' | 'partly-met' | 'not-met';

export interface ReviewCriterion {
  /** The criterion as the review quoted it. */
  text: string;
  /** Read as `not-met` when the callout gives any other value: an unreadable verdict is no pass. */
  verdict: CriterionVerdict;
  /** What shows it: a test, a file, a step of the live check. */
  evidence: string;
}

export type ReviewCommentType =
  'blocker' | 'nit' | 'praise' | 'resolved' | 'finding' | 'general' | 'comment';

export interface ReviewReply {
  author: string;
  content: string;
}

export interface ReviewComment {
  /** Classification of the review note */
  type: ReviewCommentType;
  /** Author name (e.g. 'Review') */
  author: string;
  /** Raw location string (e.g. 'src/server/routes/staticDocs.ts:82' or 'general') */
  location?: string;
  /** Parsed file path if location contains a file */
  file?: string;
  /** Parsed line number if location contains a line reference */
  line?: number;
  /** Comment content / explanation */
  content: string;
  /** Author reply if the thread was answered */
  reply?: ReviewReply;
  /** Whether the comment has been resolved */
  resolved: boolean;
  /** Associated finding tag if present ([SAME-CLASS], [ADJACENT], [COSMETIC]) */
  findingTag?: 'SAME-CLASS' | 'ADJACENT' | 'COSMETIC' | string;
}

export interface ReviewHistory {
  /** All parsed review rounds chronologically */
  rounds: ReviewRound[];
  /** Total count of review rounds */
  totalRounds: number;
  /** Count of failed / changes requested rounds (used for 3-round rework cap) */
  failedRounds: number;
  /** Most recent reviewer confidence score */
  latestConfidence?: number;
  /** Most recent round verdict */
  latestVerdict?: ReviewVerdict | string;
  /** Whether the review history indicates approval / QA / Shipped */
  isApproved: boolean;
  /** All review comments across the document */
  comments: ReviewComment[];
  /** Comments mapped to specific code files / lines */
  inlineComments: ReviewComment[];
  /** General non-inline review notes or findings */
  generalComments: ReviewComment[];
}

export interface ReviewParserOptions {
  /** Optional file path of the document being parsed (used for relative companion resolution) */
  filePath?: string;
  /** Root directory of the repository or docs */
  docsRoot?: string;
  /** Optional explicit file path to companion PR writeup */
  writeupFilePath?: string;
}
