export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  isActive: boolean;
  createdAt: string;
  /** Other local repositories this project's phases may read but never write. */
  referenceRepositories: string[];
}

export interface CreateProjectInput {
  path: string;
  name?: string;
  isActive?: boolean;
}

export interface ProjectRow {
  id: string;
  name: string;
  path: string;
  is_active: number;
  created_at: string;
  reference_repositories_json: string;
}

export interface PipelineStageConfig {
  /** Internal task snapshot binding; HTTP stage schemas never accept it. */
  claudeConnection?: import('../types/claudeConnection.js').ClaudeConnectionBinding;
  harness: string;
  model: string;
  effort?: string;
  /**
   * The sandbox the stage sets for its harness: one of the harness's listed modes
   * (`src/types/sandbox.ts`). Unset means no flag is passed and the CLI's own configuration applies.
   */
  sandbox?: string;
  /**
   * The owner's opt-in to a headless browser for this review, started by the daemon outside the
   * agent's sandbox and reached over CDP on 127.0.0.1 (`src/orchestrator/phases/reviewBrowser.ts`).
   * Unset means off. Only a Codex review stage on `workspace-write` can hold it.
   */
  browserEndpoint?: boolean;
  /**
   * The key of the skill the stage runs. A stage read from the database always has one; only a
   * pipeline copy taken before stages had a skill lacks it, and runs its phase's built-in
   * (`stageSkill`, `src/types/phaseSkills.ts`).
   */
  skill?: string;
  parameters?: Record<string, unknown>;
}

/** A stage edit: only the given fields change, and `sandbox: null` clears the stage's sandbox. */
export type PipelineStageUpdate = Partial<Omit<PipelineStageConfig, 'sandbox' | 'effort'>> & {
  effort?: string | null;
  sandbox?: string | null;
};

export interface PipelineRecord {
  id: string;
  name: string;
  description?: string;
  refine: PipelineStageConfig;
  implement: PipelineStageConfig;
  review: PipelineStageConfig;
  rework: PipelineStageConfig;
  stageOverrides?: Record<string, Record<string, unknown>>;
  /** Review rounds a task may use before the drain halts it. */
  maxReviewRounds: number;
  isDefault: boolean;
  isBuiltin: boolean;
  /** Stable identity of a built-in preset; seeding matches on it instead of the name. */
  seedKey?: string;
  /** Set while the pipeline is archived; archived pipelines are hidden from lists and pickers. */
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PipelineRow {
  id: string;
  name: string;
  description: string | null;
  refine_harness: string;
  refine_model: string;
  refine_effort: string | null;
  implement_harness: string;
  implement_model: string;
  implement_effort: string | null;
  review_harness: string;
  review_model: string;
  review_effort: string | null;
  rework_harness: string;
  rework_model: string;
  rework_effort: string | null;
  /** Absent on a database older than migration 014; read as unset. */
  refine_sandbox?: string | null;
  implement_sandbox?: string | null;
  review_sandbox?: string | null;
  rework_sandbox?: string | null;
  /** Absent on a database older than migration 034; read as off. */
  review_browser_endpoint?: number | null;
  refine_skill?: string | null;
  implement_skill?: string | null;
  review_skill?: string | null;
  rework_skill?: string | null;
  stage_overrides: string | null;
  is_default: number;
  is_builtin: number;
  max_review_rounds: number;
  seed_key: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreatePipelineInput {
  name: string;
  description?: string;
  refine: PipelineStageConfig;
  implement: PipelineStageConfig;
  review: PipelineStageConfig;
  rework: PipelineStageConfig;
  stageOverrides?: Record<string, Record<string, unknown>>;
  /** Defaults to 3 when omitted. */
  maxReviewRounds?: number;
  isDefault?: boolean;
  isBuiltin?: boolean;
  seedKey?: string;
}

export interface UpdatePipelineInput {
  name?: string;
  description?: string;
  refine?: PipelineStageUpdate;
  implement?: PipelineStageUpdate;
  review?: PipelineStageUpdate;
  rework?: PipelineStageUpdate;
  stageOverrides?: Record<string, Record<string, unknown>>;
  maxReviewRounds?: number;
  isDefault?: boolean;
}

export interface RateCardRow {
  model: string;
  provider: string;
  display_name: string;
  input_rate_per_million: number;
  output_rate_per_million: number;
  cache_read_rate_per_million: number;
  cache_write_rate_per_million: number;
  is_homelab: number;
  created_at: string;
  updated_at: string;
}

export interface RateCardRecord {
  model: string;
  provider: string;
  displayName: string;
  inputRatePerMillion: number;
  outputRatePerMillion: number;
  cacheReadRatePerMillion: number;
  cacheWriteRatePerMillion: number;
  isHomelab: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRateCardInput {
  model: string;
  provider: string;
  displayName: string;
  inputRatePerMillion: number;
  outputRatePerMillion: number;
  cacheReadRatePerMillion?: number;
  cacheWriteRatePerMillion?: number;
  isHomelab?: boolean;
}

export interface CostLedgerRow {
  id: string;
  task_file: string;
  milestone: string | null;
  project_id: string | null;
  phase: string;
  harness: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  api_cost_usd: number;
  sub_split_usd: number;
  total_cost_usd: number;
  recorded_at: string;
  is_estimated: number | null;
}

export interface CostLedgerRecord {
  id: string;
  taskFile: string;
  milestone?: string | null;
  projectId?: string | null;
  phase: string;
  harness: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  apiCostUsd: number;
  subSplitUsd: number;
  totalCostUsd: number;
  recordedAt: string;
  /**
   * True when the token counts are a character-count estimate, false when the CLI reported them,
   * and null for a row written before the flag existed.
   */
  isEstimated: boolean | null;
}

export interface CreateCostLedgerInput {
  id?: string;
  taskFile: string;
  milestone?: string | null;
  projectId?: string | null;
  phase: string;
  harness: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheTokens?: number;
  apiCostUsd?: number;
  subSplitUsd?: number;
  totalCostUsd?: number;
  isEstimated?: boolean | null;
}

export interface DeveloperSubscriptionRow {
  id: string;
  name: string;
  monthly_fee_cents: number;
  currency: string;
  harnesses: string;
  renewal_day: number;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface DeveloperSubscriptionRecord {
  id: string;
  name: string;
  monthlyFeeCents: number;
  currency: string;
  harnesses: string[];
  renewalDay: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export type UserSubscriptionRecord = DeveloperSubscriptionRecord;

export interface CreateDeveloperSubscriptionInput {
  id: string;
  name: string;
  monthlyFeeCents: number;
  currency?: string;
  harnesses?: string[];
  renewalDay?: number;
  isActive?: boolean;
}

export interface UpdateDeveloperSubscriptionInput {
  name?: string;
  monthlyFeeCents?: number;
  currency?: string;
  harnesses?: string[];
  renewalDay?: number;
  isActive?: boolean;
}

/** One saved state of a skill: its name, description and body, as they were at that version. */
export interface SkillVersionSummary {
  version: number;
  name: string;
  description: string;
  /** SHA-256, in hex, of the name, the description and the body, each followed by a newline. */
  contentHash: string;
  createdAt: string;
}

/** A skill at one version, without its body. In a list, the version is the current one. */
export interface SkillSummary extends SkillVersionSummary {
  /** Stable identity, kebab-case; it names the skill in a pipeline stage and in an agent's folder. */
  key: string;
  /** True for the skills Baymax seeds; an edited built-in stays built-in. */
  isBuiltin: boolean;
  /** When the skill was last saved; `createdAt` is when the version shown was. */
  updatedAt: string;
}

/** A skill at one version with its body: agent-neutral Markdown, with no agent's front matter. */
export interface SkillRecord extends SkillSummary {
  body: string;
}

export interface CreateSkillInput {
  key: string;
  name: string;
  description: string;
  body: string;
  isBuiltin?: boolean;
}

export interface UpdateSkillInput {
  name?: string;
  description?: string;
  body?: string;
}
