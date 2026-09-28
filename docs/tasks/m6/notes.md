# M6 findings index

One line per recorded review finding. Full context lives in the report that surfaced it. These are notes, not tasks.

- 2026-09-27 · [ADJACENT] Drain loop gets no signal when GitHub Actions goes red; `.nvmrc` Node pin is advisory only. See [M6.1·4 Findings](m6.1-runtime-foundations/task-restore-green-ci-on-node-22.html).
- 2026-09-28 · [SAME-CLASS] `cancelProcess` / `killProcessTree` (`src/supervisor/cancellation.ts`) skip the process group once the harness leader exits; fix with #M6.2·3 abort wiring. See [M6.2·5 Findings](m6.2-trusted-execution/task-correct-harness-invocation-for-phase-runs.html).
- 2026-09-28 · [ADJACENT] `execGit` (`src/catalog/git.ts`) never sets `GIT_TERMINAL_PROMPT=0` / SSH `BatchMode`, so a credential prompt can stall finalize for about 15 min under the new push timeout. See [M6.2·6 Findings](m6.2-trusted-execution/task-harden-git-finalize-against-push-failures.html).
