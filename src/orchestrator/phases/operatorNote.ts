/** What marks the operator's words in a phase prompt, after the slash command and the path. */
export const OPERATOR_NOTE_LABEL = 'Note from the operator, who is retrying this phase:';

/**
 * A phase prompt with the note a retry carried. With no note the prompt is returned as it is, so
 * a phase that was not retried with one sends what it always sent.
 */
export function withOperatorNote(prompt: string, note?: string): string {
  const text = note?.trim();
  return text ? `${prompt}\n\n${OPERATOR_NOTE_LABEL} ${text}` : prompt;
}
