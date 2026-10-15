import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CatalogDiscoveryIssue,
  CatalogHubMetadata,
  CatalogParser,
  CatalogTaskEntry,
  DiscoveredTaskCatalog,
  MilestoneMetadata,
  ReportKind,
  TaskDocumentMetadata,
  TaskGroupMetadata,
  TaskStatus,
} from './types.js';

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '—',
  ndash: '–',
  nbsp: ' ',
  middot: '·',
  hellip: '…',
  rarr: '→',
  larr: '←',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

/**
 * Strips HTML tags and unescapes named and numeric HTML entities in one pass, so `&amp;lt;`
 * reads as `&lt;`. An entity it does not know is left as written.
 */
export function stripHtml(input: string): string {
  if (!input) return '';
  return input
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, body: string) => {
      if (body[0] === '#') {
        const code =
          body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : entity;
      }
      return ENTITIES[body] ?? entity;
    })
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
 * The caller supplies the catalog path for the configured repository.
 * Returns empty metadata gracefully if the file is missing or unreadable.
 */
export async function discoverMilestones(catalogPath: string): Promise<CatalogHubMetadata> {
  try {
    const content = await fs.readFile(catalogPath, 'utf-8');
    return parseCatalogHub(content, catalogPath);
  } catch {
    return {
      filePath: catalogPath,
      title: '',
      companions: [],
      milestones: [],
      childCatalogs: [],
    };
  }
}

/** Report files are recognised by name alone: task-*.html, bug-*.html, feature-*.html. */
const TASK_FILE_PATTERN = /^(?:task|bug|feature)-.*\.html$/i;

/** Label and ID of the bucket holding task files that sit directly in docs/tasks. */
export const UNGROUPED_ID = 'ungrouped';
const UNGROUPED_TITLE = 'Ungrouped';

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** Strips a leading '#' and lowercases, so '#184' and '184' count as the same task ID. */
function normalizeTaskId(id: string): string {
  return id.replace(/^#/, '').trim().toLowerCase();
}

/**
 * Lists task file paths relative to tasksDir, with '/' separators, in natural order. Symlinks are
 * not followed; a subdirectory that cannot be read is reported as an issue and skipped.
 */
async function listTaskFiles(
  tasksDir: string,
  warnings: CatalogDiscoveryIssue[],
): Promise<string[]> {
  const found: string[] = [];
  const walk = async (relativeDir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(path.join(tasksDir, relativeDir), { withFileTypes: true });
    } catch (err) {
      if (!relativeDir) throw err;
      warnings.push({
        kind: 'unreadable',
        files: [relativeDir],
        message: `Could not read ${relativeDir}: ${(err as Error).message}`,
      });
      return;
    }
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(relative);
      } else if (entry.isFile() && TASK_FILE_PATTERN.test(entry.name)) {
        found.push(relative);
      }
    }
  };
  await walk('');
  return found.sort(naturalCompare);
}

/**
 * Discovers the task catalog from the folder structure under tasksDir, independent of any
 * index.html. The first folder below tasksDir is the milestone and the remaining folder path is
 * the group; files directly in tasksDir go to an "Ungrouped" bucket, and files directly in a
 * milestone folder form a group named after that folder. Each file's ID, title, kind and status
 * come from the file itself. Throws only when tasksDir itself cannot be read.
 */
export async function discoverTaskCatalog(tasksDir: string): Promise<DiscoveredTaskCatalog> {
  const warnings: CatalogDiscoveryIssue[] = [];
  const files = await listTaskFiles(tasksDir, warnings);
  const filesById = new Map<string, { id: string; files: string[] }>();

  const milestones = new Map<string, Map<string, CatalogTaskEntry[]>>();
  for (const href of files) {
    const resolvedPath = path.join(tasksDir, ...href.split('/'));
    let document: TaskDocumentMetadata;
    try {
      document = parseTaskDocument(await fs.readFile(resolvedPath, 'utf-8'), resolvedPath);
    } catch (err) {
      warnings.push({
        kind: 'unreadable',
        files: [href],
        message: `Could not read ${href}: ${(err as Error).message}`,
      });
      continue;
    }
    if (!document.id || !document.title) {
      const missing = document.id ? 'title' : 'ID';
      warnings.push({
        kind: document.id ? 'missing-title' : 'missing-id',
        files: [href],
        message: `Skipped ${href}: missing ${missing} in the report header`,
      });
      continue;
    }
    const id = document.id.replace(/^#/, '');
    const sameId = filesById.get(normalizeTaskId(id)) ?? { id, files: [] };
    sameId.files.push(href);
    filesById.set(normalizeTaskId(id), sameId);

    const folders = href.split('/').slice(0, -1);
    const milestoneId = folders[0] ?? UNGROUPED_ID;
    const groupId = folders.length > 0 ? folders.join('/') : UNGROUPED_ID;
    const groups = milestones.get(milestoneId) ?? new Map<string, CatalogTaskEntry[]>();
    milestones.set(milestoneId, groups);
    const tasks = groups.get(groupId) ?? [];
    groups.set(groupId, tasks);
    tasks.push({
      id,
      title: document.title,
      status: document.status,
      type: document.kind,
      href,
      resolvedPath,
    });
  }

  // Tasks that share an ID stay listed; the drawer tells the user they collide.
  for (const { id, files: shared } of filesById.values()) {
    if (shared.length < 2) continue;
    warnings.push({
      kind: 'duplicate-id',
      id,
      files: shared,
      message: `Duplicate ID ${id} in ${shared.length} files: ${shared.join(', ')}`,
    });
  }

  const titleFor = (id: string): string =>
    id === UNGROUPED_ID ? UNGROUPED_TITLE : (id.split('/').pop() ?? id);
  return {
    tasksDir,
    warnings,
    milestones: [...milestones.entries()]
      .sort(([a], [b]) => naturalCompare(a, b))
      .map(([id, groups]) => ({
        id,
        title: titleFor(id),
        groups: [...groups.entries()]
          .sort(([a], [b]) => naturalCompare(a, b))
          .map(([groupId, tasks]) => ({
            id: groupId,
            title: titleFor(groupId),
            deps: '',
            tasks: tasks.sort((a, b) => naturalCompare(a.href, b.href)),
          })),
      })),
  };
}

/**
 * Parses a Window Tide task, feature, or bug document HTML string into TaskDocumentMetadata.
 */
export function parseTaskDocument(htmlContent: string, filePath = ''): TaskDocumentMetadata {
  if (!htmlContent || typeof htmlContent !== 'string') {
    return {
      id: '',
      title: '',
      status: 'Open',
      kind: 'task',
      assignees: [],
      labels: [],
      companionLinks: [],
      filePath,
    };
  }

  // Kind from eyebrow or fallback to filename
  let kind: ReportKind = 'task';
  const eyebrowMatch = htmlContent.match(/<div class="eyebrow">([\s\S]*?)<\/div>/i);
  if (eyebrowMatch) {
    const rawEyebrow = stripHtml(eyebrowMatch[1]).toLowerCase();
    if (rawEyebrow.includes('bug')) {
      kind = 'bug';
    } else if (rawEyebrow.includes('feature')) {
      kind = 'feature';
    } else {
      kind = 'task';
    }
  } else if (filePath) {
    const base = path.basename(filePath).toLowerCase();
    if (base.startsWith('bug-')) {
      kind = 'bug';
    } else if (base.startsWith('feature-')) {
      kind = 'feature';
    }
  }

  // Title from <h1> or <title>
  let title = '';
  const h1Match = htmlContent.match(/<h1>([\s\S]*?)<\/h1>/i);
  if (h1Match) {
    title = stripHtml(h1Match[1]);
  } else {
    const titleMatch = htmlContent.match(/<title>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      const rawTitle = stripHtml(titleMatch[1]);
      const dashIdx = rawTitle.indexOf('—');
      title = dashIdx !== -1 ? rawTitle.substring(dashIdx + 1).trim() : rawTitle;
    }
  }

  // ID from meta-row, plain or wrapped in markup: <b>ID</b> — #12, <code>M1·2</code>,
  // or <a href="…"><code>#12</code></a>
  let id = '';
  const idMatch =
    htmlContent.match(/<b>ID<\/b>\s*—\s*([\s\S]*?)<\/span>/i) ||
    htmlContent.match(/<b>ID<\/b>\s*—\s*([^<\n]+)/i);
  if (idMatch) {
    id = stripHtml(idMatch[1]);
  }

  // Status from meta-row
  let status: TaskStatus = 'Open';
  const statusMatch = htmlContent.match(
    /<b>Status<\/b>\s*<span class="badge[^"]*">([\s\S]*?)<\/span>/i,
  );
  if (statusMatch) {
    status = stripHtml(statusMatch[1]) as TaskStatus;
  }

  // Type: <span><b>Type</b>\s*(?:—|<span class="badge[^"]*">)([^<]+)
  let type: string | undefined;
  const typeMatch =
    htmlContent.match(/<b>Type<\/b>\s*<span class="badge[^"]*">([\s\S]*?)<\/span>/i) ||
    htmlContent.match(/<b>Type<\/b>\s*—\s*([^<\n]+)/i);
  if (typeMatch) {
    type = stripHtml(typeMatch[1]);
  }

  // Effort: <span><b>Effort</b>\s*(?:—|<span class="badge[^"]*">)([^<]+)
  let effort: string | undefined;
  const effortMatch =
    htmlContent.match(/<b>Effort<\/b>\s*<span class="badge[^"]*">([\s\S]*?)<\/span>/i) ||
    htmlContent.match(/<b>Effort<\/b>\s*—\s*([^<\n]+)/i);
  if (effortMatch) {
    effort = stripHtml(effortMatch[1]);
  }

  // Severity: <span><b>Severity</b>\s*(?:—|<span class="badge[^"]*">)([^<]+)
  let severity: string | undefined;
  const severityMatch =
    htmlContent.match(/<b>Severity<\/b>\s*<span class="badge[^"]*">([\s\S]*?)<\/span>/i) ||
    htmlContent.match(/<b>Severity<\/b>\s*—\s*([^<\n]+)/i);
  if (severityMatch) {
    severity = stripHtml(severityMatch[1]);
  }

  // Priority: <span><b>Priority</b>\s*(?:—|<span class="badge[^"]*">)([^<]+)
  let priority: string | undefined;
  const priorityMatch =
    htmlContent.match(/<b>Priority<\/b>\s*<span class="badge[^"]*">([\s\S]*?)<\/span>/i) ||
    htmlContent.match(/<b>Priority<\/b>\s*—\s*([^<\n]+)/i);
  if (priorityMatch) {
    priority = stripHtml(priorityMatch[1]);
  }

  // Assignees: <span><b>Assignees</b>\s*—\s*([^<\n]+)
  const assignees: string[] = [];
  const assigneesMatch = htmlContent.match(/<b>Assignees<\/b>\s*—\s*([^<\n]+)/i);
  if (assigneesMatch) {
    const rawAssignees = stripHtml(assigneesMatch[1]);
    rawAssignees
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((a) => assignees.push(a));
  }

  // Labels: <span><b>Labels</b>\s*—\s*([\s\S]*?)<\/span>
  const labels: string[] = [];
  const labelsMatch = htmlContent.match(/<b>Labels<\/b>\s*—\s*([\s\S]*?)<\/span>/i);
  if (labelsMatch) {
    const codeRegex = /<code>([^<]+)<\/code>/gi;
    let codeMatch: RegExpExecArray | null;
    while ((codeMatch = codeRegex.exec(labelsMatch[1])) !== null) {
      labels.push(stripHtml(codeMatch[1]));
    }
    if (labels.length === 0) {
      const fallback = stripHtml(labelsMatch[1]);
      if (fallback) {
        fallback
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((l) => labels.push(l));
      }
    }
  }

  // Companion links & PR writeup links
  const companionLinksSet = new Set<string>();
  const compSpansMatch =
    htmlContent.match(/<span><b>Companions?<\/b>\s*—\s*([\s\S]*?)<\/span>/i) ||
    htmlContent.match(/<b>Companions?<\/b>\s*—\s*([\s\S]*?)(?:<\/span>|<\/div>|$)/i);
  if (compSpansMatch) {
    const linkRegex = /<a\s+[^>]*href="([^"]+)"[^>]*>/gi;
    let lMatch: RegExpExecArray | null;
    while ((lMatch = linkRegex.exec(compSpansMatch[1])) !== null) {
      companionLinksSet.add(lMatch[1]);
    }
  }

  // Check PR writeup link callouts
  const prCalloutMatch = htmlContent.match(
    /<b>PR writeup<\/b>\s*—\s*see\s*<a\s+[^>]*href="([^"]+)"[^>]*>/i,
  );
  if (prCalloutMatch) {
    companionLinksSet.add(prCalloutMatch[1]);
  }

  // Summary: <h2>Summary</h2>\s*<p>([\s\S]*?)</p>
  let summary: string | undefined;
  const summaryMatch = htmlContent.match(/<h2>Summary<\/h2>[\s\S]*?<p>([\s\S]*?)<\/p>/i);
  if (summaryMatch) {
    summary = stripHtml(summaryMatch[1]);
  }

  return {
    id,
    title,
    status,
    kind,
    type,
    effort,
    severity,
    priority,
    assignees,
    labels,
    summary,
    companionLinks: Array.from(companionLinksSet),
    filePath,
  };
}

/**
 * Reads and parses a task document from disk without in-memory caching.
 * Returns safe fallback default metadata if missing or invalid.
 */
export async function readTaskDocument(filePath: string): Promise<TaskDocumentMetadata> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return parseTaskDocument(content, filePath);
  } catch {
    return {
      id: '',
      title: '',
      status: 'Open',
      kind: 'task',
      assignees: [],
      labels: [],
      companionLinks: [],
      filePath,
    };
  }
}

/**
 * Default CatalogParser implementation providing parseTaskDocument and parseCatalogHub.
 */
export const defaultCatalogParser: CatalogParser = {
  parseTaskDocument,
  parseCatalogHub,
};
