# M10 findings index

One line per recorded review finding. Full context lives in the report that surfaced it. These are notes, not tasks.

- 2026-10-16 · [ADJACENT] Baymax's finalize gate (`evaluateReportReviewGate`, `src/orchestrator/evaluator.ts`; `runFinalizeVerification`, `src/orchestrator/phases/finalize.ts`) ignores an acceptance criterion reserved for the owner, so an owner-gated report (#M10.1·1, #M10.4·1) queued in Baymax would be committed after a passing review without approval. Possibly related: #M9.4·2. See [M10.1·1 Findings](m10.1-direction-and-plan/task-scope-serial-execution-to-each-repository.html).
- 2026-10-16 · [COSMETIC] `README.md` line 15 still says the plan has "6 milestones spanning 85 PR-sized delivery steps" (now 10 and 141); #M10.4·2 edits the README and could take it. See [M10.1·2 Findings](m10.1-direction-and-plan/task-bring-the-plan-up-to-date-through-m10.html).
