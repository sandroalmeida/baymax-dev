import type { Database as SqliteDatabase } from 'better-sqlite3';
import { PipelineStore } from '../../src/db/pipelines.js';
import { SKILL_PHASES } from '../../src/types/phaseSkills.js';
import { SUGGESTED_WRITING_MODES, sandboxHarness, stageCanWrite } from '../../src/types/sandbox.js';

/**
 * Gives every stage that cannot write headless the first mode the start check suggests, as the
 * owner does in the pipeline editor before a first run. A stage that can already write is left
 * as it is, so a test that set a mode keeps it.
 */
export function setWritingModes(db: SqliteDatabase): void {
  const store = new PipelineStore(db);
  for (const pipeline of store.listPipelines({ includeArchived: true })) {
    const update: Record<string, { sandbox: string }> = {};
    for (const phase of SKILL_PHASES) {
      const { harness, sandbox } = pipeline[phase];
      const key = sandboxHarness(harness);
      if (key && !stageCanWrite(harness, sandbox)) {
        update[phase] = { sandbox: SUGGESTED_WRITING_MODES[key][0]! };
      }
    }
    if (Object.keys(update).length > 0) store.updatePipeline(pipeline.id, update);
  }
}
