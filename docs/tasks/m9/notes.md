# M9 findings index

One line per recorded review finding. Full context lives in the report that surfaced it. These are notes, not tasks.

- 2026-10-19 · [ADJACENT] `test/run-manager.test.ts` (7) and `test/project-run-controls.test.ts` (1) run the real `claude auth status` preflight (`ClaudeConnectionRegistry.prepare`, `src/supervisor/claudeConnections.ts`) because their `coordinatorOptions` keep the real registry, so `npm run ci` is red on clean `main` wherever Claude is not signed in. See [M9.1·2 Findings](m9.1-skill-updates-and-rework-scope/task-limit-rework-to-change-requests.html).
- 2026-10-19 · [ADJACENT] `test/serial-drain-coordinator-integration.test.ts` “checks unavailable refine local models before a new task starts” (5 s default limit) timed out once under full-suite load; separate from the M10.2·3 case. See [M9.1·2 Findings](m9.1-skill-updates-and-rework-scope/task-limit-rework-to-change-requests.html).
- 2026-10-19 · [ADJACENT] `review-report` / `address-report-review` never say a later round's callout goes first in the writeup's Review section, while `parseReviewHistoryFromHtml` (`src/catalog/reviewParser.ts`) reads newest-first; 3 of 47 multi-round writeups show the wrong verdict in the review drawer (display-only). See [M9.1·2 Findings](m9.1-skill-updates-and-rework-scope/task-limit-rework-to-change-requests.html).
