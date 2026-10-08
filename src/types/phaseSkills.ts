/** The four phases that run an agent, in pipeline order. Finalize runs none and has no skill. */
export const SKILL_PHASES = ['refine', 'implement', 'review', 'rework'] as const;
export type SkillPhase = (typeof SKILL_PHASES)[number];

/** The built-in skill of each phase: what a stage runs when it names no other. */
export const PHASE_BUILTIN_SKILL: Record<SkillPhase, string> = {
  refine: 'refine-report',
  implement: 'implement-report',
  review: 'review-report',
  rework: 'address-report-review',
};

/**
 * The key of the skill a stage runs. A stage saved before stages had a skill (a pipeline copy a
 * task took earlier) names none, and runs its phase's built-in, as it did then.
 */
export function stageSkill(phase: SkillPhase, stage?: { skill?: string }): string {
  return stage?.skill?.trim() || PHASE_BUILTIN_SKILL[phase];
}
