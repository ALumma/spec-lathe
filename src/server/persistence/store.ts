import { randomUUID } from 'node:crypto';
import type { EnvironmentSecretSummary, EnvironmentVariable } from '../../shared/environment';
import type { Plan } from '../../shared/plan';
import { planSchema } from '../../shared/plan';
import type { AgentStatus, RunStatus, TaskStatus } from '../../shared/status';
import { ACTIVE_RUN_STATUSES } from '../../shared/status';
import type { VmHealthState, VmInstance, VmStatus } from '../../shared/vm';
import type {
  AgentMessage,
  AgentSession,
  AgentSessionStatus,
  ContextCompactionRecord,
  ContextCompactionScope,
  ConversationMessageRecord,
  ConversationMessageRole,
  GitOperation,
  GitOperationKind,
  GitOperationStatus,
  InferenceRequestRecord,
  InferenceRequestStatus,
  PlannerMessage,
  PlannerMessageRole,
  Project,
  QuestionAnswer,
  QuestionOverride,
  RepoCredential,
  Run,
  RunAgent,
  RunAgentConfig,
  RunArtifactRecord,
  RunCheckpointRecord,
  RunConfirmation,
  RunConfirmationStatus,
  RunEvent,
  RunHistoryFilter,
  RunRepositorySnapshot,
  RunTask,
  RunWorktree,
  RunWorktreeStatus,
  RunWorkspace,
  RunWorkspaceCloneStatus,
  TaskAttempt,
  TaskAttemptStatus,
  TaskEvidence,
  TaskKind,
  TaskUsage,
  TerminalCommandRecord,
  ToolCallRecord,
  ToolCallStatus,
  UsageLedgerEntry,
  WorkingNoteRecord,
} from '../../shared/types';
import { redactRunConfigurationValue, redactText, redactValue } from '../redaction';
import type {
  RepoAccess,
  RepoCredentialKind,
  RepoCredentialStatus,
  RepoPullRequestAccess,
} from '../../shared/repository';
import type { DatabaseConnection } from './database';
import type { RunAgentSnapshot } from '../domain/templates';
import { conflict } from '../errors';
import type { RemediationDecision } from '../../shared/remediation';

interface ProjectRow {
  id: string;
  name: string;
  prd_markdown: string;
  prd_hash: string;
  repo_url: string | null;
  base_branch: string;
  repo_access: 'read' | 'write';
  credential_ref: string | null;
  created_at: string;
  updated_at: string;
}

interface RunRow {
  id: string;
  project_id: string;
  status: RunStatus;
  config_json: string;
  plan_json: string | null;
  plan_version: number;
  approved_plan_version: number | null;
  design_approved_at: string | null;
  remediation_decision_json: string | null;
  config_version: number;
  execution_generation: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  stopped_at: string | null;
  completed_at: string | null;
  error: string | null;
}

interface RunConfigVersionRow {
  id: number;
  run_id: string;
  version: number;
  reason: string;
  config_json: string;
  created_at: string;
}

export interface StoredRunConfigVersion {
  id: number;
  runId: string;
  version: number;
  reason: string;
  config: Record<string, unknown>;
  createdAt: string;
}

interface RunAgentRow {
  id: string;
  run_id: string;
  template_key: string;
  template_name: string;
  display_name: string;
  role: string;
  ordinal: number;
  system_prompt: string;
  tools_json: string;
  permissions_json: string;
  max_turns: number;
  config_hash: string;
  source_path: string;
  status: AgentStatus;
  created_at: string;
}

interface PlannerMessageRow {
  id: number;
  run_id: string;
  role: PlannerMessageRole;
  content: string;
  created_at: string;
}

interface QuestionAnswerRow {
  id: number;
  run_id: string;
  plan_version: number;
  question_id: string;
  answer: string;
  created_at: string;
  updated_at: string;
}

interface QuestionOverrideRow {
  id: number;
  run_id: string;
  plan_version: number;
  reason: string | null;
  created_at: string;
}

interface EventRow {
  seq: number;
  run_id: string;
  type: string;
  agent_id: string | null;
  task_id: string | null;
  payload_json: string;
  created_at: string;
}

interface VmInstanceRow {
  id: string;
  provider: string;
  vm_name: string;
  status: VmStatus;
  ip_address: string | null;
  ssh_user: string | null;
  workspace_root: string | null;
  health_state: VmHealthState;
  last_started_at: string | null;
  last_stopped_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface EnvironmentVariableRow {
  name: string;
  value: string;
  created_at: string;
  updated_at: string;
}

interface EnvironmentSecretRow {
  name: string;
  vm_path: string;
  created_at: string;
  updated_at: string;
}

interface RepoCredentialRow {
  id: string;
  project_id: string;
  credential_kind: RepoCredentialKind;
  access_level: RepoAccess;
  vm_key_path: string | null;
  public_key: string | null;
  status: RepoCredentialStatus;
  pull_request_access: RepoPullRequestAccess;
  created_at: string;
  updated_at: string;
}

interface GitOperationRow {
  id: string;
  run_id: string;
  task_id: string | null;
  operation_kind: GitOperationKind;
  source_branch: string | null;
  target_branch: string | null;
  source_commit: string | null;
  target_commit: string | null;
  pr_number: number | null;
  pr_url: string | null;
  idempotency_key: string;
  status: GitOperationStatus;
  error: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

interface InferenceRequestRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  purpose: string;
  model: string | null;
  request_json: string;
  response_json: string | null;
  status: InferenceRequestStatus;
  finish_reason: string | null;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

interface ConversationMessageRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  session_id: string | null;
  inference_request_id: number | null;
  role: ConversationMessageRole;
  content: string | null;
  name: string | null;
  tool_call_id: string | null;
  tool_calls_json: string;
  created_at: string;
}

interface AgentMessageRow {
  id: number;
  run_id: string;
  sender_agent_id: string | null;
  recipient_agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  content: string;
  created_at: string;
  delivered_at: string | null;
}

interface ToolCallRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  tool_call_id: string;
  tool_name: string;
  arguments_json: string;
  status: ToolCallStatus;
  ok: number | null;
  result_json: string | null;
  output_text: string | null;
  error_text: string | null;
  exit_code: number | null;
  commit_sha: string | null;
  duration_ms: number | null;
  started_at: string;
  completed_at: string | null;
  created_at: string;
}

interface RunCheckpointRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  session_id: string | null;
  label: string;
  tool_call_id: string | null;
  state_json: string;
  created_at: string;
}

interface RunArtifactRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  kind: string;
  name: string;
  media_type: string | null;
  path: string | null;
  content_text: string | null;
  metadata_json: string;
  created_at: string;
}

interface ContextCompactionRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  session_id: string | null;
  scope: ContextCompactionScope;
  summary: string;
  compacted_message_count: number;
  source_message_ids_json: string;
  token_count_before: number;
  token_count_after: number;
  metadata_json: string;
  created_at: string;
}

interface WorkingNoteRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  attempt_id: number | null;
  session_id: string | null;
  note_key: string;
  content: string;
  tags_json: string;
  created_at: string;
  updated_at: string;
}

interface RunWorkspaceRow {
  id: string;
  run_id: string;
  vm_instance_id: string | null;
  repo_url: string;
  base_branch: string;
  base_commit: string | null;
  vm_workspace_path: string;
  clone_status: RunWorkspaceCloneStatus;
  created_at: string;
  updated_at: string;
}

interface RunWorktreeRow {
  id: string;
  run_id: string;
  run_workspace_id: string;
  task_id: string | null;
  branch: string;
  path: string;
  base_commit: string | null;
  status: RunWorktreeStatus;
  created_at: string;
  updated_at: string;
}

interface RunConfirmationRow {
  id: string;
  run_id: string;
  kind: string;
  status: RunConfirmationStatus;
  payload_json: string;
  created_at: string;
  resolved_at: string | null;
}

interface TaskAttemptRow {
  id: number;
  task_id: string;
  attempt_number: number;
  agent_id: string | null;
  status: TaskAttemptStatus;
  started_at: string | null;
  ended_at: string | null;
  inference_usage_json: string;
  result_summary: string | null;
  evidence_json: string;
  error: string | null;
}

interface AgentSessionRow {
  id: string;
  agent_id: string;
  task_id: string | null;
  status: AgentSessionStatus;
  started_at: string;
  stopped_at: string | null;
  last_activity_at: string | null;
}

interface UsageLedgerRow {
  id: number;
  run_id: string;
  agent_id: string | null;
  task_id: string | null;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  request_duration_ms: number | null;
  created_at: string;
}

interface TaskEvidenceRow {
  id: number;
  task_id: string;
  task_attempt_id: number | null;
  kind: string;
  summary: string | null;
  payload_json: string;
  created_at: string;
}

interface TaskRow {
  id: string;
  run_id: string;
  plan_version: number;
  plan_task_id: string;
  task_kind: TaskKind;
  remediation_round: number;
  supersedes_task_id: string | null;
  title: string;
  description: string;
  role: string;
  status: TaskStatus;
  assigned_agent_id: string | null;
  depends_on_json: string;
  requirement_ids_json: string;
  acceptance_criteria_json: string;
  file_scopes_json: string;
  attempt_count: number;
  max_attempts: number;
  branch: string | null;
  worktree_path: string | null;
  base_commit: string | null;
  created_at: string;
  updated_at: string;
  error: string | null;
}

export interface SyntheticTaskInput {
  runId: string;
  planVersion: number;
  planTaskId: string;
  taskKind: Exclude<TaskKind, 'plan'>;
  remediationRound: number;
  supersedesTaskId: string | null;
  title: string;
  description: string;
  role: string;
  dependsOn: string[];
  requirementIds: string[];
  acceptanceCriteria: string[];
  fileScopes: string[];
}

const DEFAULT_TASK_MAX_ATTEMPTS = 3;

function now(): string {
  return new Date().toISOString();
}

function nextTimestamp(previous?: string): string {
  const current = Date.now();
  const previousMs = previous ? Date.parse(previous) : Number.NaN;
  return new Date(
    Number.isFinite(previousMs) && current <= previousMs ? previousMs + 1 : current,
  ).toISOString();
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    prdMarkdown: row.prd_markdown,
    prdHash: row.prd_hash,
    repoUrl: row.repo_url,
    baseBranch: row.base_branch,
    repoAccess: row.repo_access,
    credentialRef: row.credential_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function repositoryFromConfig(configJson: string): RunRepositorySnapshot | null {
  const config = JSON.parse(configJson) as { repository?: RunRepositorySnapshot };
  return config.repository ?? null;
}

function mapRunConfigVersion(row: RunConfigVersionRow): StoredRunConfigVersion {
  const config = JSON.parse(row.config_json) as unknown;
  return {
    id: row.id,
    runId: row.run_id,
    version: row.version,
    reason: row.reason,
    config:
      typeof config === 'object' && config !== null && !Array.isArray(config)
        ? (config as Record<string, unknown>)
        : {},
    createdAt: row.created_at,
  };
}

function remediationDecisionFromJson(value: string | null): RemediationDecision | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<RemediationDecision>;
    if (
      parsed.kind !== 'proceed_without_auto_merge' ||
      parsed.decidedBy !== 'human' ||
      typeof parsed.decidedAt !== 'string'
    ) {
      return null;
    }
    return {
      kind: parsed.kind,
      decidedBy: 'human',
      reason: typeof parsed.reason === 'string' ? parsed.reason : null,
      decidedAt: parsed.decidedAt,
    };
  } catch {
    return null;
  }
}

function mapRun(row: RunRow): Run {
  return {
    id: row.id,
    projectId: row.project_id,
    status: row.status,
    repository: repositoryFromConfig(row.config_json),
    planVersion: row.plan_version,
    approvedPlanVersion: row.approved_plan_version,
    designApprovedAt: row.design_approved_at,
    remediationDecision: remediationDecisionFromJson(row.remediation_decision_json ?? null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    completedAt: row.completed_at,
    error: row.error,
  };
}

function mapAgent(row: RunAgentRow): RunAgent {
  return {
    id: row.id,
    runId: row.run_id,
    templateKey: row.template_key,
    name: row.display_name,
    role: row.role,
    ordinal: row.ordinal,
    status: row.status,
    createdAt: row.created_at,
  };
}

function mapPlannerMessage(row: PlannerMessageRow): PlannerMessage {
  return {
    id: row.id,
    runId: row.run_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
  };
}

function mapQuestionAnswer(row: QuestionAnswerRow): QuestionAnswer {
  return {
    questionId: row.question_id,
    answer: row.answer,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapQuestionOverride(row: QuestionOverrideRow): QuestionOverride {
  return {
    reason: row.reason,
    createdAt: row.created_at,
  };
}

function mapEvent(row: EventRow): RunEvent {
  return {
    seq: row.seq,
    runId: row.run_id,
    type: row.type,
    agentId: row.agent_id,
    taskId: row.task_id,
    payload: JSON.parse(row.payload_json) as unknown,
    createdAt: row.created_at,
  };
}

function mapVmInstance(row: VmInstanceRow): VmInstance {
  return {
    id: row.id,
    provider: row.provider,
    vmName: row.vm_name,
    status: row.status,
    ipAddress: row.ip_address,
    sshUser: row.ssh_user,
    workspaceRoot: row.workspace_root,
    healthState: row.health_state,
    lastStartedAt: row.last_started_at,
    lastStoppedAt: row.last_stopped_at,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEnvironmentVariable(row: EnvironmentVariableRow): EnvironmentVariable {
  return {
    name: row.name,
    value: row.value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEnvironmentSecret(row: EnvironmentSecretRow): EnvironmentSecretSummary {
  return {
    name: row.name,
    vmPath: row.vm_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRepoCredential(row: RepoCredentialRow): RepoCredential {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.credential_kind,
    accessLevel: row.access_level,
    vmKeyPath: row.vm_key_path ?? '',
    publicKey: row.public_key ?? '',
    status: row.status,
    pullRequestAccess: row.pull_request_access ?? 'not_applicable',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapGitOperation(row: GitOperationRow): GitOperation {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.metadata_json) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    kind: row.operation_kind,
    sourceBranch: row.source_branch,
    targetBranch: row.target_branch,
    sourceCommit: row.source_commit,
    targetCommit: row.target_commit,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    error: row.error,
    metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRunWorkspace(row: RunWorkspaceRow): RunWorkspace {
  return {
    id: row.id,
    runId: row.run_id,
    vmInstanceId: row.vm_instance_id,
    repoUrl: row.repo_url,
    baseBranch: row.base_branch,
    baseCommit: row.base_commit,
    vmWorkspacePath: row.vm_workspace_path,
    cloneStatus: row.clone_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRunTask(row: TaskRow): RunTask {
  return {
    id: row.id,
    runId: row.run_id,
    planVersion: row.plan_version,
    planTaskId: row.plan_task_id,
    taskKind: row.task_kind ?? 'plan',
    remediationRound: row.remediation_round ?? 0,
    supersedesTaskId: row.supersedes_task_id ?? null,
    title: row.title,
    description: row.description,
    role: row.role,
    status: row.status,
    assignedAgentId: row.assigned_agent_id,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    requirementIds: JSON.parse(row.requirement_ids_json) as string[],
    acceptanceCriteria: JSON.parse(row.acceptance_criteria_json) as string[],
    fileScopes: JSON.parse(row.file_scopes_json) as string[],
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    branch: row.branch,
    worktreePath: row.worktree_path,
    baseCommit: row.base_commit,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRunWorktree(row: RunWorktreeRow): RunWorktree {
  return {
    id: row.id,
    runId: row.run_id,
    runWorkspaceId: row.run_workspace_id,
    taskId: row.task_id,
    branch: row.branch,
    path: row.path,
    baseCommit: row.base_commit,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRunConfirmation(row: RunConfirmationRow): RunConfirmation {
  const payload = JSON.parse(row.payload_json) as unknown;
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    status: row.status,
    payload:
      typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {},
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function mapTaskAttempt(row: TaskAttemptRow): TaskAttempt {
  return {
    id: row.id,
    taskId: row.task_id,
    attemptNumber: row.attempt_number,
    agentId: row.agent_id,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    inferenceUsage: JSON.parse(row.inference_usage_json) as TaskUsage,
    resultSummary: row.result_summary,
    evidence: JSON.parse(row.evidence_json) as unknown[],
    error: row.error,
  };
}

function mapAgentSession(row: AgentSessionRow): AgentSession {
  return {
    id: row.id,
    agentId: row.agent_id,
    taskId: row.task_id,
    status: row.status,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    lastActivityAt: row.last_activity_at,
  };
}

function mapUsageLedger(row: UsageLedgerRow): UsageLedgerEntry {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
    cachedTokens: row.cached_tokens,
    totalTokens: row.total_tokens,
    requestDurationMs: row.request_duration_ms,
    createdAt: row.created_at,
  };
}

function mapTaskEvidence(row: TaskEvidenceRow): TaskEvidence {
  return {
    id: row.id,
    taskId: row.task_id,
    taskAttemptId: row.task_attempt_id,
    kind: row.kind,
    summary: row.summary,
    payload: JSON.parse(row.payload_json) as unknown,
    createdAt: row.created_at,
  };
}

function mapInferenceRequest(row: InferenceRequestRow): InferenceRequestRecord {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    purpose: row.purpose,
    model: row.model,
    request: JSON.parse(row.request_json) as unknown,
    response: row.response_json ? (JSON.parse(row.response_json) as unknown) : null,
    status: row.status,
    finishReason: row.finish_reason,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
    cachedTokens: row.cached_tokens,
    totalTokens: row.total_tokens,
    durationMs: row.duration_ms,
    error: row.error,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function mapConversationMessage(row: ConversationMessageRow): ConversationMessageRecord {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    sessionId: row.session_id,
    inferenceRequestId: row.inference_request_id,
    role: row.role,
    content: row.content,
    name: row.name,
    toolCallId: row.tool_call_id,
    toolCalls: JSON.parse(row.tool_calls_json) as unknown[],
    createdAt: row.created_at,
  };
}

function mapAgentMessage(row: AgentMessageRow): AgentMessage {
  return {
    id: row.id,
    runId: row.run_id,
    senderAgentId: row.sender_agent_id,
    recipientAgentId: row.recipient_agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    content: row.content,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

function mapToolCall(row: ToolCallRow): ToolCallRecord {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    arguments: JSON.parse(row.arguments_json) as unknown,
    status: row.status,
    ok: row.ok === null ? null : row.ok === 1,
    result: row.result_json ? (JSON.parse(row.result_json) as unknown) : null,
    output: row.output_text,
    error: row.error_text,
    exitCode: row.exit_code,
    commit: row.commit_sha,
    durationMs: row.duration_ms,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapRunCheckpoint(row: RunCheckpointRow): RunCheckpointRecord {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    sessionId: row.session_id,
    label: row.label,
    toolCallId: row.tool_call_id,
    state: JSON.parse(row.state_json) as unknown,
    createdAt: row.created_at,
  };
}

function mapRunArtifact(row: RunArtifactRow): RunArtifactRecord {
  let metadata: unknown = {};
  try {
    metadata = JSON.parse(row.metadata_json) as unknown;
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    kind: row.kind,
    name: row.name,
    mediaType: row.media_type,
    path: row.path,
    content: row.content_text,
    metadata,
    createdAt: row.created_at,
  };
}

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapContextCompaction(row: ContextCompactionRow): ContextCompactionRecord {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.metadata_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    sessionId: row.session_id,
    scope: row.scope,
    summary: row.summary,
    compactedMessageCount: row.compacted_message_count,
    sourceMessageIds: parseJsonArray(row.source_message_ids_json).filter(
      (value): value is number => typeof value === 'number',
    ),
    tokenCountBefore: row.token_count_before,
    tokenCountAfter: row.token_count_after,
    metadata,
    createdAt: row.created_at,
  };
}

function mapWorkingNote(row: WorkingNoteRow): WorkingNoteRecord {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    sessionId: row.session_id,
    key: row.note_key,
    content: row.content,
    tags: parseJsonArray(row.tags_json).filter(
      (value): value is string => typeof value === 'string',
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const EMPTY_TASK_USAGE: TaskUsage = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
};

export class Store {
  private readonly eventListeners = new Map<string, Set<(event: RunEvent) => void>>();

  constructor(readonly db: DatabaseConnection) {}

  createProject(input: {
    id: string;
    name: string;
    prdMarkdown: string;
    prdHash: string;
    repoUrl: string;
    baseBranch: string;
    repoAccess: 'read' | 'write';
    credentialRef: string | null;
  }): Project {
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO projects (
          id, name, prd_markdown, prd_hash, repo_url, base_branch, repo_access,
          credential_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.name,
        input.prdMarkdown,
        input.prdHash,
        input.repoUrl,
        input.baseBranch,
        input.repoAccess,
        input.credentialRef,
        timestamp,
        timestamp,
      );

    const project = this.getProject(input.id);
    if (!project) throw new Error('Project insert failed');
    return project;
  }

  updateProjectRepository(
    projectId: string,
    input: {
      repoUrl?: string | null;
      baseBranch?: string;
      repoAccess?: RepoAccess;
    },
  ): Project {
    const current = this.getProject(projectId);
    if (!current) throw new Error('Project not found for repository update');
    this.db
      .prepare(
        `UPDATE projects
         SET repo_url = ?, base_branch = ?, repo_access = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.repoUrl === undefined ? current.repoUrl : input.repoUrl,
        input.baseBranch ?? current.baseBranch,
        input.repoAccess ?? current.repoAccess,
        now(),
        projectId,
      );
    const project = this.getProject(projectId);
    if (!project) throw new Error('Project not found after repository update');
    return project;
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY created_at DESC')
      .all() as ProjectRow[];
    return rows.map(mapProject);
  }

  createRunWithAgents(input: {
    id: string;
    projectId: string;
    config: unknown;
    roster: RunAgentSnapshot[];
  }): Run {
    const timestamp = now();
    const insertRun = this.db.prepare(
      `INSERT INTO runs (id, project_id, status, config_json, created_at, updated_at)
       VALUES (?, ?, 'draft', ?, ?, ?)`,
    );
    const insertAgent = this.db.prepare(
      `INSERT INTO run_agents (
        id, run_id, template_key, template_name, display_name, role, ordinal, system_prompt,
        tools_json, permissions_json, max_turns, config_hash, source_path, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    this.db.transaction(() => {
      insertRun.run(
        input.id,
        input.projectId,
        JSON.stringify(redactRunConfigurationValue(input.config)),
        timestamp,
        timestamp,
      );
      for (const agent of input.roster) {
        insertAgent.run(
          agent.id,
          input.id,
          agent.templateKey,
          agent.templateName,
          agent.displayName,
          agent.role,
          agent.ordinal,
          agent.systemPrompt,
          JSON.stringify(agent.tools),
          JSON.stringify(agent.permissions),
          agent.maxTurns,
          agent.configHash,
          agent.sourcePath,
          agent.status,
          timestamp,
        );
      }
    })();

    const run = this.getRun(input.id);
    if (!run) throw new Error('Run insert failed');
    return run;
  }

  getRunConfig(runId: string): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT config_json FROM runs WHERE id = ?').get(runId) as
      { config_json: string } | undefined;
    if (!row) return null;
    const config = JSON.parse(row.config_json) as unknown;
    return typeof config === 'object' && config !== null && !Array.isArray(config)
      ? (config as Record<string, unknown>)
      : {};
  }

  stageRunConfiguration(
    runId: string,
    agentCounts: Record<string, number>,
    communicationTopology?: unknown,
  ): Run {
    const current = this.getRunConfig(runId);
    if (!current) throw new Error(`Run not found while staging configuration: ${runId}`);
    const timestamp = now();
    this.db.prepare('UPDATE runs SET config_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(
        redactRunConfigurationValue({
          ...current,
          agentCounts,
          ...(communicationTopology !== undefined ? { communicationTopology } : {}),
        }),
      ),
      timestamp,
      runId,
    );
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after configuration update');
    return run;
  }

  createRunConfigVersion(input: {
    runId: string;
    version: number;
    reason: string;
    config: Record<string, unknown>;
  }): StoredRunConfigVersion {
    const result = this.db
      .prepare(
        `INSERT INTO run_config_versions (run_id, version, reason, config_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.version,
        input.reason,
        JSON.stringify(redactRunConfigurationValue(input.config)),
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM run_config_versions WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as RunConfigVersionRow | undefined;
    if (!row) throw new Error('Run configuration version insert failed');
    return mapRunConfigVersion(row);
  }

  listRunConfigVersions(runId: string): StoredRunConfigVersion[] {
    const rows = this.db
      .prepare('SELECT * FROM run_config_versions WHERE run_id = ? ORDER BY version ASC')
      .all(runId) as RunConfigVersionRow[];
    return rows.map(mapRunConfigVersion);
  }

  /**
   * Atomically records a new effective configuration version, updates the
   * run's current config snapshot, reconciles agent instances (preserving
   * existing identities for matching template slots and retiring removed
   * slots), and bumps non-metadata config state.
   */
  applyRunConfigurationVersion(input: {
    runId: string;
    version: number;
    reason: string;
    config: Record<string, unknown>;
    desiredAgents: RunAgentSnapshot[];
    retiredAgentIds: string[];
  }): { run: Run; inserted: number; updated: number; retired: number } {
    const timestamp = now();
    const serializedConfig = JSON.stringify(redactRunConfigurationValue(input.config));
    const applied = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO run_config_versions (run_id, version, reason, config_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.runId, input.version, input.reason, serializedConfig, timestamp);
      this.db
        .prepare(`UPDATE runs SET config_version = ?, config_json = ?, updated_at = ? WHERE id = ?`)
        .run(input.version, serializedConfig, timestamp, input.runId);

      const findAgent = this.db.prepare('SELECT id FROM run_agents WHERE run_id = ? AND id = ?');
      const updateAgent = this.db.prepare(
        `UPDATE run_agents
         SET template_key = ?, template_name = ?, display_name = ?, role = ?, ordinal = ?,
             system_prompt = ?, tools_json = ?, permissions_json = ?, max_turns = ?,
             config_hash = ?, source_path = ?, status = ?
         WHERE run_id = ? AND id = ?`,
      );
      const insertAgent = this.db.prepare(
        `INSERT INTO run_agents (
          id, run_id, template_key, template_name, display_name, role, ordinal, system_prompt,
          tools_json, permissions_json, max_turns, config_hash, source_path, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let inserted = 0;
      let updated = 0;
      for (const agent of input.desiredAgents) {
        if (findAgent.get(input.runId, agent.id)) {
          updateAgent.run(
            agent.templateKey,
            agent.templateName,
            agent.displayName,
            agent.role,
            agent.ordinal,
            agent.systemPrompt,
            JSON.stringify(agent.tools),
            JSON.stringify(agent.permissions),
            agent.maxTurns,
            agent.configHash,
            agent.sourcePath,
            agent.status,
            input.runId,
            agent.id,
          );
          updated += 1;
        } else {
          insertAgent.run(
            agent.id,
            input.runId,
            agent.templateKey,
            agent.templateName,
            agent.displayName,
            agent.role,
            agent.ordinal,
            agent.systemPrompt,
            JSON.stringify(agent.tools),
            JSON.stringify(agent.permissions),
            agent.maxTurns,
            agent.configHash,
            agent.sourcePath,
            agent.status,
            timestamp,
          );
          inserted += 1;
        }
      }
      const retireAgent = this.db.prepare(
        `UPDATE run_agents SET status = 'retired'
         WHERE run_id = ? AND id = ? AND status <> 'retired'`,
      );
      let retired = 0;
      for (const agentId of input.retiredAgentIds) {
        retired += retireAgent.run(input.runId, agentId).changes;
      }
      return { inserted, updated, retired };
    })();
    const run = this.getRun(input.runId);
    if (!run) throw new Error('Run not found after configuration version apply');
    return { run, ...applied };
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? mapRun(row) : null;
  }

  getRunExecutionGeneration(runId: string): number {
    const row = this.db.prepare('SELECT execution_generation FROM runs WHERE id = ?').get(runId) as
      { execution_generation: number } | undefined;
    return row?.execution_generation ?? 0;
  }

  listRunsForProject(projectId: string): Run[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as RunRow[];
    return rows.map(mapRun);
  }

  findActiveRun(): Run | null {
    const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT * FROM runs WHERE status IN (${placeholders}) ORDER BY created_at ASC LIMIT 1`,
      )
      .get(...ACTIVE_RUN_STATUSES) as RunRow | undefined;
    return row ? mapRun(row) : null;
  }

  listRunAgents(runId: string): RunAgent[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM run_agents WHERE run_id = ? ORDER BY ordinal ASC, role ASC, template_key ASC',
      )
      .all(runId) as RunAgentRow[];
    return rows.map(mapAgent);
  }

  getRunAgentPrompt(runId: string, agentId: string): string | null {
    const row = this.db
      .prepare('SELECT system_prompt FROM run_agents WHERE run_id = ? AND id = ?')
      .get(runId, agentId) as { system_prompt: string } | undefined;
    return row?.system_prompt ?? null;
  }

  getRunAgentConfig(runId: string, agentId: string): RunAgentConfig | null {
    const row = this.db
      .prepare('SELECT * FROM run_agents WHERE run_id = ? AND id = ?')
      .get(runId, agentId) as RunAgentRow | undefined;
    if (!row) return null;
    return {
      ...mapAgent(row),
      systemPrompt: row.system_prompt,
      tools: JSON.parse(row.tools_json) as string[],
      permissions: JSON.parse(row.permissions_json) as string[],
      maxTurns: row.max_turns,
    };
  }

  setRunAgentStatus(agentId: string, status: AgentStatus): RunAgent {
    this.db.prepare('UPDATE run_agents SET status = ? WHERE id = ?').run(status, agentId);
    const row = this.db.prepare('SELECT * FROM run_agents WHERE id = ?').get(agentId) as
      RunAgentRow | undefined;
    if (!row) throw new Error('Run agent not found after status update');
    return mapAgent(row);
  }

  listPlannerMessages(runId: string): PlannerMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM planner_messages WHERE run_id = ? ORDER BY id ASC')
      .all(runId) as PlannerMessageRow[];
    return rows.map(mapPlannerMessage);
  }

  appendPlannerMessage(input: {
    runId: string;
    role: PlannerMessageRole;
    content: string;
  }): PlannerMessage {
    const result = this.db
      .prepare(
        `INSERT INTO planner_messages (run_id, role, content, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(input.runId, input.role, redactText(input.content), now());

    const row = this.db
      .prepare('SELECT * FROM planner_messages WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as PlannerMessageRow | undefined;
    if (!row) throw new Error('Planner message insert failed');
    return mapPlannerMessage(row);
  }

  getPlan(runId: string): Plan | null {
    const row = this.db.prepare('SELECT plan_json FROM runs WHERE id = ?').get(runId) as
      { plan_json: string | null } | undefined;
    if (!row?.plan_json) return null;
    return planSchema.parse(JSON.parse(row.plan_json) as unknown);
  }

  savePlan(runId: string, plan: Plan, status: RunStatus = 'plan_review'): Run {
    const timestamp = now();
    const planJson = JSON.stringify(redactValue(plan));
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE runs
           SET plan_json = ?, plan_version = ?, approved_plan_version = NULL,
               design_approved_at = NULL, status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(planJson, plan.version, status, timestamp, runId);
      this.db
        .prepare(
          `INSERT INTO plan_versions (run_id, version, plan_json, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(runId, plan.version, planJson, timestamp);
    })();

    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after plan save');
    return run;
  }

  listQuestionAnswers(runId: string, planVersion: number): QuestionAnswer[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM question_answers
         WHERE run_id = ? AND plan_version = ?
         ORDER BY id ASC`,
      )
      .all(runId, planVersion) as QuestionAnswerRow[];
    return rows.map(mapQuestionAnswer);
  }

  saveQuestionAnswer(input: {
    runId: string;
    planVersion: number;
    questionId: string;
    answer: string;
  }): QuestionAnswer {
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO question_answers (
          run_id, plan_version, question_id, answer, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, plan_version, question_id) DO UPDATE SET
          answer = excluded.answer,
          updated_at = excluded.updated_at`,
      )
      .run(input.runId, input.planVersion, input.questionId, input.answer, timestamp, timestamp);
    const row = this.db
      .prepare(
        `SELECT * FROM question_answers
         WHERE run_id = ? AND plan_version = ? AND question_id = ?`,
      )
      .get(input.runId, input.planVersion, input.questionId) as QuestionAnswerRow | undefined;
    if (!row) throw new Error('Question answer not found after save');
    return mapQuestionAnswer(row);
  }

  getQuestionOverride(runId: string, planVersion: number): QuestionOverride | null {
    const row = this.db
      .prepare('SELECT * FROM question_overrides WHERE run_id = ? AND plan_version = ?')
      .get(runId, planVersion) as QuestionOverrideRow | undefined;
    return row ? mapQuestionOverride(row) : null;
  }

  saveQuestionOverride(input: {
    runId: string;
    planVersion: number;
    reason: string | null;
  }): QuestionOverride {
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO question_overrides (run_id, plan_version, reason, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, plan_version) DO UPDATE SET
           reason = excluded.reason`,
      )
      .run(input.runId, input.planVersion, input.reason, timestamp);
    const override = this.getQuestionOverride(input.runId, input.planVersion);
    if (!override) throw new Error('Question override not found after save');
    return override;
  }

  approvePlan(runId: string, version: number): Run {
    const timestamp = now();
    this.db
      .prepare(
        `UPDATE runs
         SET status = 'approved', approved_plan_version = ?, design_approved_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(version, timestamp, timestamp, runId);
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after plan approval');
    return run;
  }

  startRun(runId: string): Run {
    const timestamp = now();
    this.db
      .prepare(
        `UPDATE runs
         SET status = 'planning', started_at = COALESCE(started_at, ?), stopped_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(timestamp, timestamp, runId);
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after start');
    return run;
  }

  resumeRun(runId: string, status: RunStatus): Run {
    const timestamp = now();
    this.db
      .prepare(`UPDATE runs SET status = ?, stopped_at = NULL, updated_at = ? WHERE id = ?`)
      .run(status, timestamp, runId);
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after resume');
    return run;
  }

  stopRun(runId: string): Run {
    const timestamp = now();
    this.db
      .prepare(`UPDATE runs SET status = 'stopped', stopped_at = ?, updated_at = ? WHERE id = ?`)
      .run(timestamp, timestamp, runId);
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after stop');
    return run;
  }

  /**
   * Explicit user acceptance: compare-and-set from waiting_for_user to
   * completed and append the audit event atomically. Returns null when the
   * run is no longer waiting for acceptance.
   */
  completeRun(runId: string, note: string | null): Run | null {
    const timestamp = now();
    const completed = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE runs
           SET status = 'completed', completed_at = ?, updated_at = ?, error = NULL
           WHERE id = ? AND status = 'waiting_for_user'`,
        )
        .run(timestamp, timestamp, runId);
      if (result.changes === 0) return false;
      this.appendEvent({
        runId,
        type: 'run.completed',
        payload: {
          acceptedBy: 'user',
          note,
          completedAt: timestamp,
        },
      });
      return true;
    })();
    if (!completed) return null;
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after completion');
    return run;
  }

  /**
   * Records a durable human decision for a run stopped for human consultation
   * after remediation exhaustion. The decision, conditional status transition,
   * and audit event are committed atomically. The transition is evaluated
   * against the row's current status so a concurrent stop is never revived,
   * and the audit event records the actual statuses in the same transaction.
   */
  recordRemediationDecision(input: {
    runId: string;
    decision: RemediationDecision;
    event: {
      type: string;
      payload: Record<string, unknown>;
    };
  }): { run: Run; event: RunEvent } | null {
    const timestamp = now();
    const recorded = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE runs
           SET remediation_decision_json = ?,
               status = CASE WHEN status = 'waiting_for_user' THEN 'approved' ELSE status END,
               error = NULL, updated_at = ?
           WHERE id = ? AND remediation_decision_json IS NULL
             AND status IN ('waiting_for_user', 'stopped')`,
        )
        .run(JSON.stringify(input.decision), timestamp, input.runId);
      if (result.changes === 0) return null;
      const row = this.db.prepare('SELECT status FROM runs WHERE id = ?').get(input.runId) as
        { status: RunStatus } | undefined;
      if (!row) throw new Error('Run not found after remediation decision');
      const nextStatus = row.status;
      const previousStatus: RunStatus = nextStatus === 'approved' ? 'waiting_for_user' : nextStatus;
      const event = this.appendEvent({
        runId: input.runId,
        type: input.event.type,
        payload: {
          ...input.event.payload,
          previousStatus,
          nextStatus,
        },
      });
      return { event };
    })();
    if (!recorded) return null;
    const run = this.getRun(input.runId);
    if (!run) throw new Error('Run not found after remediation decision');
    return { run, event: recorded.event };
  }

  /**
   * Materializes the approved plan into durable task rows and moves the run
   * into execution. The run update is a compare-and-set on `approved`, so a
   * concurrent start cannot double-flip the run or duplicate events. Returns
   * null when another caller already transitioned it.
   */
  startExecution(runId: string, plan: Plan): Run | null {
    const timestamp = now();
    const insertTask = this.db.prepare(
      `INSERT INTO tasks (
        id, run_id, plan_version, plan_task_id, title, description, role, status,
        depends_on_json, requirement_ids_json, acceptance_criteria_json, file_scopes_json,
        attempt_count, max_attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(run_id, plan_task_id) DO NOTHING`,
    );
    const updateRun = this.db.prepare(
      `UPDATE runs
       SET status = 'executing', error = NULL,
           execution_generation = execution_generation + 1, updated_at = ?
       WHERE id = ? AND status = 'approved'`,
    );

    const started = this.db.transaction(() => {
      const result = updateRun.run(timestamp, runId);
      if (result.changes === 0) return false;
      for (const task of plan.tasks) {
        insertTask.run(
          randomUUID(),
          runId,
          plan.version,
          task.id,
          task.title,
          task.description,
          task.role,
          JSON.stringify(task.dependsOn),
          JSON.stringify(task.requirementIds),
          JSON.stringify(task.acceptanceCriteria),
          JSON.stringify(task.fileScopes),
          DEFAULT_TASK_MAX_ATTEMPTS,
          timestamp,
          timestamp,
        );
      }
      return true;
    })();

    if (!started) return null;
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after execution start');
    return run;
  }

  /**
   * Restarts execution for a waiting run after PR-feedback remediation tasks
   * were created. Bumping the generation supersedes any previous scheduler
   * generation while keeping the existing tasks intact.
   */
  restartExecutionForRemediation(runId: string): Run | null {
    const timestamp = now();
    const result = this.db
      .prepare(
        `UPDATE runs
         SET status = 'executing', error = NULL,
             execution_generation = execution_generation + 1, updated_at = ?
         WHERE id = ? AND status = 'waiting_for_user'`,
      )
      .run(timestamp, runId);
    if (result.changes === 0) return null;
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after restarting execution for remediation');
    return run;
  }

  listRunTasks(runId: string): RunTask[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as TaskRow[];
    return rows.map(mapRunTask);
  }

  getTask(id: string): RunTask | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? mapRunTask(row) : null;
  }

  /**
   * Atomically inserts orchestrator-owned follow-up tasks such as a
   * remediation task and its re-review task. Either all rows are persisted or
   * none are, so a crash cannot leave a half-created remediation round.
   */
  createSyntheticTasks(inputs: SyntheticTaskInput[]): RunTask[] {
    if (inputs.length === 0) return [];
    const timestamp = now();
    const ids: string[] = [];
    const insert = this.db.prepare(
      `INSERT INTO tasks (
        id, run_id, plan_version, plan_task_id, task_kind, remediation_round,
        supersedes_task_id, title, description, role, status, depends_on_json,
        requirement_ids_json, acceptance_criteria_json, file_scopes_json,
        attempt_count, max_attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, 0, ?, ?, ?)`,
    );

    this.db.transaction(() => {
      for (const input of inputs) {
        const id = randomUUID();
        insert.run(
          id,
          input.runId,
          input.planVersion,
          input.planTaskId,
          input.taskKind,
          input.remediationRound,
          input.supersedesTaskId,
          redactText(input.title),
          redactText(input.description),
          input.role,
          JSON.stringify(input.dependsOn),
          JSON.stringify(input.requirementIds),
          JSON.stringify(input.acceptanceCriteria.map((criterion) => redactText(criterion))),
          JSON.stringify(input.fileScopes),
          DEFAULT_TASK_MAX_ATTEMPTS,
          timestamp,
          timestamp,
        );
        ids.push(id);
      }
    })();

    return ids.map((id) => {
      const task = this.getTask(id);
      if (!task) throw new Error(`Task not found after synthetic creation: ${id}`);
      return task;
    });
  }

  listRunWorktrees(runId: string): RunWorktree[] {
    const rows = this.db
      .prepare('SELECT * FROM run_worktrees WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as RunWorktreeRow[];
    return rows.map(mapRunWorktree);
  }

  getRunWorktree(runId: string, branch: string): RunWorktree | null {
    const row = this.db
      .prepare('SELECT * FROM run_worktrees WHERE run_id = ? AND branch = ?')
      .get(runId, branch) as RunWorktreeRow | undefined;
    return row ? mapRunWorktree(row) : null;
  }

  /**
   * Records a run or task worktree. A ready task worktree also stamps its
   * branch, path, and base commit onto the task in the same transaction.
   */
  upsertRunWorktree(input: {
    runId: string;
    runWorkspaceId: string;
    taskId: string | null;
    branch: string;
    path: string;
    baseCommit: string | null;
    status: RunWorktreeStatus;
  }): RunWorktree {
    const timestamp = now();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO run_worktrees (
            id, run_id, run_workspace_id, task_id, branch, path, base_commit, status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id, branch) DO UPDATE SET
            run_workspace_id = excluded.run_workspace_id,
            task_id = excluded.task_id,
            path = excluded.path,
            base_commit = excluded.base_commit,
            status = excluded.status,
            updated_at = excluded.updated_at
          WHERE run_worktrees.status <> 'ready' OR excluded.status = 'ready'`,
        )
        .run(
          randomUUID(),
          input.runId,
          input.runWorkspaceId,
          input.taskId,
          input.branch,
          input.path,
          input.baseCommit,
          input.status,
          timestamp,
          timestamp,
        );

      if (input.taskId && input.status === 'ready') {
        const result = this.db
          .prepare(
            `UPDATE tasks
             SET branch = ?, worktree_path = ?, base_commit = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(input.branch, input.path, input.baseCommit, timestamp, input.taskId);
        if (result.changes === 0) {
          throw new Error(`Task not found while recording worktree: ${input.taskId}`);
        }
      }
    })();

    const worktree = this.getRunWorktree(input.runId, input.branch);
    if (!worktree) throw new Error('Run worktree upsert failed');
    return worktree;
  }

  /**
   * Explicitly invalidates a ready worktree so a later attempt can recreate
   * it. Normal upserts never downgrade a ready row.
   */
  markRunWorktreeError(runId: string, branch: string): RunWorktree | null {
    this.db
      .prepare(
        `UPDATE run_worktrees SET status = 'error', updated_at = ?
         WHERE run_id = ? AND branch = ?`,
      )
      .run(now(), runId, branch);
    return this.getRunWorktree(runId, branch);
  }

  /**
   * Records that a merged task worktree and its local branch were removed.
   * The row is retained for audit while the task is no longer considered ready.
   */
  markRunWorktreeRemoved(runId: string, branch: string): RunWorktree | null {
    this.db
      .prepare(
        `UPDATE run_worktrees SET status = 'removed', updated_at = ?
         WHERE run_id = ? AND branch = ?`,
      )
      .run(now(), runId, branch);
    return this.getRunWorktree(runId, branch);
  }

  createRunConfirmation(input: {
    runId: string;
    kind: string;
    payload: Record<string, unknown>;
  }): RunConfirmation {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO confirmations (id, run_id, kind, status, payload_json, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, input.runId, input.kind, JSON.stringify(redactValue(input.payload)), now());
    const confirmation = this.getRunConfirmation(id);
    if (!confirmation) throw new Error('Run confirmation insert failed');
    return confirmation;
  }

  getRunConfirmation(id: string): RunConfirmation | null {
    const row = this.db.prepare('SELECT * FROM confirmations WHERE id = ?').get(id) as
      RunConfirmationRow | undefined;
    return row ? mapRunConfirmation(row) : null;
  }

  listRunConfirmations(runId: string): RunConfirmation[] {
    const rows = this.db
      .prepare('SELECT * FROM confirmations WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(runId) as RunConfirmationRow[];
    return rows.map(mapRunConfirmation);
  }

  invalidatePendingWorktreeCleanupConfirmations(
    runId: string,
    reason: string,
    taskId?: string,
  ): number {
    const timestamp = now();
    const result = taskId
      ? this.db
          .prepare(
            `UPDATE confirmations
             SET status = 'cancelled',
                 payload_json = json_set(payload_json, '$.invalidatedReason', ?),
                 resolved_at = ?
             WHERE run_id = ? AND status = 'pending' AND kind = 'worktree_cleanup'
               AND json_extract(payload_json, '$.taskId') = ?`,
          )
          .run(reason, timestamp, runId, taskId)
      : this.db
          .prepare(
            `UPDATE confirmations
             SET status = 'cancelled',
                 payload_json = json_set(payload_json, '$.invalidatedReason', ?),
                 resolved_at = ?
             WHERE run_id = ? AND status = 'pending' AND kind = 'worktree_cleanup'`,
          )
          .run(reason, timestamp, runId);
    return result.changes;
  }

  /**
   * Atomically records post-VM cleanup bookkeeping: worktree removal, task
   * evidence, and the removal event. A crash can no longer persist one without
   * the others.
   */
  recordPreservedWorktreeCleanup(input: {
    runId: string;
    taskId: string;
    branch: string;
    path: string;
    attemptId: number | null;
    confirmationId: string;
  }): TaskEvidence {
    return this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE run_worktrees SET status = 'removed', updated_at = ?
           WHERE run_id = ? AND branch = ?`,
        )
        .run(now(), input.runId, input.branch);
      const evidence = this.appendTaskEvidence({
        taskId: input.taskId,
        taskAttemptId: input.attemptId,
        kind: 'worktree_cleanup',
        summary: `Removed preserved task worktree ${input.path} and local branch ${input.branch}`,
        payload: {
          branch: input.branch,
          path: input.path,
          manual: true,
          confirmationId: input.confirmationId,
        },
      });
      this.appendEvent({
        runId: input.runId,
        taskId: input.taskId,
        type: 'run.task.worktree_removed',
        payload: {
          branch: input.branch,
          path: input.path,
          mergeCommit: null,
          manual: true,
          confirmationId: input.confirmationId,
        },
      });
      return evidence;
    })();
  }

  /**
   * Repairs the crash window between worktree removal and confirmation
   * resolution. A pending cleanup confirmation whose worktree is already
   * removed (or whose cleanup evidence exists) is resolved as confirmed, and
   * any missing idempotent cleanup evidence/removal event is synthesized from
   * the confirmation payload in the same transaction.
   */
  reconcilePendingWorktreeCleanupConfirmations(runId?: string): number {
    const rows = (
      runId
        ? this.db
            .prepare(
              `SELECT * FROM confirmations
               WHERE run_id = ? AND status = 'pending' AND kind = 'worktree_cleanup'
               ORDER BY rowid ASC`,
            )
            .all(runId)
        : this.db
            .prepare(
              `SELECT * FROM confirmations
               WHERE status = 'pending' AND kind = 'worktree_cleanup'
               ORDER BY rowid ASC`,
            )
            .all()
    ) as RunConfirmationRow[];
    let reconciled = 0;
    for (const row of rows) {
      const confirmation = mapRunConfirmation(row);
      const worktreeId =
        typeof confirmation.payload.worktreeId === 'string'
          ? confirmation.payload.worktreeId
          : null;
      const worktree = worktreeId
        ? (this.db
            .prepare('SELECT * FROM run_worktrees WHERE id = ? AND run_id = ?')
            .get(worktreeId, confirmation.runId) as RunWorktreeRow | undefined)
        : undefined;
      const existingEvidence = this.db
        .prepare(
          `SELECT id FROM task_evidence
           WHERE kind = 'worktree_cleanup'
             AND json_extract(payload_json, '$.confirmationId') = ?
           LIMIT 1`,
        )
        .get(confirmation.id) as { id: number } | undefined;
      const removed = worktree?.status === 'removed';
      if (!removed && !existingEvidence) continue;
      const result = {
        branch:
          worktree?.branch ??
          (typeof confirmation.payload.branch === 'string' ? confirmation.payload.branch : ''),
        path:
          worktree?.path ??
          (typeof confirmation.payload.path === 'string' ? confirmation.payload.path : ''),
        removed: true,
        alreadyRemoved: false,
      };
      const taskId =
        (typeof confirmation.payload.taskId === 'string' ? confirmation.payload.taskId : null) ??
        worktree?.task_id ??
        null;
      const resolved = this.db.transaction(() => {
        if (removed && !existingEvidence && taskId) {
          const latestAttempt = this.db
            .prepare(
              `SELECT id FROM task_attempts WHERE task_id = ?
               ORDER BY attempt_number DESC LIMIT 1`,
            )
            .get(taskId) as { id: number } | undefined;
          this.appendTaskEvidence({
            taskId,
            taskAttemptId: latestAttempt?.id ?? null,
            kind: 'worktree_cleanup',
            summary: `Removed preserved task worktree ${result.path} and local branch ${result.branch}`,
            payload: {
              branch: result.branch,
              path: result.path,
              manual: true,
              confirmationId: confirmation.id,
              reconciled: true,
            },
          });
        }
        const existingEvent = this.db
          .prepare(
            `SELECT seq FROM events
             WHERE run_id = ? AND type = 'run.task.worktree_removed'
               AND json_extract(payload_json, '$.confirmationId') = ?
             LIMIT 1`,
          )
          .get(confirmation.runId, confirmation.id) as { seq: number } | undefined;
        if (!existingEvent) {
          this.appendEvent({
            runId: confirmation.runId,
            taskId,
            type: 'run.task.worktree_removed',
            payload: {
              branch: result.branch,
              path: result.path,
              mergeCommit: null,
              manual: true,
              confirmationId: confirmation.id,
              reconciled: true,
            },
          });
        }
        return this.resolveRunConfirmation(confirmation.id, 'confirmed', { result });
      })();
      if (resolved) reconciled += 1;
    }
    return reconciled;
  }

  resolveRunConfirmation(
    id: string,
    status: Exclude<RunConfirmationStatus, 'pending'>,
    payloadPatch: Record<string, unknown> = {},
  ): RunConfirmation | null {
    const existing = this.getRunConfirmation(id);
    if (!existing || existing.status !== 'pending') return null;
    const payload = redactValue({ ...existing.payload, ...payloadPatch });
    const result = this.db
      .prepare(
        `UPDATE confirmations
         SET status = ?, payload_json = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(status, JSON.stringify(payload), now(), id);
    if (result.changes === 0) return null;
    return this.getRunConfirmation(id);
  }

  getTaskAttempt(id: number): TaskAttempt | null {
    const row = this.db.prepare('SELECT * FROM task_attempts WHERE id = ?').get(id) as
      TaskAttemptRow | undefined;
    return row ? mapTaskAttempt(row) : null;
  }

  listTaskAttempts(taskId: string): TaskAttempt[] {
    const rows = this.db
      .prepare('SELECT * FROM task_attempts WHERE task_id = ? ORDER BY attempt_number ASC')
      .all(taskId) as TaskAttemptRow[];
    return rows.map(mapTaskAttempt);
  }

  countFailedTaskAttempts(taskId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM task_attempts WHERE task_id = ? AND status = 'failed'`,
      )
      .get(taskId) as { count: number };
    return row.count;
  }

  listTaskEvidence(taskId: string): TaskEvidence[] {
    const rows = this.db
      .prepare('SELECT * FROM task_evidence WHERE task_id = ? ORDER BY id ASC')
      .all(taskId) as TaskEvidenceRow[];
    return rows.map(mapTaskEvidence);
  }

  listUsageLedger(runId: string): UsageLedgerEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM usage_ledger WHERE run_id = ? ORDER BY id ASC')
      .all(runId) as UsageLedgerRow[];
    return rows.map(mapUsageLedger);
  }

  /**
   * Atomically claims a task and an idle agent. The task status/attempt guard
   * prevents double dispatch, and the agent guard prevents two tasks from
   * claiming the same idle agent.
   *
   * `attempt_count` increments for every attempt, including stopped ones, so
   * it tracks attempt numbering/history and can exceed `max_attempts` after
   * repeated stops. Retry exhaustion is intentionally measured by
   * `countFailedTaskAttempts()`, not this counter.
   */
  createTaskAttempt(input: { taskId: string; agentId: string }): TaskAttempt {
    const timestamp = now();
    let attemptId = 0;

    this.db.transaction(() => {
      const task = this.db
        .prepare('SELECT run_id, attempt_count, status FROM tasks WHERE id = ?')
        .get(input.taskId) as
        { run_id: string; attempt_count: number; status: TaskStatus } | undefined;
      if (!task || (task.status !== 'queued' && task.status !== 'failed')) {
        throw conflict(
          'TASK_NOT_RUNNABLE',
          `Task ${input.taskId} is not queued or failed and cannot be claimed`,
        );
      }

      const attemptNumber = task.attempt_count + 1;
      const taskClaim = this.db
        .prepare(
          `UPDATE tasks
           SET attempt_count = ?, status = 'running', assigned_agent_id = ?,
               error = NULL, updated_at = ?
           WHERE id = ? AND status IN ('queued', 'failed') AND attempt_count = ?`,
        )
        .run(attemptNumber, input.agentId, timestamp, input.taskId, task.attempt_count);
      if (taskClaim.changes === 0) {
        throw conflict('TASK_NOT_RUNNABLE', `Task ${input.taskId} was claimed by another runtime`);
      }

      const invalidated = this.invalidatePendingWorktreeCleanupConfirmations(
        task.run_id,
        'Task was retried after the cleanup confirmation was requested',
        input.taskId,
      );
      if (invalidated > 0) {
        this.appendEvent({
          runId: task.run_id,
          taskId: input.taskId,
          type: 'run.worktree.cleanup_invalidated',
          payload: {
            count: invalidated,
            reason: 'Task was retried after the cleanup confirmation was requested',
          },
        });
      }

      const agentClaim = this.db
        .prepare(`UPDATE run_agents SET status = 'running' WHERE id = ? AND status = 'idle'`)
        .run(input.agentId);
      if (agentClaim.changes === 0) {
        throw conflict('AGENT_BUSY', `Agent ${input.agentId} is no longer idle`);
      }

      const result = this.db
        .prepare(
          `INSERT INTO task_attempts (
            task_id, attempt_number, agent_id, status, started_at, inference_usage_json, evidence_json
          ) VALUES (?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(
          input.taskId,
          attemptNumber,
          input.agentId,
          timestamp,
          JSON.stringify(EMPTY_TASK_USAGE),
          JSON.stringify([]),
        );
      attemptId = Number(result.lastInsertRowid);
    })();

    const attempt = this.getTaskAttempt(attemptId);
    if (!attempt) throw new Error('Task attempt insert failed');
    return attempt;
  }

  finishTaskAttempt(
    id: number,
    input: {
      status: TaskAttemptStatus;
      usage: TaskUsage;
      resultSummary: string | null;
      evidence: unknown[];
      error: string | null;
    },
  ): TaskAttempt {
    this.db
      .prepare(
        `UPDATE task_attempts
         SET status = ?, ended_at = ?, inference_usage_json = ?, result_summary = ?,
             evidence_json = ?, error = ?
         WHERE id = ?`,
      )
      .run(
        input.status,
        now(),
        JSON.stringify(input.usage),
        input.resultSummary === null ? null : redactText(input.resultSummary),
        JSON.stringify(redactValue(input.evidence)),
        input.error === null ? null : redactText(input.error),
        id,
      );
    const attempt = this.getTaskAttempt(id);
    if (!attempt) throw new Error('Task attempt not found after update');
    return attempt;
  }

  startAgentSession(input: { agentId: string; taskId: string | null }): AgentSession {
    const id = randomUUID();
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO agent_sessions (id, agent_id, task_id, status, started_at, last_activity_at)
         VALUES (?, ?, ?, 'running', ?, ?)`,
      )
      .run(id, input.agentId, input.taskId, timestamp, timestamp);
    const session = this.getAgentSession(id);
    if (!session) throw new Error('Agent session insert failed');
    return session;
  }

  getAgentSession(id: string): AgentSession | null {
    const row = this.db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(id) as
      AgentSessionRow | undefined;
    return row ? mapAgentSession(row) : null;
  }

  touchAgentSession(id: string): void {
    this.db.prepare('UPDATE agent_sessions SET last_activity_at = ? WHERE id = ?').run(now(), id);
  }

  finishAgentSession(id: string, status: AgentSessionStatus): AgentSession {
    const timestamp = now();
    this.db
      .prepare(
        `UPDATE agent_sessions SET status = ?, stopped_at = ?, last_activity_at = ?
         WHERE id = ?`,
      )
      .run(status, timestamp, timestamp, id);
    const session = this.getAgentSession(id);
    if (!session) throw new Error('Agent session not found after update');
    return session;
  }

  appendUsage(input: {
    runId: string;
    agentId: string | null;
    taskId: string | null;
    model: string | null;
    usage: TaskUsage;
    requestDurationMs: number | null;
  }): UsageLedgerEntry {
    const result = this.db
      .prepare(
        `INSERT INTO usage_ledger (
          run_id, agent_id, task_id, model, input_tokens, output_tokens, reasoning_tokens,
          cached_tokens, total_tokens, request_duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId,
        input.taskId,
        input.model,
        input.usage.inputTokens,
        input.usage.outputTokens,
        input.usage.reasoningTokens,
        input.usage.cachedTokens,
        input.usage.totalTokens,
        input.requestDurationMs,
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM usage_ledger WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as UsageLedgerRow | undefined;
    if (!row) throw new Error('Usage ledger insert failed');
    return mapUsageLedger(row);
  }

  appendTaskEvidence(input: {
    taskId: string;
    taskAttemptId: number | null;
    kind: string;
    summary: string | null;
    payload: unknown;
  }): TaskEvidence {
    const result = this.db
      .prepare(
        `INSERT INTO task_evidence (task_id, task_attempt_id, kind, summary, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.taskAttemptId,
        input.kind,
        input.summary === null ? null : redactText(input.summary),
        JSON.stringify(redactValue(input.payload ?? null)),
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM task_evidence WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as TaskEvidenceRow | undefined;
    if (!row) throw new Error('Task evidence insert failed');
    return mapTaskEvidence(row);
  }

  setTaskStatus(taskId: string, status: TaskStatus, error: string | null = null): RunTask {
    this.db
      .prepare('UPDATE tasks SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, error === null ? null : redactText(error), now(), taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error('Task not found after status update');
    return task;
  }

  /**
   * Compare-and-set run status transition. Returns null when the run is no
   * longer in `fromStatus`, so a late scheduler completion cannot overwrite a
   * user stop or another transition.
   */
  setRunStatus(
    runId: string,
    status: RunStatus,
    input: { fromStatus: RunStatus; error?: string | null },
  ): Run | null {
    const timestamp = now();
    const result = this.db
      .prepare(
        `UPDATE runs SET status = ?, error = ?, updated_at = ?
         WHERE id = ? AND status = ?`,
      )
      .run(
        status,
        input.error ? redactText(input.error) : (input.error ?? null),
        timestamp,
        runId,
        input.fromStatus,
      );
    if (result.changes === 0) return null;
    const run = this.getRun(runId);
    if (!run) throw new Error('Run not found after status update');
    return run;
  }

  /**
   * Resets rows left running by a server crash. Interrupted tasks become
   * queued for retry when attempts remain, otherwise failed. The run returns
   * to approved so a user must explicitly restart execution; startup does not
   * silently resume paid inference work.
   */
  reconcileInterruptedRuns(): {
    runs: number;
    tasks: number;
    attempts: number;
    sessions: number;
    agents: number;
    inferenceRequests: number;
    toolCalls: number;
  } {
    const runs = this.db.prepare(`SELECT id FROM runs WHERE status = 'executing'`).all() as {
      id: string;
    }[];
    const totals = {
      runs: 0,
      tasks: 0,
      attempts: 0,
      sessions: 0,
      agents: 0,
      inferenceRequests: 0,
      toolCalls: 0,
    };

    for (const run of runs) {
      const timestamp = now();
      this.db.transaction(() => {
        const attempted = this.db
          .prepare(
            `UPDATE task_attempts
             SET status = 'failed', ended_at = ?, error = ?
             WHERE status = 'running'
               AND task_id IN (SELECT id FROM tasks WHERE run_id = ?)`,
          )
          .run(timestamp, 'Interrupted by server restart', run.id);

        const runningTasks = this.db
          .prepare(
            `SELECT id, max_attempts FROM tasks
                    WHERE run_id = ? AND status = 'running'`,
          )
          .all(run.id) as { id: string; max_attempts: number }[];

        for (const task of runningTasks) {
          const failed = this.db
            .prepare(
              `SELECT COUNT(*) AS count FROM task_attempts
               WHERE task_id = ? AND status = 'failed'`,
            )
            .get(task.id) as { count: number };
          const status: TaskStatus = failed.count < task.max_attempts ? 'queued' : 'failed';
          this.db
            .prepare('UPDATE tasks SET status = ?, error = ?, updated_at = ? WHERE id = ?')
            .run(status, 'Interrupted by server restart', timestamp, task.id);
        }
        const sessions = this.db
          .prepare(
            `UPDATE agent_sessions
             SET status = 'failed', stopped_at = ?, last_activity_at = ?
             WHERE status = 'running'
               AND task_id IN (SELECT id FROM tasks WHERE run_id = ?)`,
          )
          .run(timestamp, timestamp, run.id);
        const agents = this.db
          .prepare(`UPDATE run_agents SET status = 'idle' WHERE run_id = ? AND status = 'running'`)
          .run(run.id);
        const inferenceRequests = this.db
          .prepare(
            `UPDATE inference_requests
             SET status = 'failed', error = COALESCE(error, ?), completed_at = ?
             WHERE run_id = ? AND status = 'running'`,
          )
          .run('Interrupted by server restart', timestamp, run.id);
        const toolCalls = this.db
          .prepare(
            `UPDATE tool_calls
             SET status = 'failed', ok = 0, error_text = COALESCE(error_text, ?), completed_at = ?
             WHERE run_id = ? AND status = 'running'`,
          )
          .run('Interrupted by server restart', timestamp, run.id);
        const runUpdate = this.db
          .prepare(
            `UPDATE runs
             SET status = 'approved', error = ?, updated_at = ?
             WHERE id = ? AND status = 'executing'`,
          )
          .run(
            'Execution interrupted by server restart; restart execution to continue',
            timestamp,
            run.id,
          );

        totals.inferenceRequests += inferenceRequests.changes;
        totals.toolCalls += toolCalls.changes;
        if (runUpdate.changes > 0) {
          totals.runs += 1;
          totals.tasks += runningTasks.length;
          totals.attempts += attempted.changes;
          totals.sessions += sessions.changes;
          totals.agents += agents.changes;
          this.appendEvent({
            runId: run.id,
            type: 'run.recovery.reconciled',
            payload: {
              tasks: runningTasks.length,
              attempts: attempted.changes,
              sessions: sessions.changes,
              agents: agents.changes,
              inferenceRequests: inferenceRequests.changes,
              toolCalls: toolCalls.changes,
              nextStatus: 'approved',
            },
          });
        }
      })();
    }

    // Planner inference/tool work can be interrupted while the run is still in
    // a planning status, so reconcile observability rows for any remaining run.
    const executingIds = new Set(runs.map((run) => run.id));
    const otherRuns = this.db
      .prepare(
        `SELECT DISTINCT run_id FROM inference_requests WHERE status = 'running'
         UNION
         SELECT DISTINCT run_id FROM tool_calls WHERE status = 'running'`,
      )
      .all() as { run_id: string }[];
    for (const row of otherRuns) {
      if (executingIds.has(row.run_id)) continue;
      const timestamp = now();
      this.db.transaction(() => {
        const inferenceRequests = this.db
          .prepare(
            `UPDATE inference_requests
             SET status = 'failed', error = COALESCE(error, ?), completed_at = ?
             WHERE run_id = ? AND status = 'running'`,
          )
          .run('Interrupted by server restart', timestamp, row.run_id);
        const toolCalls = this.db
          .prepare(
            `UPDATE tool_calls
             SET status = 'failed', ok = 0, error_text = COALESCE(error_text, ?), completed_at = ?
             WHERE run_id = ? AND status = 'running'`,
          )
          .run('Interrupted by server restart', timestamp, row.run_id);
        totals.inferenceRequests += inferenceRequests.changes;
        totals.toolCalls += toolCalls.changes;
        if (inferenceRequests.changes + toolCalls.changes > 0) {
          this.appendEvent({
            runId: row.run_id,
            type: 'run.recovery.observability_reconciled',
            payload: {
              inferenceRequests: inferenceRequests.changes,
              toolCalls: toolCalls.changes,
              nextStatus: null,
            },
          });
        }
      })();
    }

    return totals;
  }

  getRepoCredential(projectId: string, kind: RepoCredentialKind): RepoCredential | null {
    const row = this.db
      .prepare('SELECT * FROM repo_credentials WHERE project_id = ? AND credential_kind = ?')
      .get(projectId, kind) as RepoCredentialRow | undefined;
    return row ? mapRepoCredential(row) : null;
  }

  getRepoCredentialById(id: string): RepoCredential | null {
    const row = this.db.prepare('SELECT * FROM repo_credentials WHERE id = ?').get(id) as
      RepoCredentialRow | undefined;
    return row ? mapRepoCredential(row) : null;
  }

  upsertRepoCredential(input: {
    projectId: string;
    kind: RepoCredentialKind;
    accessLevel: RepoAccess;
    vmKeyPath: string;
    publicKey: string;
    status: RepoCredentialStatus;
    pullRequestAccess?: RepoPullRequestAccess;
  }): RepoCredential {
    const timestamp = now();
    const pullRequestAccess =
      input.pullRequestAccess ?? (input.kind === 'pat' ? 'unchecked' : 'not_applicable');
    this.db
      .prepare(
        `INSERT INTO repo_credentials (
          id, project_id, credential_kind, access_level, vm_key_path, public_key, status,
          pull_request_access, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, credential_kind) DO UPDATE SET
          access_level = excluded.access_level,
          vm_key_path = excluded.vm_key_path,
          public_key = excluded.public_key,
          status = excluded.status,
          pull_request_access = excluded.pull_request_access,
          updated_at = excluded.updated_at`,
      )
      .run(
        randomUUID(),
        input.projectId,
        input.kind,
        input.accessLevel,
        input.vmKeyPath,
        input.publicKey,
        input.status,
        pullRequestAccess,
        timestamp,
        timestamp,
      );

    const credential = this.getRepoCredential(input.projectId, input.kind);
    if (!credential) throw new Error('Repository credential upsert failed');
    return credential;
  }

  updateRepoCredentialStatus(
    id: string,
    status: RepoCredentialStatus,
    pullRequestAccess?: RepoPullRequestAccess,
    accessLevel?: RepoAccess,
  ): RepoCredential {
    this.db
      .prepare(
        `UPDATE repo_credentials
         SET status = ?, pull_request_access = COALESCE(?, pull_request_access),
             access_level = COALESCE(?, access_level), updated_at = ?
         WHERE id = ?`,
      )
      .run(status, pullRequestAccess ?? null, accessLevel ?? null, now(), id);
    const credential = this.getRepoCredentialById(id);
    if (!credential) throw new Error('Repository credential not found');
    return credential;
  }

  setProjectCredentialRef(projectId: string, credentialRef: string | null): Project {
    this.db
      .prepare('UPDATE projects SET credential_ref = ?, updated_at = ? WHERE id = ?')
      .run(credentialRef, now(), projectId);
    const project = this.getProject(projectId);
    if (!project) throw new Error('Project not found after credential update');
    return project;
  }

  getRunWorkspace(runId: string): RunWorkspace | null {
    const row = this.db.prepare('SELECT * FROM run_workspaces WHERE run_id = ?').get(runId) as
      RunWorkspaceRow | undefined;
    return row ? mapRunWorkspace(row) : null;
  }

  upsertRunWorkspace(input: {
    runId: string;
    vmInstanceId: string | null;
    repoUrl: string;
    baseBranch: string;
    baseCommit: string | null;
    vmWorkspacePath: string;
    cloneStatus: RunWorkspaceCloneStatus;
  }): RunWorkspace {
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO run_workspaces (
          id, run_id, vm_instance_id, repo_url, base_branch, base_commit, vm_workspace_path,
          clone_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          vm_instance_id = excluded.vm_instance_id,
          repo_url = excluded.repo_url,
          base_branch = excluded.base_branch,
          base_commit = excluded.base_commit,
          vm_workspace_path = excluded.vm_workspace_path,
          clone_status = excluded.clone_status,
          updated_at = excluded.updated_at`,
      )
      .run(
        randomUUID(),
        input.runId,
        input.vmInstanceId,
        input.repoUrl,
        input.baseBranch,
        input.baseCommit,
        input.vmWorkspacePath,
        input.cloneStatus,
        timestamp,
        timestamp,
      );

    const workspace = this.getRunWorkspace(input.runId);
    if (!workspace) throw new Error('Run workspace upsert failed');
    return workspace;
  }

  getVmInstance(provider: string, vmName: string): VmInstance | null {
    const row = this.db
      .prepare('SELECT * FROM vm_instances WHERE provider = ? AND vm_name = ?')
      .get(provider, vmName) as VmInstanceRow | undefined;
    return row ? mapVmInstance(row) : null;
  }

  listVmInstances(): VmInstance[] {
    const rows = this.db
      .prepare('SELECT * FROM vm_instances ORDER BY provider ASC, vm_name ASC')
      .all() as VmInstanceRow[];
    return rows.map(mapVmInstance);
  }

  upsertVmInstance(input: {
    provider: string;
    vmName: string;
    status: VmStatus;
    ipAddress: string | null;
    sshUser: string | null;
    workspaceRoot: string | null;
    healthState: VmHealthState;
    lastStartedAt: string | null;
    lastStoppedAt: string | null;
    error: string | null;
  }): VmInstance {
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO vm_instances (
          id, provider, vm_name, status, ip_address, ssh_user, workspace_root, health_state,
          last_started_at, last_stopped_at, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, vm_name) DO UPDATE SET
          status = excluded.status,
          ip_address = excluded.ip_address,
          ssh_user = excluded.ssh_user,
          workspace_root = excluded.workspace_root,
          health_state = excluded.health_state,
          last_started_at = excluded.last_started_at,
          last_stopped_at = excluded.last_stopped_at,
          error = excluded.error,
          updated_at = excluded.updated_at`,
      )
      .run(
        randomUUID(),
        input.provider,
        input.vmName,
        input.status,
        input.ipAddress,
        input.sshUser,
        input.workspaceRoot,
        input.healthState,
        input.lastStartedAt,
        input.lastStoppedAt,
        input.error ? redactText(input.error) : (input.error ?? null),
        timestamp,
        timestamp,
      );

    const instance = this.getVmInstance(input.provider, input.vmName);
    if (!instance) throw new Error('VM instance upsert failed');
    return instance;
  }

  listEnvironmentVariables(): EnvironmentVariable[] {
    const rows = this.db
      .prepare('SELECT * FROM environment_variables ORDER BY name ASC')
      .all() as EnvironmentVariableRow[];
    return rows.map(mapEnvironmentVariable);
  }

  getEnvironmentVariable(name: string): EnvironmentVariable | null {
    const row = this.db.prepare('SELECT * FROM environment_variables WHERE name = ?').get(name) as
      EnvironmentVariableRow | undefined;
    return row ? mapEnvironmentVariable(row) : null;
  }

  upsertEnvironmentVariable(input: { name: string; value: string }): EnvironmentVariable {
    const existing = this.getEnvironmentVariable(input.name);
    const timestamp = nextTimestamp(existing?.updatedAt);
    this.db
      .prepare(
        `INSERT INTO environment_variables (name, value, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(input.name, input.value, existing?.createdAt ?? timestamp, timestamp);
    const variable = this.getEnvironmentVariable(input.name);
    if (!variable) throw new Error('Environment variable upsert failed');
    return variable;
  }

  deleteEnvironmentVariable(name: string): boolean {
    const result = this.db.prepare('DELETE FROM environment_variables WHERE name = ?').run(name);
    return result.changes > 0;
  }

  listEnvironmentSecrets(): EnvironmentSecretSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM environment_secrets ORDER BY name ASC')
      .all() as EnvironmentSecretRow[];
    return rows.map(mapEnvironmentSecret);
  }

  getEnvironmentSecret(name: string): EnvironmentSecretSummary | null {
    const row = this.db.prepare('SELECT * FROM environment_secrets WHERE name = ?').get(name) as
      EnvironmentSecretRow | undefined;
    return row ? mapEnvironmentSecret(row) : null;
  }

  upsertEnvironmentSecret(input: { name: string; vmPath: string }): EnvironmentSecretSummary {
    const existing = this.getEnvironmentSecret(input.name);
    const timestamp = nextTimestamp(existing?.updatedAt);
    this.db
      .prepare(
        `INSERT INTO environment_secrets (name, vm_path, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           vm_path = excluded.vm_path,
           updated_at = excluded.updated_at`,
      )
      .run(input.name, input.vmPath, existing?.createdAt ?? timestamp, timestamp);
    const secret = this.getEnvironmentSecret(input.name);
    if (!secret) throw new Error('Environment secret upsert failed');
    return secret;
  }

  deleteEnvironmentSecret(name: string): boolean {
    const result = this.db.prepare('DELETE FROM environment_secrets WHERE name = ?').run(name);
    return result.changes > 0;
  }

  getGitOperation(id: string): GitOperation | null {
    const row = this.db.prepare('SELECT * FROM git_operations WHERE id = ?').get(id) as
      GitOperationRow | undefined;
    return row ? mapGitOperation(row) : null;
  }

  getGitOperationByKey(idempotencyKey: string): GitOperation | null {
    const row = this.db
      .prepare('SELECT * FROM git_operations WHERE idempotency_key = ?')
      .get(idempotencyKey) as GitOperationRow | undefined;
    return row ? mapGitOperation(row) : null;
  }

  listGitOperations(runId: string): GitOperation[] {
    const rows = this.db
      .prepare('SELECT * FROM git_operations WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as GitOperationRow[];
    return rows.map(mapGitOperation);
  }

  /**
   * Records a Git/PR side-effect intent before it is executed. Idempotency keys
   * uniquely identify the operation so retries reuse the same audit row.
   */
  beginGitOperation(input: {
    runId: string;
    taskId?: string | null;
    kind: GitOperationKind;
    sourceBranch?: string | null;
    targetBranch?: string | null;
    sourceCommit?: string | null;
    targetCommit?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    idempotencyKey: string;
    status?: GitOperationStatus;
    error?: string | null;
    metadata?: Record<string, unknown>;
  }): GitOperation {
    const existing = this.getGitOperationByKey(input.idempotencyKey);
    if (existing) return existing;
    const id = randomUUID();
    const timestamp = now();
    this.db
      .prepare(
        `INSERT INTO git_operations (
          id, run_id, task_id, operation_kind, source_branch, target_branch, source_commit,
          target_commit, pr_number, pr_url, idempotency_key, status, error, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.taskId ?? null,
        input.kind,
        input.sourceBranch ?? null,
        input.targetBranch ?? null,
        input.sourceCommit ?? null,
        input.targetCommit ?? null,
        input.prNumber ?? null,
        input.prUrl ? redactText(input.prUrl) : (input.prUrl ?? null),
        input.idempotencyKey,
        input.status ?? 'running',
        input.error ? redactText(input.error) : (input.error ?? null),
        JSON.stringify(redactValue(input.metadata ?? {})),
        timestamp,
        timestamp,
      );
    const operation = this.getGitOperation(id);
    if (!operation) throw new Error('Git operation insert failed');
    return operation;
  }

  updateGitOperation(
    id: string,
    patch: {
      status?: GitOperationStatus;
      sourceBranch?: string | null;
      targetBranch?: string | null;
      sourceCommit?: string | null;
      targetCommit?: string | null;
      prNumber?: number | null;
      prUrl?: string | null;
      error?: string | null;
      metadata?: Record<string, unknown>;
    },
  ): GitOperation {
    const existing = this.getGitOperation(id);
    if (!existing) throw new Error(`Git operation not found: ${id}`);
    this.db
      .prepare(
        `UPDATE git_operations
         SET status = ?, source_branch = ?, target_branch = ?, source_commit = ?,
             target_commit = ?, pr_number = ?, pr_url = ?, error = ?, metadata_json = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        'sourceBranch' in patch ? (patch.sourceBranch ?? null) : existing.sourceBranch,
        'targetBranch' in patch ? (patch.targetBranch ?? null) : existing.targetBranch,
        'sourceCommit' in patch ? (patch.sourceCommit ?? null) : existing.sourceCommit,
        'targetCommit' in patch ? (patch.targetCommit ?? null) : existing.targetCommit,
        'prNumber' in patch ? (patch.prNumber ?? null) : existing.prNumber,
        'prUrl' in patch
          ? patch.prUrl
            ? redactText(patch.prUrl)
            : (patch.prUrl ?? null)
          : existing.prUrl,
        'error' in patch
          ? patch.error
            ? redactText(patch.error)
            : (patch.error ?? null)
          : existing.error,
        JSON.stringify(
          redactValue(patch.metadata !== undefined ? patch.metadata : existing.metadata),
        ),
        now(),
        id,
      );
    const operation = this.getGitOperation(id);
    if (!operation) throw new Error('Git operation not found after update');
    return operation;
  }

  /**
   * Marks in-flight Git/PR operations from a crashed server as pending so the
   * finalization service reconciles them against remote state before retrying.
   */
  reconcileInterruptedGitOperations(): { operations: number; runs: string[] } {
    const rows = this.db
      .prepare(`SELECT * FROM git_operations WHERE status = 'running' ORDER BY rowid ASC`)
      .all() as GitOperationRow[];
    if (rows.length === 0) return { operations: 0, runs: [] };
    const timestamp = now();
    const byRun = new Map<string, GitOperationRow[]>();
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE git_operations
           SET status = 'pending', error = ?, updated_at = ?
           WHERE status = 'running'`,
        )
        .run(
          'Interrupted by server restart; reconcile against remote state before retrying',
          timestamp,
        );
      for (const row of rows) {
        const list = byRun.get(row.run_id) ?? [];
        list.push(row);
        byRun.set(row.run_id, list);
      }
      for (const [runId, operations] of byRun) {
        this.appendEvent({
          runId,
          type: 'run.git_operation.reconciled',
          payload: {
            operationIds: operations.map((operation) => operation.id),
            kinds: operations.map((operation) => operation.operation_kind),
            nextStatus: 'pending',
          },
        });
      }
    })();
    return { operations: rows.length, runs: [...byRun.keys()] };
  }

  beginInferenceRequest(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    purpose: string;
    request: unknown;
  }): InferenceRequestRecord {
    const timestamp = now();
    const result = this.db
      .prepare(
        `INSERT INTO inference_requests (
          run_id, agent_id, task_id, attempt_id, purpose, request_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(
        input.runId,
        input.agentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.purpose,
        JSON.stringify(redactValue(input.request)),
        timestamp,
      );
    const row = this.db
      .prepare('SELECT * FROM inference_requests WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as InferenceRequestRow | undefined;
    if (!row) throw new Error('Inference request insert failed');
    return mapInferenceRequest(row);
  }

  finishInferenceRequest(
    id: number,
    input: {
      status: 'succeeded' | 'failed';
      response?: unknown;
      model?: string | null;
      finishReason?: string | null;
      usage?: TaskUsage;
      durationMs?: number | null;
      error?: string | null;
    },
  ): InferenceRequestRecord {
    const usage = input.usage ?? EMPTY_TASK_USAGE;
    this.db
      .prepare(
        `UPDATE inference_requests
         SET response_json = ?, model = ?, status = ?, finish_reason = ?,
             input_tokens = ?, output_tokens = ?, reasoning_tokens = ?, cached_tokens = ?,
             total_tokens = ?, duration_ms = ?, error = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(
        input.response === undefined ? null : JSON.stringify(redactValue(input.response)),
        input.model ?? null,
        input.status,
        input.finishReason ?? null,
        usage.inputTokens,
        usage.outputTokens,
        usage.reasoningTokens,
        usage.cachedTokens,
        usage.totalTokens,
        input.durationMs ?? null,
        input.error ? redactText(input.error) : null,
        now(),
        id,
      );
    const row = this.db.prepare('SELECT * FROM inference_requests WHERE id = ?').get(id) as
      InferenceRequestRow | undefined;
    if (!row) throw new Error(`Inference request not found: ${id}`);
    return mapInferenceRequest(row);
  }

  listInferenceRequests(runId: string, filter: RunHistoryFilter = {}): InferenceRequestRecord[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(`SELECT * FROM inference_requests WHERE ${conditions.join(' AND ')} ORDER BY id ASC`)
      .all(...params) as InferenceRequestRow[];
    return rows.map(mapInferenceRequest);
  }

  appendConversationMessage(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    sessionId?: string | null;
    inferenceRequestId?: number | null;
    role: ConversationMessageRole;
    content?: string | null;
    name?: string | null;
    toolCallId?: string | null;
    toolCalls?: unknown[];
  }): ConversationMessageRecord {
    const result = this.db
      .prepare(
        `INSERT INTO conversation_messages (
          run_id, agent_id, task_id, attempt_id, session_id, inference_request_id, role,
          content, name, tool_call_id, tool_calls_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.sessionId ?? null,
        input.inferenceRequestId ?? null,
        input.role,
        input.content === null || input.content === undefined ? null : redactText(input.content),
        input.name ?? null,
        input.toolCallId ?? null,
        JSON.stringify(redactValue(input.toolCalls ?? [])),
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM conversation_messages WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as ConversationMessageRow | undefined;
    if (!row) throw new Error('Conversation message insert failed');
    return mapConversationMessage(row);
  }

  updateConversationMessagesInferenceRequest(
    ids: readonly number[],
    inferenceRequestId: number,
  ): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const result = this.db
      .prepare(
        `UPDATE conversation_messages SET inference_request_id = ?
         WHERE inference_request_id IS NULL AND id IN (${placeholders})`,
      )
      .run(inferenceRequestId, ...ids);
    return result.changes;
  }

  listConversationMessages(
    runId: string,
    filter: RunHistoryFilter = {},
  ): ConversationMessageRecord[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(
        `SELECT * FROM conversation_messages WHERE ${conditions.join(' AND ')} ORDER BY id ASC`,
      )
      .all(...params) as ConversationMessageRow[];
    return rows.map(mapConversationMessage);
  }

  createAgentMessage(input: {
    runId: string;
    senderAgentId?: string | null;
    recipientAgentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    content: string;
  }): AgentMessage {
    const result = this.db
      .prepare(
        `INSERT INTO agent_messages (
          run_id, sender_agent_id, recipient_agent_id, task_id, attempt_id, content, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.senderAgentId ?? null,
        input.recipientAgentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        redactText(input.content),
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM agent_messages WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as AgentMessageRow | undefined;
    if (!row) throw new Error('Agent message insert failed');
    return mapAgentMessage(row);
  }

  listAgentMessages(runId: string, filter: RunHistoryFilter = {}): AgentMessage[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    if (filter.agentId) {
      conditions.push('(sender_agent_id = ? OR recipient_agent_id = ?)');
      params.push(filter.agentId, filter.agentId);
    }
    if (filter.taskId) {
      conditions.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.attemptId) {
      conditions.push('attempt_id = ?');
      params.push(filter.attemptId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM agent_messages WHERE ${conditions.join(' AND ')} ORDER BY id ASC`)
      .all(...params) as AgentMessageRow[];
    return rows.map(mapAgentMessage);
  }

  listUndeliveredAgentMessages(runId: string, recipientAgentId: string): AgentMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_messages
         WHERE run_id = ? AND recipient_agent_id = ? AND delivered_at IS NULL
         ORDER BY id ASC`,
      )
      .all(runId, recipientAgentId) as AgentMessageRow[];
    return rows.map(mapAgentMessage);
  }

  markAgentMessagesDelivered(ids: readonly number[]): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const timestamp = now();
    const result = this.db
      .prepare(
        `UPDATE agent_messages SET delivered_at = ?
         WHERE delivered_at IS NULL AND id IN (${placeholders})`,
      )
      .run(timestamp, ...ids);
    return result.changes;
  }

  beginToolCall(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    toolCallId: string;
    toolName: string;
    arguments: unknown;
  }): ToolCallRecord {
    const timestamp = now();
    const result = this.db
      .prepare(
        `INSERT INTO tool_calls (
          run_id, agent_id, task_id, attempt_id, tool_call_id, tool_name,
          arguments_json, status, started_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.toolCallId,
        input.toolName,
        JSON.stringify(redactValue(input.arguments ?? {})),
        timestamp,
        timestamp,
      );
    const row = this.db
      .prepare('SELECT * FROM tool_calls WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as ToolCallRow | undefined;
    if (!row) throw new Error('Tool call insert failed');
    return mapToolCall(row);
  }

  finishToolCall(
    id: number,
    input: {
      outcome: {
        ok: boolean;
        output?: string;
        error?: string;
        exitCode?: number;
        commit?: string;
        completion?: unknown;
        test?: { command: string; exitCode: number; stdout: string; stderr: string };
      };
      durationMs?: number | null;
    },
  ): ToolCallRecord {
    const outcome = input.outcome;
    const output = outcome.test?.stdout ?? outcome.output ?? null;
    const error = outcome.test?.stderr ?? outcome.error ?? null;
    const exitCode = outcome.test?.exitCode ?? outcome.exitCode ?? null;
    this.db
      .prepare(
        `UPDATE tool_calls
         SET status = ?, ok = ?, result_json = ?, output_text = ?, error_text = ?,
             exit_code = ?, commit_sha = ?, duration_ms = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(
        outcome.ok ? 'completed' : 'failed',
        outcome.ok ? 1 : 0,
        JSON.stringify(redactValue(outcome)),
        output === null ? null : redactText(output),
        error === null ? null : redactText(error),
        exitCode,
        outcome.commit ?? null,
        input.durationMs ?? null,
        now(),
        id,
      );
    const row = this.db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(id) as
      ToolCallRow | undefined;
    if (!row) throw new Error(`Tool call not found: ${id}`);
    return mapToolCall(row);
  }

  listToolCalls(runId: string, filter: RunHistoryFilter = {}): ToolCallRecord[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(`SELECT * FROM tool_calls WHERE ${conditions.join(' AND ')} ORDER BY id ASC`)
      .all(...params) as ToolCallRow[];
    return rows.map(mapToolCall);
  }

  listTerminalCommands(runId: string, filter: RunHistoryFilter = {}): TerminalCommandRecord[] {
    const conditions = ['run_id = ?', "tool_name IN ('shell', 'tests_run')"];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(`SELECT * FROM tool_calls WHERE ${conditions.join(' AND ')} ORDER BY id ASC`)
      .all(...params) as ToolCallRow[];
    return rows.map((row) => {
      const args = JSON.parse(row.arguments_json) as { command?: unknown };
      const result = row.result_json
        ? (JSON.parse(row.result_json) as {
            test?: { command?: unknown; stdout?: unknown; stderr?: unknown; exitCode?: unknown };
          })
        : null;
      const test = result?.test;
      return {
        id: row.id,
        runId: row.run_id,
        agentId: row.agent_id,
        taskId: row.task_id,
        attemptId: row.attempt_id,
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        command:
          typeof test?.command === 'string'
            ? test.command
            : typeof args.command === 'string'
              ? args.command
              : '',
        exitCode: row.exit_code,
        stdout: typeof test?.stdout === 'string' ? test.stdout : row.output_text,
        stderr: typeof test?.stderr === 'string' ? test.stderr : row.error_text,
        ok: row.ok === null ? null : row.ok === 1,
        startedAt: row.started_at,
        completedAt: row.completed_at,
      };
    });
  }

  appendCheckpoint(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    sessionId?: string | null;
    label: string;
    toolCallId?: string | null;
    state: unknown;
  }): RunCheckpointRecord {
    const result = this.db
      .prepare(
        `INSERT INTO run_checkpoints (
          run_id, agent_id, task_id, attempt_id, session_id, label, tool_call_id,
          state_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.sessionId ?? null,
        input.label,
        input.toolCallId ?? null,
        JSON.stringify(redactValue(input.state)),
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM run_checkpoints WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as RunCheckpointRow | undefined;
    if (!row) throw new Error('Checkpoint insert failed');
    return mapRunCheckpoint(row);
  }

  listCheckpoints(runId: string, filter: RunHistoryFilter = {}): RunCheckpointRecord[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(`SELECT * FROM run_checkpoints WHERE ${conditions.join(' AND ')} ORDER BY id ASC`)
      .all(...params) as RunCheckpointRow[];
    return rows.map(mapRunCheckpoint);
  }

  appendArtifact(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    kind: string;
    name: string;
    mediaType?: string | null;
    path?: string | null;
    content?: string | null;
    metadata?: unknown;
  }): RunArtifactRecord {
    const result = this.db
      .prepare(
        `INSERT INTO run_artifacts (
          run_id, agent_id, task_id, attempt_id, kind, name, media_type, path,
          content_text, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.kind,
        input.name,
        input.mediaType ?? null,
        input.path ?? null,
        input.content === null || input.content === undefined ? null : redactText(input.content),
        JSON.stringify(redactValue(input.metadata ?? {})),
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM run_artifacts WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as RunArtifactRow | undefined;
    if (!row) throw new Error('Artifact insert failed');
    return mapRunArtifact(row);
  }

  listArtifacts(runId: string, filter: RunHistoryFilter = {}): RunArtifactRecord[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(`SELECT * FROM run_artifacts WHERE ${conditions.join(' AND ')} ORDER BY id ASC`)
      .all(...params) as RunArtifactRow[];
    return rows.map(mapRunArtifact);
  }

  appendContextCompaction(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    sessionId?: string | null;
    scope: ContextCompactionScope;
    summary: string;
    compactedMessageCount: number;
    sourceMessageIds?: number[];
    tokenCountBefore: number;
    tokenCountAfter: number;
    metadata?: unknown;
  }): ContextCompactionRecord {
    const result = this.db
      .prepare(
        `INSERT INTO context_compactions (
          run_id, agent_id, task_id, attempt_id, session_id, scope, summary,
          compacted_message_count, source_message_ids_json, token_count_before,
          token_count_after, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.sessionId ?? null,
        input.scope,
        redactText(input.summary),
        Math.max(0, input.compactedMessageCount),
        JSON.stringify(redactValue(input.sourceMessageIds ?? [])),
        Math.max(0, input.tokenCountBefore),
        Math.max(0, input.tokenCountAfter),
        JSON.stringify(redactValue(input.metadata ?? {})),
        now(),
      );
    const row = this.db
      .prepare('SELECT * FROM context_compactions WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as ContextCompactionRow | undefined;
    if (!row) throw new Error('Context compaction insert failed');
    return mapContextCompaction(row);
  }

  listContextCompactions(runId: string, filter: RunHistoryFilter = {}): ContextCompactionRecord[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(
        `SELECT * FROM context_compactions WHERE ${conditions.join(' AND ')} ORDER BY id ASC`,
      )
      .all(...params) as ContextCompactionRow[];
    return rows.map(mapContextCompaction);
  }

  getLatestContextCompaction(
    runId: string,
    scope: ContextCompactionScope,
    filter: RunHistoryFilter = {},
  ): ContextCompactionRecord | null {
    const conditions = ['run_id = ?', 'scope = ?'];
    const params: unknown[] = [runId, scope];
    this.appendHistoryFilter(conditions, params, filter);
    const row = this.db
      .prepare(
        `SELECT * FROM context_compactions WHERE ${conditions.join(' AND ')} ORDER BY id DESC LIMIT 1`,
      )
      .get(...params) as ContextCompactionRow | undefined;
    return row ? mapContextCompaction(row) : null;
  }

  listWorkingNotes(runId: string, filter: RunHistoryFilter = {}): WorkingNoteRecord[] {
    const conditions = ['run_id = ?'];
    const params: unknown[] = [runId];
    this.appendHistoryFilter(conditions, params, filter);
    const rows = this.db
      .prepare(`SELECT * FROM working_notes WHERE ${conditions.join(' AND ')} ORDER BY id ASC`)
      .all(...params) as WorkingNoteRow[];
    return rows.map(mapWorkingNote);
  }

  getWorkingNote(runId: string, agentId: string | null, key: string): WorkingNoteRecord | null {
    const redactedKey = redactText(key);
    const row =
      agentId === null
        ? (this.db
            .prepare(
              'SELECT * FROM working_notes WHERE run_id = ? AND agent_id IS NULL AND note_key = ?',
            )
            .get(runId, redactedKey) as WorkingNoteRow | undefined)
        : (this.db
            .prepare(
              'SELECT * FROM working_notes WHERE run_id = ? AND agent_id = ? AND note_key = ?',
            )
            .get(runId, agentId, redactedKey) as WorkingNoteRow | undefined);
    return row ? mapWorkingNote(row) : null;
  }

  upsertWorkingNote(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    sessionId?: string | null;
    key: string;
    content: string;
    tags?: string[];
  }): WorkingNoteRecord {
    const timestamp = now();
    const key = redactText(input.key);
    const existing = this.getWorkingNote(input.runId, input.agentId ?? null, key);
    const content = redactText(input.content);
    const tags = JSON.stringify(redactValue(input.tags ?? []));
    if (existing) {
      this.db
        .prepare(
          `UPDATE working_notes
           SET content = ?, tags_json = ?, task_id = ?, attempt_id = ?, session_id = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          content,
          tags,
          input.taskId ?? existing.taskId,
          input.attemptId ?? existing.attemptId,
          input.sessionId ?? existing.sessionId,
          timestamp,
          existing.id,
        );
      const updated = this.getWorkingNote(input.runId, input.agentId ?? null, key);
      if (!updated) throw new Error('Working note update failed');
      return updated;
    }
    const result = this.db
      .prepare(
        `INSERT INTO working_notes (
          run_id, agent_id, task_id, attempt_id, session_id, note_key, content,
          tags_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.sessionId ?? null,
        key,
        content,
        tags,
        timestamp,
        timestamp,
      );
    const row = this.db
      .prepare('SELECT * FROM working_notes WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as WorkingNoteRow | undefined;
    if (!row) throw new Error('Working note insert failed');
    return mapWorkingNote(row);
  }

  deleteWorkingNote(runId: string, agentId: string | null, key: string): boolean {
    const redactedKey = redactText(key);
    const result =
      agentId === null
        ? this.db
            .prepare(
              'DELETE FROM working_notes WHERE run_id = ? AND agent_id IS NULL AND note_key = ?',
            )
            .run(runId, redactedKey)
        : this.db
            .prepare('DELETE FROM working_notes WHERE run_id = ? AND agent_id = ? AND note_key = ?')
            .run(runId, agentId, redactedKey);
    return result.changes > 0;
  }

  private appendHistoryFilter(
    conditions: string[],
    params: unknown[],
    filter: RunHistoryFilter,
  ): void {
    if (filter.agentId !== undefined) {
      if (filter.agentId === null) {
        conditions.push('agent_id IS NULL');
      } else {
        conditions.push('agent_id = ?');
        params.push(filter.agentId);
      }
    }
    if (filter.taskId !== undefined) {
      if (filter.taskId === null) {
        conditions.push('task_id IS NULL');
      } else {
        conditions.push('task_id = ?');
        params.push(filter.taskId);
      }
    }
    if (filter.attemptId !== undefined) {
      if (filter.attemptId === null) {
        conditions.push('attempt_id IS NULL');
      } else {
        conditions.push('attempt_id = ?');
        params.push(filter.attemptId);
      }
    }
  }

  /**
   * Subscribes to newly appended events for a run. Used by the SSE transport;
   * listener failures never affect event persistence.
   */
  subscribeRunEvents(runId: string, listener: (event: RunEvent) => void): () => void {
    let listeners = this.eventListeners.get(runId);
    if (!listeners) {
      listeners = new Set();
      this.eventListeners.set(runId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.eventListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.eventListeners.delete(runId);
    };
  }

  appendEvent(input: {
    runId: string;
    type: string;
    agentId?: string | null;
    taskId?: string | null;
    payload?: unknown;
  }): RunEvent {
    const timestamp = now();
    const result = this.db
      .prepare(
        `INSERT INTO events (run_id, type, agent_id, task_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.type,
        input.agentId ?? null,
        input.taskId ?? null,
        JSON.stringify(redactValue(input.payload ?? null)),
        timestamp,
      );

    const seq = Number(result.lastInsertRowid);
    const event = this.db.prepare('SELECT * FROM events WHERE seq = ?').get(seq) as
      EventRow | undefined;
    if (!event) throw new Error('Event insert failed');
    const mapped = mapEvent(event);
    const listeners = this.eventListeners.get(input.runId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(mapped);
        } catch {
          // Event subscribers are best-effort and must not break persistence.
        }
      }
    }
    return mapped;
  }

  listEventsByType(runId: string, type: string): RunEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE run_id = ? AND type = ? ORDER BY seq ASC')
      .all(runId, type) as EventRow[];
    return rows.map(mapEvent);
  }

  listEvents(runId: string, afterSeq = 0, limit = 1_000): RunEvent[] {
    const safeLimit = Math.min(Math.max(limit, 1), 5_000);
    const rows = this.db
      .prepare('SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(runId, afterSeq, safeLimit) as EventRow[];
    return rows.map(mapEvent);
  }

  /**
   * Returns the newest event tail in ascending sequence order so callers can
   * display recent events and derive the live cursor even on long runs.
   */
  listRecentEvents(runId: string, limit = 1_000): RunEvent[] {
    const safeLimit = Math.min(Math.max(limit, 1), 5_000);
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`,
      )
      .all(runId, safeLimit) as EventRow[];
    return rows.map(mapEvent);
  }

  /**
   * Returns the latest event of a type for a run without relying on the
   * paginated event feed. When planVersion is provided, legacy events without
   * a planVersion field also match because they predate plan-scoped events.
   */
  findLatestRunEvent(runId: string, type: string, planVersion?: number | null): RunEvent | null {
    const row =
      planVersion === undefined || planVersion === null
        ? (this.db
            .prepare('SELECT * FROM events WHERE run_id = ? AND type = ? ORDER BY seq DESC LIMIT 1')
            .get(runId, type) as EventRow | undefined)
        : (this.db
            .prepare(
              `SELECT * FROM events
               WHERE run_id = ? AND type = ?
                 AND (json_extract(payload_json, '$.planVersion') IS NULL
                      OR json_extract(payload_json, '$.planVersion') = ?)
               ORDER BY seq DESC LIMIT 1`,
            )
            .get(runId, type, planVersion) as EventRow | undefined);
    return row ? mapEvent(row) : null;
  }

  close(): void {
    this.db.close();
  }
}
