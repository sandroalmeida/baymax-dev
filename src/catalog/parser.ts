import fs from 'node:fs/promises';
import path from 'node:path';
import { findGitRoot } from './git.js';
import type {
  CatalogHubMetadata,
  CatalogTaskEntry,
  MilestoneMetadata,
  ReportKind,
  TaskGroupMetadata,
  TaskStatus,
} from './types.js';

/**
 * Strips HTML tags and unescapes basic HTML entities.
 */
export function stripHtml(input: string): string {
  if (!input) return '';
  return input
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

/**
 * Parses Window Tide task catalog HTML (e.g. docs/tasks/index.html) into structured metadata.
 */
export function parseCatalogHub(
  htmlContent: string,
  hubPath = 'docs/tasks/index.html',
): CatalogHubMetadata {
  if (!htmlContent || typeof htmlContent !== 'string') {
    return {
      filePath: hubPath,
      title: '',
      companions: [],
      milestones: [],
      childCatalogs: [],
    };
  }

  // Extract catalog hub title
  let title = '';
  const titleMatch = htmlContent.match(/<title>([^<]+)<\/title>/i);
  if (titleMatch) {
    title = stripHtml(titleMatch[1]);
  } else {
    const h1Match = htmlContent.match(/<h1>([^<]+)<\/h1>/i);
    if (h1Match) {
      title = stripHtml(h1Match[1]);
    }
  }

  // Extract last updated date
  let lastUpdated: string | undefined;
  const updatedMatch = htmlContent.match(/Last updated:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
  if (updatedMatch) {
    lastUpdated = updatedMatch[1].trim();
  }

  // Extract owner
  let owner: string | undefined;
  const ownerMatch = htmlContent.match(/<b>Owner<\/b>\s*—\s*([^<\n]+)/i);
  if (ownerMatch) {
    owner = stripHtml(ownerMatch[1]);
  }

  // Extract report count summary
  let reportCountSummary: string | undefined;
  const reportsMatch = htmlContent.match(/<b>Reports<\/b>\s*—\s*([^<\n]+)/i);
  if (reportsMatch) {
    reportCountSummary = stripHtml(reportsMatch[1]);
  }

  // Extract catalog hub status
  let status: string | undefined;
  const statusMatch = htmlContent.match(
    /<b>Status<\/b>\s*<span class="badge[^"]*">([^<]+)<\/span>/i,
  );
  if (statusMatch) {
    status = stripHtml(statusMatch[1]);
  }

  // Extract companions
  const companions: string[] = [];
  const companionsMatch =
    htmlContent.match(/<span><b>Companions<\/b>\s*—\s*([\s\S]*?)<\/span>/i) ||
    htmlContent.match(/<b>Companions<\/b>\s*—\s*([\s\S]*?)(?:<\/span>|<\/div>|$)/i);
  if (companionsMatch) {
    const compBlock = companionsMatch[1];
    const compLinkRegex = /<a\s+[^>]*href="([^"]+)"[^>]*>/gi;
    let match: RegExpExecArray | null;
    while ((match = compLinkRegex.exec(compBlock)) !== null) {
      companions.push(match[1]);
    }
  }

  // Extract milestones
  const milestones: MilestoneMetadata[] = [];
  const childCatalogsSet = new Set<string>();

  // Match milestone sections: <section class="ms" id="..."> ... </section>
  const msSectionRegex =
    /<section\s+class="[^"]*\bms\b[^"]*"[^>]*id="([^"]+)"[^>]*>([\s\S]*?)(?:<\/section>|(?=<section\s+class="[^"]*\bms\b|$))/gi;
  let msMatch: RegExpExecArray | null;

  while ((msMatch = msSectionRegex.exec(htmlContent)) !== null) {
    const msId = msMatch[1];
    const msContent = msMatch[2];

    // Milestone title, weeks, status from <h2>
    let msTitle = msId;
    let msWeeks: string | undefined;
    let msStatus: string | undefined;

    const h2Match = msContent.match(/<h2>([\s\S]*?)(?:<\/h2>|(?=<div|<p|$))/i);
    if (h2Match) {
      const h2Inner = h2Match[1];
      const weeksMatch = h2Inner.match(/<span class="ms-weeks">([^<]+)<\/span>/i);
      if (weeksMatch) {
        msWeeks = stripHtml(weeksMatch[1]);
      }

      const statusBadgeMatch = h2Inner.match(/<span class="badge[^"]*">([^<]+)<\/span>/i);
      if (statusBadgeMatch) {
        msStatus = stripHtml(statusBadgeMatch[1]);
      }

      // Strip inner badges/weeks to isolate milestone title
      const cleanH2 = h2Inner
        .replace(/<span class="ms-weeks">[\s\S]*?<\/span>/gi, '')
        .replace(/<span class="badge[^"]*">[\s\S]*?<\/span>/gi, '');
      msTitle = stripHtml(cleanH2);
    }

    // Goal
    let msGoal: string | undefined;
    const goalMatch = msContent.match(/<p class="goal">\s*(?:<b>Goal:<\/b>)?\s*([\s\S]*?)<\/p>/i);
    if (goalMatch) {
      msGoal = stripHtml(goalMatch[1]);
    }

    // Check for child catalog link within milestone header or description
    let childCatalogHref: string | undefined;
    const childCatRegex = /<a\s+[^>]*href="([^"]+)"[^>]*>/gi;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = childCatRegex.exec(msContent)) !== null) {
      const href = linkMatch[1];
      const fullTag = linkMatch[0];
      const isChildCatalog =
        (href.endsWith('index.html') && !href.startsWith('..')) ||
        /child-catalog/i.test(fullTag) ||
        /(?:m\d+|milestone|catalog|ms-[a-z0-9_-]+)/i.test(href);
      if (isChildCatalog && !childCatalogHref) {
        childCatalogHref = href;
        childCatalogsSet.add(childCatalogHref);
        break;
      }
    }

    // Extract task groups inside milestone
    const groups: TaskGroupMetadata[] = [];
    const groupRegex = /<div class="group">([\s\S]*?)(?=<div class="group">|$)/gi;
    let groupMatch: RegExpExecArray | null;

    while ((groupMatch = groupRegex.exec(msContent)) !== null) {
      const groupContent = groupMatch[1];

      let groupId = '';
      let groupTitle = '';
      const h3Match = groupContent.match(/<h3\s+id="([^"]+)">([\s\S]*?)(?:<\/h3>|(?=<|$))/i);
      if (h3Match) {
        groupId = h3Match[1];
        groupTitle = stripHtml(h3Match[2]);
      }

      let groupDeps = '';
      const depsMatch = groupContent.match(/<p class="deps">([\s\S]*?)<\/p>/i);
      if (depsMatch) {
        groupDeps = stripHtml(depsMatch[1]);
      }

      // Extract tasks
      const tasks: CatalogTaskEntry[] = [];
      const taskLinkRegex =
        /<a class="task"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)(?:<\/a>|(?=<a class="task"|<\/li>|<\/ul>|<\/div>|<div class="group"|$))/gi;
      let taskMatch: RegExpExecArray | null;

      while ((taskMatch = taskLinkRegex.exec(groupContent)) !== null) {
        const href = taskMatch[1];
        const taskInner = taskMatch[2];

        let tid = '';
        const tidMatch = taskInner.match(/<span class="tid">([\s\S]*?)(?:<\/span>|(?=<|$))/i);
        if (tidMatch) {
          tid = stripHtml(tidMatch[1]);
        }

        let ttitle = '';
        const ttitleMatch = taskInner.match(/<span class="ttitle">([\s\S]*?)(?:<\/span>|(?=<|$))/i);
        if (ttitleMatch) {
          ttitle = stripHtml(ttitleMatch[1]);
        }

        let tstatus: TaskStatus = 'Open';
        const tstatusMatch = taskInner.match(
          /<span class="badge[^"]*tstatus[^"]*">([\s\S]*?)(?:<\/span>|(?=<|$))/i,
        );
        if (tstatusMatch) {
          tstatus = stripHtml(tstatusMatch[1]) as TaskStatus;
        }

        let ttype: ReportKind = 'task';
        const ttypeMatch = taskInner.match(/<span class="ttype">([\s\S]*?)(?:<\/span>|(?=<|$))/i);
        if (ttypeMatch) {
          ttype = stripHtml(ttypeMatch[1]).toLowerCase() as ReportKind;
        }

        const hubDir = path.dirname(hubPath);
        const resolvedPath = path.resolve(hubDir, href);

        tasks.push({
          id: tid,
          title: ttitle,
          status: tstatus,
          type: ttype,
          href,
          resolvedPath,
        });
      }

      if (groupId || groupTitle || tasks.length > 0) {
        groups.push({
          id: groupId,
          title: groupTitle,
          deps: groupDeps,
          tasks,
        });
      }
    }

    milestones.push({
      id: msId,
      title: msTitle,
      weeks: msWeeks,
      status: msStatus,
      goal: msGoal,
      childCatalogHref,
      groups,
    });
  }

  // Scan general content for any additional child catalog links (e.g. in TOC or companion links)
  const allCatalogLinksRegex =
    /href="([^"]*(?:m\d+|tasks|catalog|ms-[a-z0-9_-]+)\/[^"]*index\.html)"/gi;
  let catLinkMatch: RegExpExecArray | null;
  while ((catLinkMatch = allCatalogLinksRegex.exec(htmlContent)) !== null) {
    if (!catLinkMatch[1].startsWith('..')) {
      childCatalogsSet.add(catLinkMatch[1]);
    }
  }

  return {
    filePath: hubPath,
    title,
    lastUpdated,
    owner,
    reportCountSummary,
    status,
    companions,
    milestones,
    childCatalogs: Array.from(childCatalogsSet),
  };
}

/**
 * Discovers and parses the task catalog from disk.
 * Returns default empty metadata gracefully if the file is missing or unreadable.
 */
export async function discoverMilestones(catalogPath?: string): Promise<CatalogHubMetadata> {
  let targetPath = catalogPath;

  if (!targetPath) {
    try {
      const gitRoot = await findGitRoot();
      targetPath = path.join(gitRoot, 'docs', 'tasks', 'index.html');
    } catch {
      targetPath = path.resolve(process.cwd(), 'docs', 'tasks', 'index.html');
    }
  }

  try {
    const content = await fs.readFile(targetPath, 'utf-8');
    return parseCatalogHub(content, targetPath);
  } catch {
    return {
      filePath: targetPath,
      title: '',
      companions: [],
      milestones: [],
      childCatalogs: [],
    };
  }
}
