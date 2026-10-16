import fs from 'node:fs/promises';
import path from 'node:path';
import { getBadgeClassForStatus } from './mutator.js';
import type { TaskStatus } from './types.js';

/** Where a repository keeps its task catalog: a hub `index.html` and any per-milestone pages. */
export const CATALOG_ROOT = path.join('docs', 'tasks');

/** More pages than any catalog has; a walk that finds more stops instead of reading on. */
const MAX_CATALOG_PAGES = 500;

const TASK_ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const COMMENT = /<!--[\s\S]*?-->/g;
const ROW_STATUS =
  /(<span\s+(?:[^>]*?\s+)?class=["'])([^"']*\btstatus\b[^"']*)(["'][^>]*>)([^<]*)(<\/span>)/i;
const LAST_UPDATED = /(<b>\s*Last updated\s*<\/b>\s*(?:[-—–]|&mdash;)\s*)\d{4}-\d{2}-\d{2}/g;

/**
 * Every catalog page under `docs/tasks/`: each `index.html`, the hub first, the rest in path
 * order. Links are never followed, so a page reached through one is not read.
 */
export async function findCatalogPages(repoRoot: string): Promise<string[]> {
  const root = path.join(repoRoot, CATALOG_ROOT);
  const pages: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (pages.length >= MAX_CATALOG_PAGES) return;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name === 'index.html') pages.push(full);
    }
  };
  await walk(root);
  const hub = path.join(root, 'index.html');
  return [...pages.filter((page) => page === hub), ...pages.filter((page) => page !== hub)];
}

/** The local file a row's `href` names, resolved against its page; null for a URL or an anchor. */
function rowTarget(pageDirectory: string, href: string): string | null {
  const bare = href.split('#')[0]!.split('?')[0]!.trim();
  if (!bare || /^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith('/')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    return null;
  }
  return path.resolve(pageDirectory, decoded);
}

export interface CatalogRowUpdate {
  content: string;
  /** Whether the page has a row for the report, whatever its badge said. */
  found: boolean;
  changed: boolean;
}

/**
 * Sets the status badge of the `<a class="task">` row whose `href` names `reportPath`. The row is
 * matched by its link, not by its task ID, which a page may spell with an entity (`&middot;`).
 * A row inside an HTML comment (a template) is never matched.
 */
export function updateCatalogRowForReport(
  content: string,
  pageDirectory: string,
  reportPath: string,
  nextStatus: TaskStatus,
): CatalogRowUpdate {
  const comments: Array<[number, number]> = [];
  for (const match of content.matchAll(COMMENT)) {
    comments.push([match.index, match.index + match[0].length]);
  }
  const commented = (index: number) =>
    comments.some(([start, end]) => index >= start && index < end);
  const target = path.resolve(reportPath);
  let found = false;
  const updated = content.replace(
    TASK_ANCHOR,
    (anchor, attributes: string, inner: string, offset: number) => {
      if (commented(offset)) return anchor;
      if (!/\bclass=["'][^"']*\btask\b[^"']*["']/i.test(attributes)) return anchor;
      const href = /\bhref=["']([^"']+)["']/i.exec(attributes)?.[1];
      if (!href || rowTarget(pageDirectory, href) !== target) return anchor;
      found = true;
      const badge = getBadgeClassForStatus(nextStatus, true);
      return `<a${attributes}>${inner.replace(ROW_STATUS, `$1${badge}$3${nextStatus}$5`)}</a>`;
    },
  );
  return { content: updated, found, changed: updated !== content };
}

/** The page with each `Last updated — YYYY-MM-DD` set to `date`. */
export function refreshLastUpdated(content: string, date: string): string {
  return content.replace(LAST_UPDATED, `$1${date}`);
}
