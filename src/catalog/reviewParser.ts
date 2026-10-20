import fs from 'node:fs/promises';
import path from 'node:path';
import { stripHtml } from './parser.js';
import type {
  CriterionVerdict,
  ReviewComment,
  ReviewCriterion,
  ReviewCommentType,
  ReviewHistory,
  ReviewParserOptions,
  ReviewReply,
  ReviewRound,
  ReviewVerdict,
} from './types.js';

/** Template examples and retired markup do not belong to visible review history. */
export function withoutHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

/**
 * Extracts a complete <div>...</div> block from HTML starting at a specific index,
 * accurately handling arbitrary nested <div> structures by tracking opening and closing tags.
 */
export function extractDivBlock(
  html: string,
  startIndex: number,
): { content: string; endIndex: number } | null {
  let depth = 0;
  const divRegex = /<\/?div\b[^>]*>/gi;
  divRegex.lastIndex = startIndex;
  let match: RegExpExecArray | null;
  let startPos = -1;

  while ((match = divRegex.exec(html)) !== null) {
    const tag = match[0].toLowerCase();
    if (tag.startsWith('</div')) {
      depth--;
      if (depth === 0) {
        return {
          content: html.substring(startPos, divRegex.lastIndex),
          endIndex: divRegex.lastIndex,
        };
      }
    } else if (tag.startsWith('<div')) {
      if (depth === 0) {
        startPos = match.index;
      }
      depth++;
    }
  }
  return null;
}

/**
 * Parses review rounds from HTML callout blocks.
 */
export function extractReviewRounds(html: string): ReviewRound[] {
  html = withoutHtmlComments(html);
  const rounds: ReviewRound[] = [];
  const calloutRegex = /<div\s+class="callout\s+([^"]*)"[^>]*>/gi;
  let match: RegExpExecArray | null;

  while ((match = calloutRegex.exec(html)) !== null) {
    const calloutStart = match.index;
    const calloutClass = match[1];
    const block = extractDivBlock(html, calloutStart);
    if (!block) continue;

    const blockHtml = block.content;

    // Check if this callout represents a review round or review status
    const headingMatch =
      blockHtml.match(/<b>([\s\S]*?)<\/b>/i) ||
      blockHtml.match(/<h3>([\s\S]*?)<\/h3>/i) ||
      blockHtml.match(/<strong>([\s\S]*?)<\/strong>/i);

    if (!headingMatch) continue;
    const rawHeading = stripHtml(headingMatch[1]);

    // Must look like a review round, shipped callout, or review feedback callout
    const isReviewHeading =
      /Review\b/i.test(rawHeading) ||
      /Shipped\b/i.test(rawHeading) ||
      /Review feedback\b/i.test(rawHeading);

    if (!isReviewHeading) continue;

    // Extract Date (YYYY-MM-DD)
    let date: string | undefined;
    const dateMatch = rawHeading.match(/([0-9]{4}-[0-9]{2}-[0-9]{2})/);
    if (dateMatch) {
      date = dateMatch[1];
    }

    // Extract confidence (0-100)
    let confidence: number | undefined;
    const confMatch = rawHeading.match(/confidence\s*([0-9]{1,3})/i);
    if (confMatch) {
      confidence = parseInt(confMatch[1], 10);
    }

    // Determine verdict
    let verdict: ReviewVerdict = 'Other';
    const isBad = calloutClass.includes('callout--bad');
    const isWarn = calloutClass.includes('callout--warn');

    if (/changes requested/i.test(rawHeading) || isBad) {
      verdict = 'Changes requested';
    } else if (/shipped/i.test(rawHeading)) {
      verdict = 'Shipped';
    } else if (/promoted to QA|Approved\s*→\s*QA/i.test(rawHeading) || /\bQA\b/i.test(rawHeading)) {
      verdict = 'Promoted to QA';
    } else if (/approved/i.test(rawHeading)) {
      verdict = 'Approved';
    } else if (/addressed/i.test(rawHeading)) {
      verdict = 'Addressed';
    } else if (/needs human input/i.test(rawHeading) || isWarn) {
      verdict = 'Needs human input';
    } else if (calloutClass.includes('callout--good')) {
      verdict = 'Approved';
    }

    const isBlocker =
      verdict === 'Changes requested' || isBad || /changes requested/i.test(rawHeading);

    // Extract summary text beneath the heading
    let summary: string | undefined;
    const pMatch = blockHtml.match(/<p>([\s\S]*?)<\/p>/i);
    if (pMatch) {
      summary = stripHtml(pMatch[1]);
    } else {
      const ulMatch = blockHtml.match(/<ul>([\s\S]*?)<\/ul>/i);
      if (ulMatch) {
        summary = stripHtml(ulMatch[1]);
      }
    }

    const criteria = extractReviewCriteria(blockHtml);
    const unrequested = extractUnrequested(blockHtml);
    rounds.push({
      round: rounds.length + 1,
      date,
      confidence,
      verdict,
      rawHeading,
      summary,
      isBlocker,
      ...(criteria ? { criteria } : {}),
      ...(unrequested ? { unrequested } : {}),
    });
  }

  return rounds;
}

/** The inner HTML of the first `<ul>` with this class in a callout, or null when there is none. */
function listWithClass(blockHtml: string, className: string): string | null {
  const open = new RegExp(`<ul\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, 'i').exec(
    blockHtml,
  );
  if (!open) return null;
  const start = open.index + open[0].length;
  // Any case of the closing tag; a list left unclosed runs to the end of its callout, so none of
  // its items is lost (a lost `not-met` item would read as a pass).
  const close = /<\/ul\s*>/i.exec(blockHtml.slice(start));
  return close ? blockHtml.slice(start, start + close.index) : blockHtml.slice(start);
}

/** The items of a list, each as its whole `<li …>…</li>` element (the tag holds `data-verdict`). */
function listItems(listHtml: string): string[] {
  return [...listHtml.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)].map((item) => item[0]);
}

const CRITERION_VERDICTS: readonly CriterionVerdict[] = ['met', 'partly-met', 'not-met'];

/**
 * A round's verdict on each acceptance criterion (M9.4·1), from `ul.review-criteria` in its own
 * callout; null when the callout has none, as every round written before has not.
 */
export function extractReviewCriteria(blockHtml: string): ReviewCriterion[] | null {
  const list = listWithClass(blockHtml, 'review-criteria');
  if (list === null) return null;
  const items = listItems(list);
  // An item that cannot be read (no closing tag) is not a pass: it counts as not met.
  const opened = (list.match(/<li\b/gi) ?? []).length;
  const unread: ReviewCriterion[] = Array.from(
    { length: Math.max(0, opened - items.length) },
    () => ({
      text: '(a criterion the review wrote that could not be read)',
      verdict: 'not-met',
      evidence: '',
    }),
  );
  return items
    .map((item): ReviewCriterion => {
      // Only the item's own tag says the verdict, never text quoted inside it.
      const tag = /^<li\b[^>]*>/i.exec(item)?.[0] ?? '';
      const declared = /data-verdict="([^"]*)"/i.exec(tag)?.[1]?.trim().toLowerCase() ?? '';
      const text = /<span\b[^>]*class="[^"]*\bcriterion-text\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(
        item,
      );
      const evidence =
        /<span\b[^>]*class="[^"]*\bcriterion-evidence\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(item);
      return {
        text: stripHtml(text ? text[1]! : item),
        // An unreadable verdict is not a pass.
        verdict: CRITERION_VERDICTS.includes(declared as CriterionVerdict)
          ? (declared as CriterionVerdict)
          : 'not-met',
        evidence: evidence ? stripHtml(evidence[1]!) : '',
      };
    })
    .concat(unread);
}

/** Work the report did not ask for, from `ul.review-unrequested`; null when the callout has none. */
export function extractUnrequested(blockHtml: string): string[] | null {
  const list = listWithClass(blockHtml, 'review-unrequested');
  if (list === null) return null;
  return listItems(list)
    .map((item) => stripHtml(item))
    .filter(Boolean);
}

/**
 * Parses individual review notes (inline code comments, nit, blocker, praise, findings) from HTML.
 */
export function extractReviewComments(html: string): ReviewComment[] {
  html = withoutHtmlComments(html);
  const comments: ReviewComment[] = [];
  const noteRegex = /<div\s+class="[^"]*\breview-note\b[^"]*"[^>]*>/gi;
  let match: RegExpExecArray | null;

  while ((match = noteRegex.exec(html)) !== null) {
    const noteStart = match.index;
    const block = extractDivBlock(html, noteStart);
    if (!block) continue;

    const blockHtml = block.content;

    // Extract classes
    const classMatch = blockHtml.match(/^<div\s+class="([^"]*)"/i);
    const classes = classMatch ? classMatch[1] : '';

    // Extract author & location from .rn-head
    let author = 'Review';
    let location: string | undefined;

    const headMatch = blockHtml.match(/<div\s+class="rn-head">([\s\S]*?)<\/div>/i);
    if (headMatch) {
      const headHtml = headMatch[1];
      const authorMatch = headHtml.match(/<span class="rn-author">([^<]+)<\/span>/i);
      if (authorMatch) {
        author = stripHtml(authorMatch[1]);
      }

      const locMatch = headHtml.match(/<span class="rn-loc">([^<]+)<\/span>/i);
      if (locMatch) {
        location = stripHtml(locMatch[1]);
      }
    }

    // Parse file & line if location is given
    let file: string | undefined;
    let line: number | undefined;

    if (location && location.toLowerCase() !== 'general') {
      const fileLineMatch = location.match(/^(.+?):([0-9]+)$/);
      if (fileLineMatch) {
        file = fileLineMatch[1].trim();
        line = parseInt(fileLineMatch[2], 10);
      } else {
        file = location.trim();
      }
    }

    // Parse reply if present
    let reply: ReviewReply | undefined;
    const replyRegex = /<div\s+class="[^"]*\brn-reply\b[^"]*"[^>]*>/i;
    const replyMatch = blockHtml.match(replyRegex);

    let mainContentHtml = blockHtml;

    if (replyMatch && replyMatch.index !== undefined) {
      const replyDiv = extractDivBlock(blockHtml, replyMatch.index);
      if (replyDiv) {
        const replyHtml = replyDiv.content;
        let replyAuthor = 'Author';
        const raMatch = replyHtml.match(/<span class="rn-author">([^<]+)<\/span>/i);
        if (raMatch) {
          replyAuthor = stripHtml(raMatch[1]);
        }

        const rpMatch = replyHtml.match(/<p>([\s\S]*?)<\/p>/i);
        const replyContent = rpMatch ? stripHtml(rpMatch[1]) : '';

        reply = {
          author: replyAuthor,
          content: replyContent,
        };

        // Strip reply portion from main content parsing
        mainContentHtml = blockHtml.substring(0, replyMatch.index);
      }
    }

    // Extract main comment content
    let content: string;
    const paragraphs = mainContentHtml.match(/<p>([\s\S]*?)<\/p>/gi);
    if (paragraphs && paragraphs.length > 0) {
      content = paragraphs.map((p) => stripHtml(p)).join('\n\n');
    } else {
      // Fallback: strip head div and extract text
      const withoutHead = mainContentHtml.replace(/<div\s+class="rn-head">[\s\S]*?<\/div>/i, '');
      content = stripHtml(withoutHead);
    }

    // Determine resolved status
    const resolved =
      classes.includes('review-note--resolved') || reply !== undefined || /resolved/i.test(classes);

    // Determine comment type
    let type: ReviewCommentType = 'comment';
    if (classes.includes('review-note--blocker')) {
      type = 'blocker';
    } else if (classes.includes('review-note--nit')) {
      type = 'nit';
    } else if (classes.includes('review-note--praise')) {
      type = 'praise';
    } else if (classes.includes('review-note--resolved')) {
      type = 'resolved';
    } else if (/FINDING:/i.test(content)) {
      type = 'finding';
    }

    // Extract finding tag if present
    let findingTag: string | undefined;
    const tagMatch = content.match(/\[(SAME-CLASS|ADJACENT|COSMETIC)\]/i);
    if (tagMatch) {
      findingTag = tagMatch[1].toUpperCase();
    }

    comments.push({
      type,
      author,
      location,
      file,
      line,
      content,
      reply,
      resolved,
      findingTag,
    });
  }

  return comments;
}

/**
 * Parses complete review history from an HTML string (PR writeup or task report).
 */
export function parseReviewHistoryFromHtml(htmlContent: string): ReviewHistory {
  if (!htmlContent || typeof htmlContent !== 'string') {
    return {
      rounds: [],
      totalRounds: 0,
      failedRounds: 0,
      isApproved: false,
      comments: [],
      inlineComments: [],
      generalComments: [],
    };
  }

  const rounds = extractReviewRounds(htmlContent);
  const comments = extractReviewComments(htmlContent);

  const inlineComments: ReviewComment[] = [];
  const generalComments: ReviewComment[] = [];

  for (const c of comments) {
    if (c.file && c.file.toLowerCase() !== 'general') {
      inlineComments.push(c);
    } else {
      generalComments.push(c);
    }
  }

  const failedRounds = rounds.filter((r) => r.isBlocker).length;

  // Current documents prepend review entries. Dates also support older, oldest-first
  // documents; stable same-date ties retain source order. Undated lifecycle entries
  // belong to the first dated group, or source order when the whole history is undated.
  const fallbackDate = rounds.find((round) => round.date)?.date ?? '';
  const newestFirst = [...rounds].sort((a, b) =>
    (b.date ?? fallbackDate).localeCompare(a.date ?? fallbackDate),
  );
  const latestConfidence = newestFirst.find((round) => round.confidence !== undefined)?.confidence;
  const latestVerdict = newestFirst[0]?.verdict;

  const isApproved =
    latestVerdict === 'Approved' ||
    latestVerdict === 'Promoted to QA' ||
    latestVerdict === 'Shipped';

  return {
    rounds,
    totalRounds: rounds.length,
    failedRounds,
    latestConfidence,
    latestVerdict,
    isApproved,
    comments,
    inlineComments,
    generalComments,
  };
}

/**
 * Parses review history from a PR writeup document.
 */
export function parseReviewHistoryFromPrWriteup(writeupHtml: string): ReviewHistory {
  return parseReviewHistoryFromHtml(writeupHtml);
}

/**
 * Parses review history from a Window Tide task document HTML.
 */
export function parseReviewHistoryFromTaskDocument(taskHtml: string): ReviewHistory {
  return parseReviewHistoryFromHtml(taskHtml);
}

/**
 * Discovers and parses review history for a task document.
 * If given a file path, automatically discovers companion PR writeup if linked,
 * reading zero-cache from disk, and falls back to embedded review callouts in the task document.
 */
export async function parseTaskReviewHistory(
  taskFilePathOrContent: string,
  options?: ReviewParserOptions,
): Promise<ReviewHistory> {
  if (!taskFilePathOrContent || typeof taskFilePathOrContent !== 'string') {
    return parseReviewHistoryFromHtml('');
  }

  // Check if argument is an existing HTML file path
  let content = taskFilePathOrContent;
  let filePath = options?.filePath;

  if (
    taskFilePathOrContent.endsWith('.html') &&
    !taskFilePathOrContent.includes('<') &&
    !taskFilePathOrContent.includes('\n')
  ) {
    try {
      filePath = path.resolve(taskFilePathOrContent);
      content = await fs.readFile(filePath, 'utf-8');
    } catch {
      // Not a readable file path on disk, treat as raw HTML
    }
  }

  content = withoutHtmlComments(content);

  // If a file was read and has companion link to PR writeup, attempt companion writeup parsing
  if (filePath || options?.writeupFilePath) {
    let companionHref: string | undefined;

    if (options?.writeupFilePath) {
      companionHref = options.writeupFilePath;
    } else if (filePath) {
      const compMatch =
        content.match(/<span><b>Companions<\/b>\s*—\s*([\s\S]*?)<\/span>/i) ||
        content.match(/<b>Companions<\/b>\s*—\s*([\s\S]*?)(?:<\/span>|<\/div>|$)/i);

      if (compMatch) {
        const linkMatch = compMatch[1].match(/href="([^"]+)"/i);
        if (linkMatch) {
          companionHref = linkMatch[1];
        }
      }

      if (!companionHref) {
        const writeupMatch =
          content.match(/<b>PR writeup:?<\/b>\s*<a\s+[^>]*href="([^"]+)"/i) ||
          content.match(/<a\s+[^>]*href="([^"]*pr-writeup[^"]*)"/i);
        if (writeupMatch) {
          companionHref = writeupMatch[1];
        }
      }
    }

    if (companionHref) {
      const baseDir = filePath ? path.dirname(filePath) : process.cwd();
      const companionPath = path.isAbsolute(companionHref)
        ? companionHref
        : path.resolve(baseDir, companionHref);
      try {
        const companionContent = await fs.readFile(companionPath, 'utf-8');
        const companionHistory = parseReviewHistoryFromPrWriteup(companionContent);

        // If companion has rounds or comments, return its rich history
        if (companionHistory.totalRounds > 0 || companionHistory.comments.length > 0) {
          return companionHistory;
        }
      } catch {
        // Companion writeup file could not be read, fallback to task document
      }
    }
  }

  return parseReviewHistoryFromHtml(content);
}
