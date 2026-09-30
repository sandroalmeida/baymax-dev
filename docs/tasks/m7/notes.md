# M7 findings index

One line per recorded review finding. Full context lives in the report that surfaced it. These are notes, not tasks.

- 2026-09-30 · [ADJACENT] No route lists archived pipelines (`GET /api/pipelines` → `listPipelines()` without `includeArchived`, `src/server/routes/pipelines.ts`); #M7.3·1's Archived section needs one and neither #M7.3·1 nor #M7.3·2 plans it. See [M7.1·1 Findings](m7.1-pipeline-model-and-execution/task-add-pipeline-archive-and-review-rounds.html).
- 2026-09-30 · [ADJACENT] Drain halts (`Unknown queue item ID`, `UNEXPECTED_STATUS`) on a queue item deleted after `run()` loaded its list (`QueueStore.snapshotPipeline` in `src/orchestrator/drainCoordinator.ts`); #M7.3·2's archive cleanup deletes waiting items mid-run without touching the drain. See [M7.1·2 Findings](m7.1-pipeline-model-and-execution/task-snapshot-pipeline-when-a-task-starts.html).
- 2026-09-30 · [ADJACENT] **Live defect:** refine-runner `NEEDS_CLARIFICATION` halt drops `clarificationQuestions` (runner-halt branch in `src/orchestrator/drainCoordinator.ts`); one clarify answer then marks every question answered. See [M7.1·3 Findings](m7.1-pipeline-model-and-execution/task-enforce-per-pipeline-review-round-limit.html).
- 2026-09-30 · [COSMETIC] `docs/vision.html` (108, 173, 203) and `docs/specs-mockup.html` (456, 675) still state a fixed 3-round review cap; owner's docs, left unchanged. See [M7.1·3 Findings](m7.1-pipeline-model-and-execution/task-enforce-per-pipeline-review-round-limit.html).
