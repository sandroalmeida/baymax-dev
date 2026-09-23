export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  isActive: boolean;
  createdAt: string;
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
}

export interface PipelineStageConfig {
  harness: string;
  model: string;
  effort?: string;
  parameters?: Record<string, unknown>;
}

export interface PipelineRecord {
  id: string;
  name: string;
  description?: string;
  refine: PipelineStageConfig;
  implement: PipelineStageConfig;
  review: PipelineStageConfig;
  rework: PipelineStageConfig;
  stageOverrides?: Record<string, Record<string, unknown>>;
  isDefault: boolean;
  isBuiltin: boolean;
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
  stage_overrides: string | null;
  is_default: number;
  is_builtin: number;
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
  isDefault?: boolean;
  isBuiltin?: boolean;
}

export interface UpdatePipelineInput {
  name?: string;
  description?: string;
  refine?: Partial<PipelineStageConfig>;
  implement?: Partial<PipelineStageConfig>;
  review?: Partial<PipelineStageConfig>;
  rework?: Partial<PipelineStageConfig>;
  stageOverrides?: Record<string, Record<string, unknown>>;
  isDefault?: boolean;
}
