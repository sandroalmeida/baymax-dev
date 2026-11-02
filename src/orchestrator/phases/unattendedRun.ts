/** What marks the unattended-run rules in a review prompt, after any operator note. */
export const UNATTENDED_RUN_LABEL =
  'This run is unattended: no person is watching it, and nothing can show an approval.';

/** What became of the browser the owner opted into: its endpoint, or why there is none. */
export type ReviewBrowserAccess = { endpoint: string } | { unavailable: string };

const BROWSER_RULE =
  "- For a browser check, use a headless browser from a shell command: the project's own Playwright or end-to-end command, or Playwright with a browser already on this machine. Make one attempt. Some sandboxes stop every browser at launch; a browser that dies before it loads a page is an environment limit, not a finding.";

/** The browser rules of a stage that opted in; a stage that did not keeps `BROWSER_RULE` alone. */
function browserRules(access: ReviewBrowserAccess | undefined): string[] {
  if (!access) return [BROWSER_RULE];
  if ('unavailable' in access) {
    return [
      BROWSER_RULE,
      `- The owner gave this stage a browser, but it could not start: ${access.unavailable}. Do not try to start it yourself. If a required browser check cannot run another way, that is an environment limit.`,
    ];
  }
  return [
    `- For a browser check, do not launch a browser: this sandbox stops every browser at launch. Baymax started headless Chrome for this review at ${access.endpoint}. Connect to it over CDP, for example with Playwright's chromium.connectOverCDP('${access.endpoint}'), or with any CDP client. Make one attempt to reach it. It may be unreachable, because this sandbox can have networking off; an endpoint you cannot reach is an environment limit, not a finding.`,
    '- That Chrome reaches loopback addresses only, reads nothing in the home folder but this repository and its references, and writes only to the per-user temp folder. A blocked external request or a download that does not land is that limit, not a finding. Save screenshots from your own process, with the data CDP returns. Baymax stops this Chrome when the review ends.',
  ];
}

/**
 * A review prompt with what an unattended run can and cannot do, sent in the prompt so that it
 * reaches a run whatever skill text the owner's registry and CLI hold. Measured on Codex 0.159.3:
 * under `codex exec` the `cua_repl` tool has no browser host and its Chrome grant is refused, and
 * under `workspace-write` every browser (Chromium, Chrome, Firefox, WebKit) aborts at launch. The
 * browser rule stays one attempt rather than a refusal, since a Claude stage has no such sandbox.
 */
export function withUnattendedRun(prompt: string, browser?: ReviewBrowserAccess): string {
  return [
    prompt,
    '',
    UNATTENDED_RUN_LABEL,
    '- A tool that waits for an interactive grant (Computer Use, an in-app browser, a permission dialog) is refused here, and no answer from the owner can change that. Do not use one, and do not ask the owner to enable or approve one.',
    ...browserRules(browser),
    '- A required check the environment stops is an environment limit. Run every other check first, so that the stop covers only what could not run, then stop without scoring.',
    '- When the run asks for an outcome report, an environment limit is outcome "needs_owner_decision" with verification "could-not-run" and "questions" empty: no chat answer can grant the access. Say in "summary" which check could not run, the error it gave, and which checks passed. Use "could-not-run" for nothing else.',
    '- The owner may waive a check by name, in an operator note or a reply. A waived check no longer stops the review: leave it out, say in the writeup that the owner waived it, and score the rest. Verification stays "could-not-run" and the outcome is "completed".',
  ].join('\n');
}
