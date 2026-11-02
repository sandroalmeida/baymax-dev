import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { execGit } from '../catalog/git.js';
import { getWorkingTreeStatus } from '../catalog/cleanliness.js';
import { CATALOG_ROOT, refreshLastUpdated } from '../catalog/catalogRows.js';
import { assertRepositoryFileContained } from './repository.js';

const execFileAsync = promisify(execFile);

/**
 * A repository's own count-derivation script, as `commit-push-task` looks for it, and how to run
 * it. The first that exists is run.
 */
const RECOUNT_SCRIPTS: ReadonlyArray<readonly [string, string]> = [
  ['scripts/recount-tasks.py', 'python3'],
  ['scripts/recount-tasks.mjs', 'node'],
  ['scripts/recount-tasks.js', 'node'],
  ['scripts/recount-tasks.sh', 'sh'],
];

const RECOUNT_TIMEOUT_MS = 60_000;

/** A catalog page: an `index.html` under `docs/tasks/`, the only files a recount may change. */
export function isCatalogPage(file: string): boolean {
  const normalized = file.replaceAll('\\', '/');
  return (
    normalized.startsWith(`${CATALOG_ROOT.replaceAll('\\', '/')}/`) &&
    path.posix.basename(normalized) === 'index.html'
  );
}

async function dirtyPaths(repoRoot: string): Promise<Set<string>> {
  return new Set((await getWorkingTreeStatus(repoRoot)).dirtyFiles.map((file) => file.path));
}

/** Puts back files a recount changed that it had no business changing. */
async function restore(repoRoot: string, files: string[]): Promise<void> {
  for (const file of files) {
    try {
      await execGit(['checkout', 'HEAD', '--', file], { cwd: repoRoot });
    } catch {
      // Not tracked: the recount created it.
      await fs.rm(path.join(repoRoot, file), { force: true });
    }
  }
}

export interface CatalogTallyResult {
  /** Catalog pages, repository-relative, the refresh changed beyond what was already dirty. */
  changed: string[];
  warnings: string[];
}

/**
 * Brings the catalog's tallies and `Last updated` dates in line after a row's badge changed, as
 * `commit-push-task` does. With a `scripts/recount-tasks.*`, that script re-derives every tally
 * from the reports' own badges; only the catalog pages it changes are kept, anything else it
 * touches is put back. Without one, only the `Last updated` date of the hub and of `pages` is
 * refreshed, and a warning says the tallies were not recounted. Nothing here halts a run: a
 * failed refresh leaves the row's badge as set and is reported as a warning.
 */
export async function refreshCatalogTallies(
  repoRoot: string,
  pages: string[],
  date: string,
): Promise<CatalogTallyResult> {
  const warnings: string[] = [];
  let script: readonly [string, string] | undefined;
  for (const candidate of RECOUNT_SCRIPTS) {
    try {
      const stat = await fs.lstat(path.join(repoRoot, candidate[0]));
      if (stat.isFile()) {
        script = candidate;
        break;
      }
    } catch {
      // Not there: try the next.
    }
  }

  if (script) {
    const [relative, interpreter] = script;
    const before = await dirtyPaths(repoRoot);
    let failure: string | null = null;
    try {
      await assertRepositoryFileContained(repoRoot, path.join(repoRoot, relative));
      await execFileAsync(interpreter, [relative], {
        cwd: repoRoot,
        timeout: RECOUNT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const touched = [...(await dirtyPaths(repoRoot))].filter((file) => !before.has(file));
    const stray = touched.filter((file) => !isCatalogPage(file));
    if (stray.length > 0) {
      await restore(repoRoot, stray);
      warnings.push(`${relative} changed files outside the catalog, put back: ${stray.join(', ')}`);
    }
    if (failure) {
      const pagesTouched = touched.filter(isCatalogPage);
      await restore(repoRoot, pagesTouched);
      warnings.push(`${relative} failed, so the catalog tallies were not recounted: ${failure}`);
      return { changed: [], warnings };
    }
    return { changed: touched.filter(isCatalogPage), warnings };
  }

  const hub = path.join(repoRoot, CATALOG_ROOT, 'index.html');
  const changed: string[] = [];
  for (const page of [...new Set([hub, ...pages])]) {
    let content: string;
    try {
      content = await fs.readFile(page, 'utf8');
    } catch {
      continue;
    }
    const refreshed = refreshLastUpdated(content, date);
    if (refreshed === content) continue;
    await assertRepositoryFileContained(repoRoot, page);
    await fs.writeFile(page, refreshed, 'utf8');
    changed.push(path.relative(repoRoot, page).replaceAll(path.sep, '/'));
  }
  warnings.push(
    'No scripts/recount-tasks.* in the repository: the catalog tallies were not recounted, only the Last updated dates refreshed',
  );
  return { changed, warnings };
}
