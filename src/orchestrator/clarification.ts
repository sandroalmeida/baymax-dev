import { updateStatusBadge } from '../catalog/mutator.js';
import { extractClarificationQuestions } from './stateMachine.js';

const CLARIFY_MARKER_REGEX = /<!--(\s*)CLARIFY/gi;
const NEEDS_HUMAN_INPUT_TEXT_REGEX =
  /(<div class="callout[^"]*">(?:(?!<\/div>)[\s\S])*?)Needs human input/gi;
const STATUS_TEXT_REGEX =
  /<span>\s*<b>Status<\/b>\s*<span class="badge[^"]*">\s*([^<]+?)\s*<\/span>\s*<\/span>/i;

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Writes an operator's answers into a report that halted for clarification, then clears the
 * blockers the state machine halts on, keeping them readable for audit:
 * - `<!-- CLARIFY …-->` becomes `<!-- ANSWERED CLARIFY …-->`;
 * - a "Needs human input" callout title becomes "Human input provided <date>";
 * - a `Needs clarification` Status becomes `Open`, so refine runs again with the answers.
 */
export function applyClarification(content: string, answers: string[], date: string): string {
  const questions = extractClarificationQuestions(content);
  const items = answers
    .map((answer, index) => {
      const question = questions[index];
      const asked = question ? `<b>${escapeHtml(question)}</b><br />` : '';
      return `    <li>${asked}${escapeHtml(answer)}</li>`;
    })
    .join('\n');
  const section =
    `  <h2>Clarification</h2>\n` +
    `  <p>Answered ${escapeHtml(date)} by the operator through the halt controls.</p>\n` +
    `  <ol>\n${items}\n  </ol>\n\n`;

  let updated = content
    .replace(CLARIFY_MARKER_REGEX, '<!--$1ANSWERED CLARIFY')
    .replace(NEEDS_HUMAN_INPUT_TEXT_REGEX, `$1Human input provided ${date}`);

  const status = updated.match(STATUS_TEXT_REGEX)?.[1];
  if (status?.toLowerCase() === 'needs clarification') {
    updated = updateStatusBadge(updated, 'Open');
  }

  const anchor = updated.search(/\s*<h2>/);
  if (anchor >= 0) {
    return `${updated.slice(0, anchor)}\n\n${section.trimEnd()}${updated.slice(anchor)}`;
  }
  const mainEnd = updated.lastIndexOf('</main>');
  return mainEnd >= 0
    ? `${updated.slice(0, mainEnd)}${section}${updated.slice(mainEnd)}`
    : `${updated}\n${section}`;
}

/**
 * What a refine session is told when its questions were answered through the halt controls: each
 * question with its answer, and where the answers now are. An answer to a halt that listed no
 * question stands alone.
 */
export function buildClarificationMessage(questions: string[], answers: string[]): string {
  const items = answers.map((answer, index) => {
    const question = questions[index];
    return question ? `${index + 1}. ${question}\n   Answer: ${answer}` : `${index + 1}. ${answer}`;
  });
  return [
    'The owner answered your questions. The answers are also written into the report, in its Clarification section.',
    items.join('\n'),
    'Go on with the refinement, using these answers.',
  ].join('\n\n');
}
