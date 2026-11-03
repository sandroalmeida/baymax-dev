import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import type { CreateProjectInput, ProjectRecord, ProjectRow } from './types.js';

function expandHome(filepath: string): string {
  if (filepath === '~') {
    return os.homedir();
  }
  if (filepath.startsWith('~/')) {
    return path.join(os.homedir(), filepath.slice(2));
  }
  return filepath;
}

export function validateGitRepository(inputPath: string): string {
  const expanded = expandHome(inputPath.trim());
  if (!path.isAbsolute(expanded)) {
    throw new Error('Project path must be absolute or start with ~/');
  }
  const resolved = path.resolve(expanded);

  if (!fs.existsSync(resolved)) {
    throw new Error(`Invalid project path: directory does not exist at "${resolved}"`);
  }

  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Invalid project path: path is not a directory at "${resolved}"`);
  }

  const gitPath = path.join(resolved, '.git');
  if (!fs.existsSync(gitPath)) {
    throw new Error(
      `Invalid project path: directory is not a git repository (missing .git) at "${resolved}"`,
    );
  }

  return resolved;
}

/** Throws unless `directory` is the root of a git working tree (not a subfolder of one). */
export function validateGitRoot(directory: string): void {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (fs.realpathSync(root) === fs.realpathSync(directory)) return;
  } catch {
    // Surface a single useful validation error for malformed .git directories.
  }
  throw new Error(`Project path is not a valid Git repository root: "${directory}"`);
}

/** The most reference repositories one project may name. */
export const MAX_REFERENCE_REPOSITORIES = 10;

/**
 * Characters a path cannot hold: each reference becomes a harness permission rule
 * (`Read(//path/**)`), where these are pattern syntax, and a line in the phase prompt.
 */
const UNSAFE_REFERENCE_CHARACTERS = /[*?[\]{}()\\]/;

function hasUnsafeReferenceCharacter(candidate: string): boolean {
  return (
    UNSAFE_REFERENCE_CHARACTERS.test(candidate) ||
    [...candidate].some((character) => character < ' ' || character === '\u007f')
  );
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Checks one reference repository for the project at `projectPath` and returns its real path: an
 * existing git working-tree root that is not the project, not inside it, and does not contain it.
 * A reference that contained the project would put the project under the reference's write ban.
 */
export function validateReferenceRepository(projectPath: string, input: unknown): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('Reference repository path is required');
  }
  const expanded = expandHome(input.trim());
  if (!path.isAbsolute(expanded)) {
    throw new Error(`Reference repository path must be absolute or start with ~/: "${input}"`);
  }
  const unsafe = (candidate: string) => {
    if (hasUnsafeReferenceCharacter(candidate)) {
      throw new Error(
        `Reference repository path contains a character Baymax cannot pass in a permission rule (* ? [ ] { } ( ) \\ or a control character): "${candidate}"`,
      );
    }
  };
  unsafe(expanded);
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(expanded));
  } catch {
    throw new Error(`Reference repository does not exist: "${expanded}"`);
  }
  unsafe(real);
  if (!fs.statSync(real).isDirectory()) {
    throw new Error(`Reference repository is not a directory: "${real}"`);
  }
  try {
    validateGitRoot(real);
  } catch {
    throw new Error(`Reference repository is not a git working-tree root: "${real}"`);
  }
  let project = path.resolve(projectPath);
  try {
    project = fs.realpathSync(project);
  } catch {
    // An unavailable project is reported by its own checks; compare with the registered path.
  }
  if (real === project) {
    throw new Error(`Reference repository is the project itself: "${real}"`);
  }
  if (isInside(project, real)) {
    throw new Error(`Reference repository is inside the project: "${real}"`);
  }
  if (isInside(real, project)) {
    throw new Error(`Reference repository contains the project: "${real}"`);
  }
  return real;
}

/**
 * The project's reference repositories, each checked again as it is now. Throws when one no longer
 * holds or no longer resolves to the path that was saved, so no phase starts with a stale grant.
 */
export function currentReferenceRepositories(project: ProjectRecord): string[] {
  return project.referenceRepositories.map((saved) => {
    let real: string;
    try {
      real = validateReferenceRepository(project.path, saved);
    } catch (error) {
      throw new Error(
        `Reference repository of project "${project.name}" is no longer valid: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (real !== saved) {
      throw new Error(
        `Reference repository of project "${project.name}" no longer resolves to its saved path: "${saved}" is now "${real}"`,
      );
    }
    return real;
  });
}

function parseReferenceRepositories(json: string | null | undefined): string[] {
  try {
    const value: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

function mapRowToProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    referenceRepositories: parseReferenceRepositories(row.reference_repositories_json),
    commitTimeoutMs: row.commit_timeout_ms,
    pushTimeoutMs: row.push_timeout_ms,
  };
}

const PROJECT_COLUMNS =
  'id, name, path, is_active, created_at, reference_repositories_json, commit_timeout_ms, push_timeout_ms';

/** Bounds of a project's Git limit; a setTimeout delay must also stay under 2^31 ms. */
export const MIN_GIT_TIMEOUT_MS = 1_000;
export const MAX_GIT_TIMEOUT_MS = 24 * 60 * 60_000;

function validateGitTimeout(name: string, value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_GIT_TIMEOUT_MS ||
    value > MAX_GIT_TIMEOUT_MS
  ) {
    throw new Error(
      `${name} must be a whole number of milliseconds from ${MIN_GIT_TIMEOUT_MS} to ${MAX_GIT_TIMEOUT_MS}, or null for the default`,
    );
  }
  return value;
}

export class ProjectStore {
  private db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  addProject(input: CreateProjectInput): ProjectRecord {
    if (!input || typeof input.path !== 'string' || input.path.trim().length === 0) {
      throw new Error('Project path is required');
    }

    const resolvedPath = validateGitRepository(input.path);
    const existing = this.getProjectByPath(resolvedPath);
    if (existing) {
      throw new Error(
        `Project already registered with path: "${resolvedPath}" (id: ${existing.id})`,
      );
    }

    const name =
      input.name && input.name.trim().length > 0 ? input.name.trim() : path.basename(resolvedPath);

    const id = crypto.randomUUID();
    const isActive = Boolean(input.isActive);

    const insertStmt = this.db.prepare<[string, string, string, number]>(`
      INSERT INTO projects (id, name, path, is_active)
      VALUES (?, ?, ?, ?)
    `);

    if (isActive) {
      const transaction = this.db.transaction(() => {
        this.db.prepare('UPDATE projects SET is_active = 0').run();
        insertStmt.run(id, name, resolvedPath, 1);
      });
      transaction();
    } else {
      insertStmt.run(id, name, resolvedPath, 0);
    }

    const created = this.getProject(id);
    if (!created) {
      throw new Error(`Failed to retrieve newly created project ${id}`);
    }
    return created;
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db
      .prepare<[string], ProjectRow>(
        `
      SELECT ${PROJECT_COLUMNS}
      FROM projects
      WHERE id = ?
    `,
      )
      .get(id);

    return row ? mapRowToProject(row) : null;
  }

  getProjectByPath(projectPath: string): ProjectRecord | null {
    const resolved = path.resolve(expandHome(projectPath.trim()));
    const row = this.db
      .prepare<[string], ProjectRow>(
        `
      SELECT ${PROJECT_COLUMNS}
      FROM projects
      WHERE path = ?
    `,
      )
      .get(resolved);

    return row ? mapRowToProject(row) : null;
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare<[], ProjectRow>(
        `
      SELECT ${PROJECT_COLUMNS}
      FROM projects
      ORDER BY created_at DESC
    `,
      )
      .all();

    return rows.map(mapRowToProject);
  }

  getActiveProject(): ProjectRecord | null {
    const row = this.db
      .prepare<[], ProjectRow>(
        `
      SELECT ${PROJECT_COLUMNS}
      FROM projects
      WHERE is_active = 1
      LIMIT 1
    `,
      )
      .get();

    return row ? mapRowToProject(row) : null;
  }

  setActiveProject(id: string): ProjectRecord {
    const project = this.getProject(id);
    if (!project) {
      throw new Error(`Cannot set active project: project with id "${id}" not found`);
    }

    const transaction = this.db.transaction(() => {
      this.db.prepare('UPDATE projects SET is_active = 0').run();
      this.db.prepare('UPDATE projects SET is_active = 1 WHERE id = ?').run(id);
    });
    transaction();

    const updated = this.getProject(id);
    if (!updated) {
      throw new Error(`Failed to retrieve updated project ${id}`);
    }
    return updated;
  }

  /**
   * Replaces the project's reference repositories. Every path is checked and stored as its real
   * path; duplicates collapse. Nothing is saved when one fails.
   */
  setReferenceRepositories(id: string, paths: unknown): ProjectRecord {
    const project = this.getProject(id);
    if (!project) {
      throw new Error(`Project with id "${id}" not found`);
    }
    if (!Array.isArray(paths)) {
      throw new Error('Reference repositories must be a list of paths');
    }
    const resolved = [
      ...new Set(paths.map((entry) => validateReferenceRepository(project.path, entry))),
    ];
    if (resolved.length > MAX_REFERENCE_REPOSITORIES) {
      throw new Error(
        `A project may name at most ${MAX_REFERENCE_REPOSITORIES} reference repositories`,
      );
    }
    this.db
      .prepare('UPDATE projects SET reference_repositories_json = ? WHERE id = ?')
      .run(JSON.stringify(resolved), id);
    return this.getProject(id)!;
  }

  /** Replaces the project's finalize Git limits; a missing or null limit keeps the default. */
  setGitTimeouts(
    id: string,
    timeouts: { commitTimeoutMs?: unknown; pushTimeoutMs?: unknown },
  ): ProjectRecord {
    if (!this.getProject(id)) {
      throw new Error(`Project with id "${id}" not found`);
    }
    const commitTimeoutMs = validateGitTimeout('commitTimeoutMs', timeouts.commitTimeoutMs);
    const pushTimeoutMs = validateGitTimeout('pushTimeoutMs', timeouts.pushTimeoutMs);
    this.db
      .prepare('UPDATE projects SET commit_timeout_ms = ?, push_timeout_ms = ? WHERE id = ?')
      .run(commitTimeoutMs, pushTimeoutMs, id);
    return this.getProject(id)!;
  }

  removeProject(id: string): boolean {
    const result = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return result.changes > 0;
  }
}
