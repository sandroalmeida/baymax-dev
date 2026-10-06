# M8 findings index

One line per recorded review finding. Full context lives in the report that surfaced it. These are notes, not tasks.

- 2026-10-06 · [SAME-CLASS] The harness smoke (`runHarnessSmoke`, `src/supervisor/smoke.ts` lines 213, 281) still judges a timed-out run by exit code; a hanging Codex is reported `ruled-out` for slash commands instead of `inconclusive`. See [M8.1·1 Findings](m8.1-run-records-and-transcripts/task-record-every-phase-execution.html).
- 2026-10-06 · [SAME-CLASS] A CLI that never started is recorded with `exitCode: 1`, a code no process reported (`ProcessSupervisor.spawnProcess`, `src/supervisor/supervisor.ts` lines 188, 285, via `toHarnessResult`); fix before #M8.2·1 shows the exit code. See [M8.1·1 Findings](m8.1-run-records-and-transcripts/task-record-every-phase-execution.html).
- 2026-10-06 · [ADJACENT] `test/catalog-parser.test.ts` pins the live catalog's milestone count, so a docs-only commit adding a milestone turns `main` red (second occurrence: M7, M8). See [M8.1·1 Findings](m8.1-run-records-and-transcripts/task-record-every-phase-execution.html).
