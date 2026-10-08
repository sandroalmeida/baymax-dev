import { createHash } from 'node:crypto';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import type {
  CreateSkillInput,
  SkillRecord,
  SkillSummary,
  SkillVersionSummary,
  UpdateSkillInput,
} from './types.js';

/** A skill key: kebab-case, so it can name a folder; no dot and no path separator. */
export const SKILL_KEY_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const SKILL_KEY_MAX_LENGTH = 64;
export const SKILL_BODY_MAX_LENGTH = 200_000;

/** Why the store refused: the route answers 400, 404 or 409 from it. */
export class SkillStoreError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'not_found' | 'conflict',
  ) {
    super(message);
    this.name = 'SkillStoreError';
  }
}

/** The hash of a version: its name, description and body, each followed by a newline. */
export function skillContentHash(name: string, description: string, body: string): string {
  return createHash('sha256').update(`${name}\n${description}\n${body}\n`, 'utf8').digest('hex');
}

interface SkillRow {
  key: string;
  is_builtin: number;
  updated_at: string;
  version: number;
  name: string;
  description: string;
  body: string;
  content_hash: string;
  created_at: string;
}

const SUMMARY_COLUMNS = `s.key, s.is_builtin, s.updated_at, v.version, v.name, v.description,
  v.content_hash, v.created_at`;

function mapSummary(row: Omit<SkillRow, 'body'>): SkillSummary {
  return {
    key: row.key,
    name: row.name,
    description: row.description,
    version: row.version,
    contentHash: row.content_hash,
    isBuiltin: Boolean(row.is_builtin),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function text(value: string, what: string): string {
  const trimmed = value.trim();
  if (!trimmed)
    throw new SkillStoreError(`Skill ${what} is required and cannot be empty`, 'invalid');
  return trimmed;
}

function body(value: string): string {
  if (!value.trim()) {
    throw new SkillStoreError('Skill body is required and cannot be empty', 'invalid');
  }
  if (value.length > SKILL_BODY_MAX_LENGTH) {
    throw new SkillStoreError(
      `Skill body is ${value.length} characters; the limit is ${SKILL_BODY_MAX_LENGTH}`,
      'invalid',
    );
  }
  return value;
}

/** The skills Baymax holds. Every save adds a version; no version is changed or removed. */
export class SkillStore {
  constructor(private readonly db: SqliteDatabase) {}

  /** Every skill at its current version, without the body, by key. */
  listSkills(): SkillSummary[] {
    const rows = this.db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM skills s
         JOIN skill_versions v ON v.skill_key = s.key AND v.version = s.current_version
         ORDER BY s.key`,
      )
      .all() as Omit<SkillRow, 'body'>[];
    return rows.map(mapSummary);
  }

  /** The skill at its current version, or null. */
  getSkill(key: string): SkillRecord | null {
    return this.read(key, 's.current_version');
  }

  /** The skill at one version, or null when the key or the version is unknown. */
  getSkillVersion(key: string, version: number): SkillRecord | null {
    return this.read(key, '?', version);
  }

  /** Every version of the skill, oldest first; empty for an unknown key. */
  listVersions(key: string): SkillVersionSummary[] {
    const rows = this.db
      .prepare(
        `SELECT version, name, description, content_hash, created_at FROM skill_versions
         WHERE skill_key = ? ORDER BY version`,
      )
      .all(key) as Pick<
      SkillRow,
      'version' | 'name' | 'description' | 'content_hash' | 'created_at'
    >[];
    return rows.map((row) => ({
      version: row.version,
      name: row.name,
      description: row.description,
      contentHash: row.content_hash,
      createdAt: row.created_at,
    }));
  }

  /** Creates the skill at version 1. */
  createSkill(input: CreateSkillInput): SkillRecord {
    const key = input.key;
    if (key.length > SKILL_KEY_MAX_LENGTH || !SKILL_KEY_PATTERN.test(key)) {
      throw new SkillStoreError(
        `Skill key must be kebab-case (lowercase letters, digits and single hyphens) and at most ${SKILL_KEY_MAX_LENGTH} characters`,
        'invalid',
      );
    }
    const version = {
      name: text(input.name, 'name'),
      description: text(input.description, 'description'),
      body: body(input.body),
    };
    this.db.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM skills WHERE key = ?').get(key)) {
        throw new SkillStoreError(`A skill with key "${key}" already exists`, 'conflict');
      }
      this.db
        .prepare('INSERT INTO skills (key, is_builtin, current_version) VALUES (?, ?, 1)')
        .run(key, input.isBuiltin ? 1 : 0);
      this.insertVersion(key, 1, version);
    })();
    return this.getSkill(key)!;
  }

  /**
   * Saves the skill as a new version. What the input leaves out stays as it is; a save that
   * changes nothing adds no version.
   */
  updateSkill(key: string, input: UpdateSkillInput): SkillRecord {
    return this.db.transaction(() => {
      const current = this.getSkill(key);
      if (!current) throw new SkillStoreError(`No skill with key "${key}"`, 'not_found');
      const next = {
        name: input.name === undefined ? current.name : text(input.name, 'name'),
        description:
          input.description === undefined
            ? current.description
            : text(input.description, 'description'),
        body: input.body === undefined ? current.body : body(input.body),
      };
      if (
        next.name === current.name &&
        next.description === current.description &&
        next.body === current.body
      ) {
        return current;
      }
      const version = current.version + 1;
      this.insertVersion(key, version, next);
      this.db
        .prepare(
          'UPDATE skills SET current_version = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?',
        )
        .run(version, key);
      return this.getSkill(key)!;
    })();
  }

  private insertVersion(
    key: string,
    version: number,
    content: { name: string; description: string; body: string },
  ): void {
    this.db
      .prepare(
        `INSERT INTO skill_versions (skill_key, version, name, description, body, content_hash)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        version,
        content.name,
        content.description,
        content.body,
        skillContentHash(content.name, content.description, content.body),
      );
  }

  private read(key: string, versionSql: string, version?: number): SkillRecord | null {
    const statement = this.db.prepare(
      `SELECT ${SUMMARY_COLUMNS}, v.body FROM skills s
       JOIN skill_versions v ON v.skill_key = s.key AND v.version = ${versionSql}
       WHERE s.key = ?`,
    );
    const row = (version === undefined ? statement.get(key) : statement.get(version, key)) as
      SkillRow | undefined;
    return row ? { ...mapSummary(row), body: row.body } : null;
  }
}
