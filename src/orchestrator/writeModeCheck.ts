import type { PipelineRecord } from '../db/types.js';
import { SKILL_PHASES, type SkillPhase } from '../types/phaseSkills.js';
import { stageCanWrite, suggestedWritingModes } from '../types/sandbox.js';

/**
 * A stage a run may not start on: its harness, headless, would refuse every write the phase has
 * to make (see `WRITING_MODES`, `src/types/sandbox.ts`), so the phase would start and halt.
 */
export interface ReadOnlyStage {
  pipeline: string;
  /** For a task that has started: its ID. It runs on the pipeline as it was then, not as it is. */
  task?: string;
  phase: SkillPhase;
  harness: string;
  /** The stage's mode; null when it sets none. */
  sandbox: string | null;
  /** The modes to set instead, as `a or b`: never one that runs without a sandbox. */
  suggested: string;
}

/** A pipeline a run will use: a live one, or the copy a started task runs on. */
export interface CheckedPipeline {
  pipeline: PipelineRecord;
  /** Set for a started task's copy: the task's ID. */
  task?: string;
}

/**
 * The stages of these pipelines that cannot write in a headless run, each listed once. It reads
 * the stages and nothing else: a mode is the owner's to choose in the pipeline editor, so none is
 * ever filled in here.
 */
export function readOnlyStages(pipelines: CheckedPipeline[]): ReadOnlyStage[] {
  const stages: ReadOnlyStage[] = [];
  const listed = new Set<string>();
  for (const { pipeline, task } of pipelines) {
    for (const phase of SKILL_PHASES) {
      const { harness, sandbox } = pipeline[phase];
      if (stageCanWrite(harness, sandbox)) continue;
      const name = JSON.stringify([pipeline.id, task ?? null, phase]);
      if (listed.has(name)) continue;
      listed.add(name);
      stages.push({
        pipeline: pipeline.name,
        ...(task === undefined ? {} : { task }),
        phase,
        harness,
        sandbox: sandbox || null,
        suggested: suggestedWritingModes(harness),
      });
    }
  }
  return stages;
}

/** The stages as one sentence each: the pipeline, the phase, the harness and the mode to set. */
export function readOnlyMessage(stages: ReadOnlyStage[]): string {
  const sentences = stages.map(
    (stage) =>
      `${stage.pipeline}${stage.task ? ` (as task ${stage.task} started on it)` : ''} ` +
      `${stage.phase} runs ${stage.harness} ` +
      (stage.sandbox ? `in ${stage.sandbox}` : 'with no mode') +
      `, which cannot write headless: set ${stage.suggested}`,
  );
  const remedy = stages.some((stage) => stage.task)
    ? // The run holds its tasks as they were at its start, so a new assignment reaches only a
      // run started after it.
      'Set a mode on each stage in the pipeline editor. A started task keeps the copy it started ' +
      'on: abort the run, assign the task its pipeline again in the queue, then start the queue.'
    : 'Set a mode on each stage in the pipeline editor, then try again.';
  return `${sentences.join('; ')}. Every phase writes to the repository. ${remedy}`;
}
