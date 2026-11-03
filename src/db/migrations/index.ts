import { migration001 } from './001_initial_schema.js';
import { migration002 } from './002_pipelines.js';
import { migration003 } from './003_cost_ledger.js';
import { migration004 } from './004_subscriptions.js';
import { migration005 } from './005_queue_items.js';
import { migration006 } from './006_drain_runs.js';
import { migration007 } from './007_pipeline_archive_and_review_rounds.js';
import { migration008 } from './008_queue_pipeline_snapshot.js';
import { migration009 } from './009_harness_models.js';
import { migration010 } from './010_current_builtin_models.js';
import { migration011 } from './011_executions.js';
import { migration012 } from './012_execution_session_id.js';
import { migration013 } from './013_cost_ledger_estimate_flag.js';
import { migration014 } from './014_pipeline_stage_sandbox.js';
import { migration015 } from './015_execution_sandbox.js';
import { migration016 } from './016_execution_outcome_report.js';
import { migration017 } from './017_execution_review_verdict.js';
import { migration018 } from './018_execution_continues.js';
import { migration019 } from './019_skills.js';
import { migration020 } from './020_stage_skills.js';
import { migration021 } from './021_model_capabilities.js';
import { migration022 } from './022_home_lab_servers.js';
import { migration023 } from './023_claude_connections.js';
import { migration024 } from './024_model_discovery_sources.js';
import { migration025 } from './025_project_reference_repositories.js';
import { migration026 } from './026_task_changed_files.js';
import { migration027 } from './027_drain_runs_by_project.js';
import { migration028 } from './028_daemon_settings.js';
import { migration029 } from './029_home_lab_server_slots.js';
import { migration030 } from './030_review_fingerprint.js';
import { migration031 } from './031_review_fingerprint_paths.js';
import { migration032 } from './032_review_verification.js';
import { migration033 } from './033_review_criteria.js';
import { migration034 } from './034_project_git_timeouts.js';
import { migration035 } from './035_queue_extra_review_rounds.js';
import type { Migration } from '../migrator.js';

export const DEFAULT_MIGRATIONS: Migration[] = [
  migration001,
  migration002,
  migration003,
  migration004,
  migration005,
  migration006,
  migration007,
  migration008,
  migration009,
  migration010,
  migration011,
  migration012,
  migration013,
  migration014,
  migration015,
  migration016,
  migration017,
  migration018,
  migration019,
  migration020,
  migration021,
  migration022,
  migration023,
  migration024,
  migration025,
  migration026,
  migration027,
  migration028,
  migration029,
  migration030,
  migration031,
  migration032,
  migration033,
  migration034,
  migration035,
];

export {
  migration001,
  migration002,
  migration003,
  migration004,
  migration005,
  migration006,
  migration007,
  migration008,
  migration009,
  migration010,
  migration011,
  migration012,
  migration013,
  migration014,
  migration015,
  migration016,
  migration017,
  migration018,
  migration019,
  migration020,
  migration021,
  migration022,
  migration023,
  migration024,
  migration025,
  migration026,
  migration027,
  migration028,
  migration029,
  migration030,
  migration031,
  migration032,
  migration033,
};
