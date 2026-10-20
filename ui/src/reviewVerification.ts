/** How a review verified the change, as Baymax records it (M9.3·2). */
export type VerificationLevel = 'live' | 'ci-only' | 'could-not-run';

const LABELS: Record<VerificationLevel, string> = {
  live: 'Live check',
  'ci-only': 'CI only',
  'could-not-run': 'Live check could not run',
};

export interface VerificationBadge {
  label: string;
  /** `badge--warn` for a pass without the live check, `badge--slate` otherwise. */
  className: string;
  /** A passed review that did not run the live check: the one worth a second look. */
  warning: boolean;
  title: string;
}

/**
 * The badge for a review's verification level, or null when none was recorded (a review from
 * before levels were kept, a human approval), which then shows as it always did. A passed review
 * at `ci-only` or `could-not-run` is a warning; a `live` pass, and any failed review, is not.
 */
export function verificationBadge(
  level: string | null | undefined,
  passed: boolean,
): VerificationBadge | null {
  if (!level) return null;
  const label = LABELS[level as VerificationLevel] ?? level;
  const warning = passed && level !== 'live';
  return {
    label,
    className: warning ? 'badge--warn' : 'badge--slate',
    warning,
    title: warning
      ? 'Passed without the live check: only the tests were run'
      : `Verified: ${label.toLowerCase()}`,
  };
}

/** Whether a review round's verdict is a pass. */
export function isPassedVerdict(verdict: string, isBlocker: boolean): boolean {
  return (
    !isBlocker && ['Promoted to QA', 'Approved -> QA', 'Approved', 'Shipped'].includes(verdict)
  );
}
