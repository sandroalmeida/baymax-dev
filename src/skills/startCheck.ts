import type { SkillStore } from '../db/skills.js';
import type { PipelineStageConfig, SkillRecord } from '../db/types.js';
import { SKILL_PHASES, stageSkill, type SkillPhase } from '../types/phaseSkills.js';
import { alignAgentOfHarness, previewAlignment, type SkillStanding } from './install.js';
import type { AlignAgent } from './render.js';

/**
 * A stage a run may not start on: the copy of its skill that its agent would read is not the one
 * Baymax would write. `unknown` is a skill the registry does not hold, so there is nothing to
 * compare the copy with.
 */
export interface UnalignedStage {
  phase: SkillPhase;
  skill: string;
  agent: AlignAgent;
  status: Exclude<SkillStanding, 'aligned'> | 'unknown';
  /** For `refused`: why the copy cannot be looked at. */
  reason?: string;
}

const STANDING_WORDS: Record<UnalignedStage['status'], string> = {
  differs: 'the installed copy differs from the stored skill',
  missing: 'the installed copy is missing',
  refused: 'the installed copy is refused',
  unknown: 'the skill is unknown to the registry',
};

/**
 * The stages of these pipelines whose skill is not installed, for the stage's agent, as Baymax
 * stores it. A stage on a harness Baymax writes no skill for is not checked. It reads the
 * `SKILL.md` files it names and writes nothing; each skill is read once for each agent, and each
 * phase, skill and agent is listed once.
 */
export async function unalignedStages(
  pipelines: Array<Record<SkillPhase, PipelineStageConfig>>,
  store: Pick<SkillStore, 'getSkill'>,
  homeDir: string,
): Promise<UnalignedStage[]> {
  const stages: Array<{ phase: SkillPhase; skill: string; agent: AlignAgent }> = [];
  const listed = new Set<string>();
  for (const pipeline of pipelines) {
    for (const phase of SKILL_PHASES) {
      const agent = alignAgentOfHarness(pipeline[phase].harness);
      if (!agent) continue;
      const skill = stageSkill(phase, pipeline[phase]);
      const name = `${phase} ${skill} ${agent}`;
      if (listed.has(name)) continue;
      listed.add(name);
      stages.push({ phase, skill, agent });
    }
  }

  const stored = new Map<string, SkillRecord | null>();
  for (const { skill } of stages) {
    if (!stored.has(skill)) stored.set(skill, store.getSkill(skill));
  }
  const standings = new Map<string, { status: SkillStanding; reason?: string }>();
  for (const agent of new Set(stages.map((stage) => stage.agent))) {
    const skills = [...new Set(stages.filter((s) => s.agent === agent).map((s) => s.skill))]
      .map((key) => stored.get(key))
      .filter((skill): skill is SkillRecord => Boolean(skill));
    if (skills.length === 0) continue;
    const [preview] = await previewAlignment(skills, { homeDir, agents: [agent] });
    for (const standing of preview!.skills) {
      standings.set(`${standing.key} ${agent}`, standing);
    }
  }

  const unaligned: UnalignedStage[] = [];
  for (const stage of stages) {
    const standing = standings.get(`${stage.skill} ${stage.agent}`);
    if (!standing) unaligned.push({ ...stage, status: 'unknown' });
    else if (standing.status !== 'aligned') {
      unaligned.push({
        ...stage,
        status: standing.status,
        ...(standing.reason === undefined ? {} : { reason: standing.reason }),
      });
    }
  }
  return unaligned;
}

/** The stages as one sentence each: the phase, the skill, the agent and how the copy stands. */
export function unalignedMessage(stages: UnalignedStage[]): string {
  const sentences = stages.map(
    (stage) =>
      `${stage.phase} runs ${stage.skill} on ${stage.agent}: ${STANDING_WORDS[stage.status]}` +
      (stage.reason ? ` (${stage.reason})` : ''),
  );
  // A skill the registry does not hold cannot be aligned: the stage has to name another.
  const remedy = stages.every((stage) => stage.status === 'unknown')
    ? 'Give the stage a skill the registry holds'
    : 'Align the skill in the Skills tab';
  return `${sentences.join('; ')}. ${remedy}, then try again.`;
}
