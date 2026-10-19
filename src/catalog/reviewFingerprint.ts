import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execGit } from './git.js';

/** The files a review and the finalize step write themselves, which a fingerprint leaves out. */
export interface ReviewFingerprintFiles {
  /** The task report the review judged. */
  taskFile: string;
  /** Its companion PR writeup. */
  writeupFile: string;
}

/** Catalog pages (finalize mirrors Done and refreshes tallies) and findings notes, under docs/tasks. */
const LEFT_OUT_PATTERNS = [
  /^docs\/tasks\/(?:.+\/)?index\.html$/,
  /^docs\/tasks\/(?:.+\/)?notes\.md$/,
];

/**
 * The repository-relative paths that differ from HEAD, untracked files included, from
 * `git status --porcelain=v1 -z -uall`. A rename or copy names both sides.
 */
export function parseChangedPaths(statusOutput: string): string[] {
  const fields = statusOutput.split('\0');
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field.length < 4) continue;
    paths.push(field.slice(3));
    // With -z the original path of a rename or copy follows as its own field.
    if (field[0] === 'R' || field[0] === 'C' || field[1] === 'R' || field[1] === 'C') {
      const original = fields[++index];
      if (original) paths.push(original);
    }
  }
  return paths;
}

/** Whether a fingerprint leaves this repository-relative path out. */
export function isLeftOutOfReviewFingerprint(relativePath: string, leftOut: Set<string>): boolean {
  return (
    leftOut.has(relativePath) || LEFT_OUT_PATTERNS.some((pattern) => pattern.test(relativePath))
  );
}

/** A file's path relative to the repository, through its nearest existing parent's real path. */
async function repositoryRelative(repoRoot: string, file: string): Promise<string> {
  let existing = path.resolve(repoRoot, file);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await fs.realpath(existing);
      return path
        .relative(repoRoot, path.join(real, ...missing))
        .split(path.sep)
        .join('/');
    } catch {
      const parent = path.dirname(existing);
      // Nothing of the path exists: it stays as given.
      if (parent === existing) return path.relative(repoRoot, file).split(path.sep).join('/');
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** A fingerprint with the digest of each path in it, so two can name the paths that differ. */
export interface ReviewFingerprintDetail {
  fingerprint: string;
  /** Repository-relative path → SHA-256 of what that path adds after its name. */
  paths: Record<string, string>;
}

/** What one path adds to a fingerprint after its name: its kind, then its bytes or link target. */
async function pathEntry(absolute: string): Promise<Buffer[]> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(absolute);
  } catch {
    return [Buffer.from('deleted\0')];
  }
  if (stat.isSymbolicLink()) {
    return [Buffer.from('link\0'), Buffer.from(await fs.readlink(absolute)), Buffer.from('\0')];
  }
  if (stat.isFile()) {
    const content = await fs.readFile(absolute);
    return [
      Buffer.from(stat.mode & 0o111 ? 'executable\0' : 'file\0'),
      Buffer.from(`${content.length}\0`),
      content,
    ];
  }
  // A submodule or another non-file entry counts by its name and kind alone.
  return [Buffer.from('other\0')];
}

/**
 * The fingerprint of the change a review judged: SHA-256 over every path that differs from HEAD,
 * untracked files included, less the files the review and finalize write themselves. Each path
 * adds its name and then its working-tree bytes and executable bit, its link target, or a deletion
 * marker, in bytewise path order. Reading the working tree rather than `git diff` output keeps it
 * the same whether or not anything is staged. Each path's own digest comes with it.
 */
export async function computeReviewFingerprintDetail(
  repoRoot: string,
  files: ReviewFingerprintFiles,
): Promise<ReviewFingerprintDetail> {
  const root = await fs.realpath(repoRoot);
  const { stdout } = await execGit(['status', '--porcelain=v1', '-z', '-uall'], { cwd: root });
  const leftOut = new Set([
    await repositoryRelative(root, files.taskFile),
    await repositoryRelative(root, files.writeupFile),
  ]);
  const names = [...new Set(parseChangedPaths(stdout))]
    .filter((relativePath) => !isLeftOutOfReviewFingerprint(relativePath, leftOut))
    .map((relativePath) => Buffer.from(relativePath, 'utf8'))
    .sort(Buffer.compare);

  const hash = createHash('sha256');
  const paths: Record<string, string> = {};
  for (const name of names) {
    const relativePath = name.toString('utf8');
    const entry = await pathEntry(path.join(root, relativePath));
    hash.update(name).update('\0');
    const own = createHash('sha256');
    for (const chunk of entry) {
      hash.update(chunk);
      own.update(chunk);
    }
    paths[relativePath] = own.digest('hex');
  }
  return { fingerprint: hash.digest('hex'), paths };
}

/** The fingerprint alone; see `computeReviewFingerprintDetail`. */
export async function computeReviewFingerprint(
  repoRoot: string,
  files: ReviewFingerprintFiles,
): Promise<string> {
  return (await computeReviewFingerprintDetail(repoRoot, files)).fingerprint;
}

/**
 * The paths whose digest differs between two fingerprints, or that only one of them holds, in
 * sorted order. Without the reviewed side's digests, every path of the current change.
 */
export function changedFingerprintPaths(
  reviewed: Record<string, string> | null,
  current: Record<string, string>,
): string[] {
  if (!reviewed) return Object.keys(current).sort();
  const names = new Set([...Object.keys(reviewed), ...Object.keys(current)]);
  return [...names].filter((name) => reviewed[name] !== current[name]).sort();
}
