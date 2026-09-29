# M6 findings index

One line per recorded review finding. Full context lives in the report that surfaced it. These are notes, not tasks.

- 2026-09-27 · [ADJACENT] Drain loop gets no signal when GitHub Actions goes red; `.nvmrc` Node pin is advisory only. See [M6.1·4 Findings](m6.1-runtime-foundations/task-restore-green-ci-on-node-22.html).
- 2026-09-28 · [SAME-CLASS] `cancelProcess` / `killProcessTree` (`src/supervisor/cancellation.ts`) skip the process group once the harness leader exits; fix with #M6.2·3 abort wiring. See [M6.2·5 Findings](m6.2-trusted-execution/task-correct-harness-invocation-for-phase-runs.html).
- 2026-09-28 · [ADJACENT] `execGit` (`src/catalog/git.ts`) never sets `GIT_TERMINAL_PROMPT=0` / SSH `BatchMode`, so a credential prompt can stall finalize for about 15 min under the new push timeout. See [M6.2·6 Findings](m6.2-trusted-execution/task-harden-git-finalize-against-push-failures.html).
- 2026-09-28 · [SAME-CLASS] A stop during a >10 s finalize commit hook leaves an unrecorded commit (`executeAtomicCommitAndPush` git commit takes no abort signal; the Done commit is the second instance). See [M6.2·3 Findings](m6.2-trusted-execution/task-make-halt-resolution-and-recovery-durable.html).
- 2026-09-28 · [ADJACENT] `NEEDS_HUMAN_INPUT_REGEX` (`src/orchestrator/stateMachine.ts`) matches the phrase anywhere in a callout, at any status, so the daemon halts even Done reports whose reviews quote it. See [M6.2·3 Findings](m6.2-trusted-execution/task-make-halt-resolution-and-recovery-durable.html).
- 2026-09-28 · [ADJACENT] A SIGKILLed daemon leaves harness groups running (`spawnProcess` detached; `restore()` accepts a retry beside them). See [M6.2·3 Findings](m6.2-trusted-execution/task-make-halt-resolution-and-recovery-durable.html).
- 2026-09-28 · [ADJACENT] Emergency Halt opens the modal as `REWORK_LIMIT_EXCEEDED` (`handleHalt` → `QueueControlManager.halt()` `onHalt` in `ui/src/App.tsx`); belongs with #M6.3·3. See [M6.3·1 Findings](m6.3-live-cockpit/task-replace-simulated-lifecycle-progression.html).
- 2026-09-28 · [ADJACENT] Reset / Reset Queue (`handleResetHalt`, `ui/src/App.tsx`) reset only the browser after a daemon halt: cockpit shows Idle, Start gets 409, halt dialog unreachable until reload. See [M6.3·1 Findings](m6.3-live-cockpit/task-replace-simulated-lifecycle-progression.html).
