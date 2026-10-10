/** Efforts documented by the installed Antigravity CLI 1.3.1. */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function agyEffortProblem(effort: unknown): string | null {
  if (effort === undefined || effort === null) return null;
  return typeof effort === 'string' && (AGY_EFFORTS as readonly string[]).includes(effort)
    ? null
    : `Antigravity effort "${String(effort)}" is invalid (allowed: ${AGY_EFFORTS.join(', ')})`;
}

/** CLI 1.3.1 resumes the conversation but returned the preceding turn's schema object. */
export const AGY_REPLY_REASON =
  'Antigravity replies are unavailable: CLI 1.3.1 returned the previous turn’s structured outcome on continuation; a current-turn outcome cannot be guaranteed';
