# M7 findings index

One line per recorded review finding. Full context lives in the report that surfaced it. These are notes, not tasks.

- 2026-09-30 · [ADJACENT] No route lists archived pipelines (`GET /api/pipelines` → `listPipelines()` without `includeArchived`, `src/server/routes/pipelines.ts`); #M7.3·1's Archived section needs one and neither #M7.3·1 nor #M7.3·2 plans it. See [M7.1·1 Findings](m7.1-pipeline-model-and-execution/task-add-pipeline-archive-and-review-rounds.html).
- 2026-09-30 · [ADJACENT] Drain halts (`Unknown queue item ID`, `UNEXPECTED_STATUS`) on a queue item deleted after `run()` loaded its list (`QueueStore.snapshotPipeline` in `src/orchestrator/drainCoordinator.ts`); #M7.3·2's archive cleanup deletes waiting items mid-run without touching the drain. See [M7.1·2 Findings](m7.1-pipeline-model-and-execution/task-snapshot-pipeline-when-a-task-starts.html).
