import crypto from 'node:crypto';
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

function mapRowToProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
  };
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
      SELECT id, name, path, is_active, created_at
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
      SELECT id, name, path, is_active, created_at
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
      SELECT id, name, path, is_active, created_at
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
      SELECT id, name, path, is_active, created_at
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

  removeProject(id: string): boolean {
    const result = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return result.changes > 0;
  }
}
