/** What marks the reference repositories in a phase prompt or reply, after any operator note. */
export const REFERENCE_REPOSITORIES_LABEL =
  'Owner-approved read-only reference repositories for this run (inputs only, never the target repository):';

/**
 * A phase prompt (or reply) that names the project's reference repositories, which the skills'
 * repository boundary guard lets the agent read and never write. With none, the prompt is
 * returned as it is, so a project without references sends what it always sent.
 *
 * Whether the harness can reach them is the adapter's part: Claude gets read rules and write
 * denials (`claudeReferenceSettings`), Codex's read-only and workspace-write sandboxes already read
 * outside the project and write only inside it; Antigravity and OpenCode get nothing extra.
 */
export function withReferenceRepositories(
  prompt: string,
  referenceRepositories?: readonly string[],
): string {
  if (!referenceRepositories || referenceRepositories.length === 0) return prompt;
  return [
    prompt,
    '',
    REFERENCE_REPOSITORIES_LABEL,
    ...referenceRepositories.map((reference) => `- ${reference}`),
    'Read them by absolute path. Never edit, create, delete or commit anything in them, and never change a report or status there.',
  ].join('\n');
}
