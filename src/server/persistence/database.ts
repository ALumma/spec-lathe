import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

export type DatabaseConnection = Database.Database;

export interface SchemaMigration {
  version: number;
  name: string;
  sql: string;
}

/**
 * The original control-plane schema. Migration 1 is deliberately idempotent
 * so it also adopts databases created before schema_migrations existed.
 */
export const INITIAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  prd_markdown TEXT NOT NULL,
  prd_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  config_json TEXT NOT NULL,
  plan_json TEXT,
  plan_version INTEGER NOT NULL DEFAULT 0,
  approved_plan_version INTEGER,
  design_approved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  stopped_at TEXT,
  completed_at TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS runs_project_id_idx ON runs(project_id);
CREATE INDEX IF NOT EXISTS runs_status_idx ON runs(status);

CREATE TABLE IF NOT EXISTS run_agents (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  template_key TEXT NOT NULL,
  template_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  system_prompt TEXT NOT NULL,
  tools_json TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  max_turns INTEGER NOT NULL,
  config_hash TEXT NOT NULL,
  source_path TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, template_key, ordinal)
);

CREATE INDEX IF NOT EXISTS run_agents_run_id_idx ON run_agents(run_id);

CREATE TABLE IF NOT EXISTS plan_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  plan_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, version)
);

CREATE TABLE IF NOT EXISTS planner_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS planner_messages_run_id_idx ON planner_messages(run_id, id);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  agent_id TEXT,
  task_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS events_run_seq_idx ON events(run_id, seq);
`;

const PROJECT_REPOSITORY_MIGRATION = `
ALTER TABLE projects ADD COLUMN repo_url TEXT;
ALTER TABLE projects ADD COLUMN base_branch TEXT NOT NULL DEFAULT 'main';
ALTER TABLE projects ADD COLUMN repo_access TEXT NOT NULL DEFAULT 'read'
  CHECK (repo_access IN ('read', 'write'));
ALTER TABLE projects ADD COLUMN credential_ref TEXT;
`;

const EXECUTION_SCHEMA_MIGRATION = `
CREATE TABLE IF NOT EXISTS vm_instances (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  vm_name TEXT NOT NULL,
  status TEXT NOT NULL,
  ip_address TEXT,
  ssh_user TEXT,
  workspace_root TEXT,
  health_state TEXT,
  last_started_at TEXT,
  last_stopped_at TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, vm_name)
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,
  plan_task_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  assigned_agent_id TEXT REFERENCES run_agents(id),
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  requirement_ids_json TEXT NOT NULL DEFAULT '[]',
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  file_scopes_json TEXT NOT NULL DEFAULT '[]',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  branch TEXT,
  worktree_path TEXT,
  base_commit TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error TEXT,
  UNIQUE(run_id, plan_task_id)
);

CREATE INDEX IF NOT EXISTS tasks_run_status_idx ON tasks(run_id, status);
CREATE INDEX IF NOT EXISTS tasks_assigned_agent_idx ON tasks(assigned_agent_id);

CREATE TABLE IF NOT EXISTS run_workspaces (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  vm_instance_id TEXT REFERENCES vm_instances(id),
  repo_url TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  base_commit TEXT,
  vm_workspace_path TEXT NOT NULL,
  clone_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id)
);

CREATE TABLE IF NOT EXISTS run_worktrees (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  run_workspace_id TEXT NOT NULL REFERENCES run_workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  branch TEXT NOT NULL,
  path TEXT NOT NULL,
  base_commit TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, branch),
  UNIQUE(path)
);

CREATE INDEX IF NOT EXISTS run_worktrees_run_idx ON run_worktrees(run_id);

CREATE TABLE IF NOT EXISTS task_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  agent_id TEXT REFERENCES run_agents(id),
  status TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  inference_usage_json TEXT NOT NULL DEFAULT '{}',
  result_summary TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  UNIQUE(task_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS task_attempts_task_idx ON task_attempts(task_id);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES run_agents(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  stopped_at TEXT,
  last_activity_at TEXT
);

CREATE INDEX IF NOT EXISTS agent_sessions_agent_idx ON agent_sessions(agent_id);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id),
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  request_duration_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS usage_ledger_run_idx ON usage_ledger(run_id);

CREATE TABLE IF NOT EXISTS task_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  summary TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS task_evidence_task_idx ON task_evidence(task_id);

CREATE TABLE IF NOT EXISTS repo_credentials (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  credential_kind TEXT NOT NULL,
  access_level TEXT NOT NULL CHECK (access_level IN ('read', 'write')),
  vm_key_path TEXT,
  public_key TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, credential_kind)
);

CREATE INDEX IF NOT EXISTS repo_credentials_project_idx ON repo_credentials(project_id);

CREATE TABLE IF NOT EXISTS git_operations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('push', 'merge')),
  source_branch TEXT,
  target_branch TEXT,
  source_commit TEXT,
  target_commit TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS git_operations_run_idx ON git_operations(run_id);

CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS confirmations_run_status_idx ON confirmations(run_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS runs_single_active_idx
  ON runs((1))
  WHERE status IN (
    'planning',
    'awaiting_answers',
    'plan_review',
    'approved',
    'executing',
    'waiting_for_user'
  );
`;

const REVIEW_REMEDIATION_MIGRATION = `
ALTER TABLE tasks ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'plan';
ALTER TABLE tasks ADD COLUMN remediation_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN supersedes_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
`;

const BLOCKING_QUESTIONS_MIGRATION = `
CREATE TABLE IF NOT EXISTS question_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,
  question_id TEXT NOT NULL,
  answer TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, plan_version, question_id)
);

CREATE INDEX IF NOT EXISTS question_answers_run_idx
  ON question_answers(run_id, plan_version);

CREATE TABLE IF NOT EXISTS question_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, plan_version)
);
`;

const REMEDIATION_DECISION_MIGRATION = `
ALTER TABLE runs ADD COLUMN remediation_decision_json TEXT;
`;

const GIT_INTEGRATION_MIGRATION = `
ALTER TABLE repo_credentials ADD COLUMN pull_request_access TEXT NOT NULL
  DEFAULT 'not_applicable'
  CHECK (pull_request_access IN ('not_applicable', 'unchecked', 'verified', 'unavailable'));

CREATE TABLE git_operations_v7 (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  operation_kind TEXT NOT NULL CHECK (
    operation_kind IN ('push', 'merge', 'pr_create', 'pr_update', 'pr_merge')
  ),
  source_branch TEXT,
  target_branch TEXT,
  source_commit TEXT,
  target_commit TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  error TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO git_operations_v7 (
  id, run_id, task_id, operation_kind, source_branch, target_branch, source_commit,
  target_commit, pr_number, pr_url, idempotency_key, status, error, metadata_json,
  created_at, updated_at
)
SELECT
  id, run_id, task_id, operation_kind, source_branch, target_branch, source_commit,
  target_commit, NULL, NULL, idempotency_key, status, error, '{}', created_at, updated_at
FROM git_operations;

DROP TABLE git_operations;
ALTER TABLE git_operations_v7 RENAME TO git_operations;
CREATE INDEX git_operations_run_idx ON git_operations(run_id);
`;

const EXECUTION_OBSERVABILITY_MIGRATION = `
CREATE TABLE IF NOT EXISTS inference_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  purpose TEXT NOT NULL,
  model TEXT,
  request_json TEXT NOT NULL,
  response_json TEXT,
  status TEXT NOT NULL,
  finish_reason TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS inference_requests_run_idx
  ON inference_requests(run_id, id);
CREATE INDEX IF NOT EXISTS inference_requests_agent_idx
  ON inference_requests(run_id, agent_id, id);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  inference_request_id INTEGER REFERENCES inference_requests(id) ON DELETE SET NULL,
  role TEXT NOT NULL,
  content TEXT,
  name TEXT,
  tool_call_id TEXT,
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS conversation_messages_run_idx
  ON conversation_messages(run_id, id);
CREATE INDEX IF NOT EXISTS conversation_messages_agent_idx
  ON conversation_messages(run_id, agent_id, id);

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  ok INTEGER,
  result_json TEXT,
  output_text TEXT,
  error_text TEXT,
  exit_code INTEGER,
  commit_sha TEXT,
  duration_ms INTEGER,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS tool_calls_run_idx ON tool_calls(run_id, id);
CREATE INDEX IF NOT EXISTS tool_calls_agent_idx ON tool_calls(run_id, agent_id, id);

CREATE TABLE IF NOT EXISTS run_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  label TEXT NOT NULL,
  tool_call_id TEXT,
  state_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS run_checkpoints_run_idx ON run_checkpoints(run_id, id);

CREATE TABLE IF NOT EXISTS run_artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT,
  path TEXT,
  content_text TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS run_artifacts_run_idx ON run_artifacts(run_id, id);
`;

const RUN_CONFIGURATION_VERSIONING_MIGRATION = `
ALTER TABLE runs ADD COLUMN config_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS run_config_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  reason TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, version)
);

CREATE INDEX IF NOT EXISTS run_config_versions_run_idx
  ON run_config_versions(run_id, version);
`;

const ENVIRONMENT_CONFIGURATION_MIGRATION = `
CREATE TABLE IF NOT EXISTS environment_variables (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS environment_secrets (
  name TEXT PRIMARY KEY,
  vm_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const RUN_EXECUTION_GENERATION_MIGRATION = `
ALTER TABLE runs ADD COLUMN execution_generation INTEGER NOT NULL DEFAULT 0;
`;

const AGENT_MESSAGING_MIGRATION = `
CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  sender_agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  recipient_agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS agent_messages_run_idx
  ON agent_messages(run_id, id);
CREATE INDEX IF NOT EXISTS agent_messages_recipient_idx
  ON agent_messages(run_id, recipient_agent_id, delivered_at);
`;

const CONTEXT_MANAGEMENT_MIGRATION = `
CREATE TABLE IF NOT EXISTS context_compactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  scope TEXT NOT NULL CHECK (scope IN ('task', 'planner')),
  summary TEXT NOT NULL,
  compacted_message_count INTEGER NOT NULL DEFAULT 0,
  source_message_ids_json TEXT NOT NULL DEFAULT '[]',
  token_count_before INTEGER NOT NULL DEFAULT 0,
  token_count_after INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS context_compactions_run_idx
  ON context_compactions(run_id, id);
CREATE INDEX IF NOT EXISTS context_compactions_scope_idx
  ON context_compactions(run_id, scope, id);

CREATE TABLE IF NOT EXISTS working_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES run_agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES task_attempts(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  note_key TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS working_notes_run_idx
  ON working_notes(run_id, id);
CREATE INDEX IF NOT EXISTS working_notes_agent_idx
  ON working_notes(run_id, agent_id, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS working_notes_unique_key_idx
  ON working_notes(run_id, COALESCE(agent_id, ''), note_key);
`;

export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  { version: 1, name: 'baseline_control_plane', sql: INITIAL_SCHEMA },
  { version: 2, name: 'project_repository_metadata', sql: PROJECT_REPOSITORY_MIGRATION },
  { version: 3, name: 'durable_execution_schema', sql: EXECUTION_SCHEMA_MIGRATION },
  { version: 4, name: 'review_remediation_tasks', sql: REVIEW_REMEDIATION_MIGRATION },
  { version: 5, name: 'blocking_question_state', sql: BLOCKING_QUESTIONS_MIGRATION },
  { version: 6, name: 'remediation_decisions', sql: REMEDIATION_DECISION_MIGRATION },
  { version: 7, name: 'git_integration_operations', sql: GIT_INTEGRATION_MIGRATION },
  { version: 8, name: 'execution_observability', sql: EXECUTION_OBSERVABILITY_MIGRATION },
  { version: 9, name: 'run_configuration_versioning', sql: RUN_CONFIGURATION_VERSIONING_MIGRATION },
  { version: 10, name: 'environment_configuration', sql: ENVIRONMENT_CONFIGURATION_MIGRATION },
  { version: 11, name: 'run_execution_generation', sql: RUN_EXECUTION_GENERATION_MIGRATION },
  { version: 12, name: 'agent_messaging', sql: AGENT_MESSAGING_MIGRATION },
  { version: 13, name: 'context_management', sql: CONTEXT_MANAGEMENT_MIGRATION },
];

export const CURRENT_SCHEMA_VERSION = SCHEMA_MIGRATIONS.at(-1)?.version ?? 0;

const MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;

function assertMigrationPlan(): void {
  const versions = SCHEMA_MIGRATIONS.map((migration) => migration.version);
  const unique = new Set(versions);
  if (unique.size !== versions.length || versions.some((version, index) => version !== index + 1)) {
    throw new Error('Schema migrations must be unique and sequential starting at 1');
  }
}

export function migrateDatabase(db: DatabaseConnection): void {
  assertMigrationPlan();
  db.exec(MIGRATIONS_TABLE);

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all() as { version: number }[];
  const applied = new Set(appliedRows.map((row) => row.version));
  const knownVersions = new Set(SCHEMA_MIGRATIONS.map((migration) => migration.version));

  for (const version of applied) {
    if (!knownVersions.has(version)) {
      throw new Error(
        `Database schema version ${version} is newer than this server supports (${CURRENT_SCHEMA_VERSION})`,
      );
    }
  }

  const sortedApplied = [...applied].sort((left, right) => left - right);
  sortedApplied.forEach((version, index) => {
    if (version !== index + 1) {
      throw new Error(`Database schema migration history has a gap at version ${index + 1}`);
    }
  });

  for (const migration of SCHEMA_MIGRATIONS) {
    if (applied.has(migration.version)) continue;

    const apply = db.transaction(() => {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
    });
    apply();
  }

  db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
}

export function openDatabase(path: string): DatabaseConnection {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  if (path !== ':memory:') {
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
  }
  migrateDatabase(db);
  return db;
}
