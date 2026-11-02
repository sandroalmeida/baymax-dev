/** What marks the unattended-run rules in a review prompt, after any operator note. */
export const UNATTENDED_RUN_LABEL =
  'This run is unattended: no person is watching it, and nothing can show an approval.';

/**
 * A review prompt with what an unattended run can and cannot do, sent in the prompt so that it
 * reaches a run whatever skill text the owner's registry and CLI hold. Measured on Codex 0.159.3:
 * under `codex exec` the `cua_repl` tool has no browser host and its Chrome grant is refused, and
 * under `workspace-write` every browser (Chromium, Chrome, Firefox, WebKit) aborts at launch. The
 * browser rule stays one attempt rather than a refusal, since a Claude stage has no such sandbox.
 */
export function withUnattendedRun(prompt: string): string {
  return [
    prompt,
    '',
    UNATTENDED_RUN_LABEL,
    '- A tool that waits for an interactive grant (Computer Use, an in-app browser, a permission dialog) is refused here, and no answer from the owner can change that. Do not use one, and do not ask the owner to enable or approve one.',
    "- For a browser check, use a headless browser from a shell command: the project's own Playwright or end-to-end command, or Playwright with a browser already on this machine. Make one attempt. Some sandboxes stop every browser at launch; a browser that dies before it loads a page is an environment limit, not a finding.",
    '- A required check the environment stops is an environment limit. Run every other check first, so that the stop covers only what could not run, then stop without scoring.',
    '- When the run asks for an outcome report, an environment limit is outcome "needs_owner_decision" with verification "could-not-run" and "questions" empty: no chat answer can grant the access. Say in "summary" which check could not run, the error it gave, and which checks passed. Use "could-not-run" for nothing else.',
    '- The owner may waive a check by name, in an operator note or a reply. A waived check no longer stops the review: leave it out, say in the writeup that the owner waived it, and score the rest. Verification stays "could-not-run" and the outcome is "completed".',
  ].join('\n');
}
