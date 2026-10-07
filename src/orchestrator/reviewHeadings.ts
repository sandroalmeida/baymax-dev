/**
 * Review verdict headings as review-report writes them: `Review YYYY-MM-DD — confidence NN[ — verdict]`.
 * The same heading may be spelled with entities (`&mdash;`, `&rarr;`), inline markup, or a
 * different emphasis element, and a reviewer may head a later round `Re-review`, so every
 * consumer must read headings through this one parser.
 */
export interface ReviewVerdictHeading {
  /** Where the heading's element starts in the document it was read from. */
  index: number;
  /** Normalized heading text (tags stripped, entities decoded, dashes unified). */
  text: string;
  /** Parsed confidence, or undefined when the heading carries no parseable score. */
  confidence: number | undefined;
  /** True for `promoted to QA` / `Approved → QA` verdicts. */
  promotesToQa: boolean;
  /** True for a scored round that neither promotes, approves nor ships: a failed review round. */
  failed: boolean;
  /** True for the operator's `human approval — Approved → QA` verdict, which carries no score. */
  humanApproval: boolean;
}

const EMPHASIS_ELEMENT_REGEX = /<(b|strong|h[1-6])\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
const VERDICT_TEXT_REGEX = /^(?:Re-)?Review\s+\d{4}-\d{2}-\d{2}\b/i;

const ENTITIES: Record<string, string> = {
  mdash: '—',
  ndash: '—',
  rarr: '→',
  nbsp: ' ',
  amp: '&',
  middot: '·',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : entity;
    }
    return ENTITIES[body.toLowerCase()] ?? entity;
  });
}

function normalizeHeading(innerHtml: string): string {
  return decodeEntities(innerHtml.replace(/<[^>]*>/g, ''))
    .replace(/[–—]|\s--\s/g, (dash) => (dash.trim() === '--' ? ' — ' : '—'))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Verdict headings in document order; comments are ignored. */
export function extractReviewVerdictHeadings(html: string): ReviewVerdictHeading[] {
  // Blanked, not removed, so that a heading's index is its place in the document as given.
  const visible = html.replace(/<!--[\s\S]*?-->/g, (comment) => ' '.repeat(comment.length));
  const headings: ReviewVerdictHeading[] = [];
  for (const match of visible.matchAll(EMPHASIS_ELEMENT_REGEX)) {
    const text = normalizeHeading(match[2]);
    if (!VERDICT_TEXT_REGEX.test(text)) continue;
    const score = text.match(/confidence\s*:?\s*(\d+)\b/i)?.[1];
    const confidence = score === undefined ? undefined : Number(score);
    const promotesToQa = /(?:promoted to QA|approved\s*→\s*QA)\s*$/i.test(text);
    const passes = promotesToQa || /—\s*(?:approved|shipped)\b/i.test(text);
    headings.push({
      index: match.index,
      text,
      confidence,
      promotesToQa,
      failed: confidence !== undefined && !passes,
      humanApproval: promotesToQa && /—\s*human approval\s*—/i.test(text),
    });
  }
  return headings;
}
