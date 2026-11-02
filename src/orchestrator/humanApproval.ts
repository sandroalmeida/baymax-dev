import { updateStatusBadge } from '../catalog/mutator.js';
import { extractReviewVerdictHeadings } from './reviewHeadings.js';
import type { HaltReason } from './types.js';

/**
 * Halts an operator may approve past: the work is finished, and only the review outcome stands
 * between it and the commit. At an environment limit that outcome is a check the review could not
 * run, and the approval is the operator's waiver of it. Any other halt has no finished work to
 * approve.
 */
export const HUMAN_APPROVABLE_HALT_REASONS: readonly HaltReason[] = [
  'REWORK_CAP_EXCEEDED',
  'REVIEW_GATE_FAILED',
  'MISSING_CONFIDENCE_SCORE',
  'INVALID_CONFIDENCE_SCORE',
  'REVIEWED_CHANGE_DIFFERS',
  'ENVIRONMENT_LIMIT',
];

export function isHumanApprovableHalt(reason: string | undefined): boolean {
  return HUMAN_APPROVABLE_HALT_REASONS.includes(reason as HaltReason);
}

export interface HumanApprovalInput {
  /** The operator's reason for approving; required. */
  note: string;
  /** YYYY-MM-DD. */
  date: string;
  /** The halt being overridden, quoted in the callout for audit. */
  haltMessage?: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** The verdict heading the review gate reads as an operator approval. */
export function humanApprovalHeading(date: string): string {
  return `Review ${date} — human approval — Approved → QA`;
}

function approvalCallout(input: HumanApprovalInput): string {
  const overrides = input.haltMessage
    ? `\n    <p>Overrides: ${escapeHtml(input.haltMessage)}</p>`
    : '';
  return (
    `  <div class="callout callout--good">\n` +
    `    <b>${escapeHtml(humanApprovalHeading(input.date))}</b>\n` +
    `    <p>Approved as is by the operator through the halt controls. ${escapeHtml(input.note)}</p>` +
    `${overrides}\n` +
    `  </div>`
  );
}

function insertAfter(content: string, anchor: RegExp, block: string): string | null {
  const match = anchor.exec(content);
  if (!match) return null;
  const end = match.index + match[0].length;
  return `${content.slice(0, end)}\n\n${block}${content.slice(end)}`;
}

/**
 * Records an operator approval in a report: the Status badge becomes `QA` and the approval
 * verdict is injected above every earlier verdict, where the review gate reads the newest one.
 */
export function applyHumanApproval(content: string, input: HumanApprovalInput): string {
  const updated = updateStatusBadge(content, 'QA');
  const block = approvalCallout(input);
  // Above the newest existing verdict's callout when there is one, wherever the report keeps it.
  // Read through the one heading parser, so the approval lands above whatever the gate reads.
  const verdict = extractReviewVerdictHeadings(updated)[0];
  const callout = verdict ? updated.lastIndexOf('<div', verdict.index) : -1;
  if (callout >= 0) {
    const lineStart = updated.lastIndexOf('\n', callout) + 1;
    const at = updated.slice(lineStart, callout).trim() === '' ? lineStart : callout;
    return `${updated.slice(0, at)}${block}\n\n${updated.slice(at)}`;
  }
  const afterHeader = insertAfter(updated, /<\/header>/i, block);
  if (afterHeader) return afterHeader;
  const anchor = updated.search(/\s*<h2\b/);
  if (anchor >= 0) return `${updated.slice(0, anchor)}\n\n${block}${updated.slice(anchor)}`;
  throw new Error('Report has no header or section to record the approval under');
}

/**
 * Records the same approval at the top of a PR writeup's Review section, so the review history
 * shows it. Returns the content unchanged when the writeup has no Review section.
 */
export function applyHumanApprovalToWriteup(content: string, input: HumanApprovalInput): string {
  return insertAfter(content, /<h2[^>]*>\s*Review\s*<\/h2>/i, approvalCallout(input)) ?? content;
}
