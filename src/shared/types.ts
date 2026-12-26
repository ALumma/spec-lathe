import type { AgentStatus, RunStatus, TaskStatus } from './status';
import type { IntegrationPolicy, Plan, PlanQuestion } from './plan';
import type { CommunicationEdge } from './topology';
import type { RemediationDecision } from './remediation';
import type {
  RepoAccess,
  RepoCredentialKind,
  RepoCredentialStatus,
  RepoPullRequestAccess,
} from './repository';

export type TaskKind = 'plan' | 'remediation' | 're_review' | 'pr_remediation';

export interface Project {
  id: string;
  name: string;
  prdMarkdown: string;
  prdHash: string;
  repoUrl: string | null;
  baseBranch: string;
  repoAccess: RepoAccess;
  credentialRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RepoCredential {
  id: string;
  projectId: string;
  kind: RepoCredentialKind;
  accessLevel: RepoAccess;
  /** Deploy-key private key path, or PAT secret-file path inside the VM. */
  vmKeyPath: string;
  /** Deploy public key; empty for PAT credentials. */
  publicKey: string;
  status: RepoCredentialStatus;
  pullRequestAccess: RepoPullRequestAccess;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryAccessVerification {
  ok: boolean;
  code: string;
  message: string;
  branch: string;
  remote: string;
  pullRequestAccess?: RepoPullRequestAccess;
  stdout?: string;
  stderr?: string;
}

export interface RunRepositorySnapshot {
  repoUrl: string;
  baseBranch: string;
  repoAccess: RepoAccess;
  credentialRef: string | null;
}

export interface AgentTemplateSummary {
  key: string;
  name: string;
  role: string;
  description: string;
  locked: boolean;
  tools: string[];
  permissions: string[];
  maxTurns: number;
  hash: string;
  systemPrompt: string;
}

export interface RunAgent {
  id: string;
  runId: string;
  templateKey: string;
  name: string;
  role: string;
  ordinal: number;
  status: AgentStatus;
  createdAt: string;
}

export type RunWorkspaceCloneStatus = 'pending' | 'cloning' | 'ready' | 'error';

export type RunWorktreeStatus = 'creating' | 'ready' | 'error' | 'removed';

export interface RunWorkspace {
  id: string;
  runId: string;
  vmInstanceId: string | null;
  repoUrl: string;
  baseBranch: string;
  baseCommit: string | null;
  vmWorkspacePath: string;
  cloneStatus: RunWorkspaceCloneStatus;
  createdAt: string;
  updatedAt: string;
}

export interface RunWorktree {
  id: string;
  runId: string;
  runWorkspaceId: string;
  taskId: string | null;
  branch: string;
  path: string;
  baseCommit: string | null;
  status: RunWorktreeStatus;
  createdAt: string;
  updatedAt: string;
}

export type RunConfirmationStatus = 'pending' | 'confirmed' | 'cancelled' | 'failed';

export interface RunConfirmation {
  id: string;
  runId: string;
  kind: string;
  status: RunConfirmationStatus;
  payload: Record<string, unknown>;
  createdAt: string;
  resolvedAt: string | null;
}

export interface RunAgentConfig extends RunAgent {
  systemPrompt: string;
  tools: string[];
  permissions: string[];
  maxTurns: number;
}

export type GitOperationKind = 'push' | 'merge' | 'pr_create' | 'pr_update' | 'pr_merge';
export type GitOperationStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export type InferenceRequestStatus = 'running' | 'succeeded' | 'failed';

export interface InferenceRequestRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  purpose: string;
  model: string | null;
  request: unknown;
  response: unknown | null;
  status: InferenceRequestStatus;
  finishReason: string | null;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  durationMs: number | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export type ConversationMessageRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool';

export interface ConversationMessageRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  sessionId: string | null;
  inferenceRequestId: number | null;
  role: ConversationMessageRole;
  content: string | null;
  name: string | null;
  toolCallId: string | null;
  toolCalls: unknown[];
  createdAt: string;
}

export type ToolCallStatus = 'running' | 'completed' | 'failed';

export interface ToolCallRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  toolCallId: string;
  toolName: string;
  arguments: unknown;
  status: ToolCallStatus;
  ok: boolean | null;
  result: unknown | null;
  output: string | null;
  error: string | null;
  exitCode: number | null;
  commit: string | null;
  durationMs: number | null;
  startedAt: string;
  completedAt: string | null;
}

export interface TerminalCommandRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  toolCallId: string;
  toolName: string;
  command: string;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  ok: boolean | null;
  startedAt: string;
  completedAt: string | null;
}

export interface RunCheckpointRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  sessionId: string | null;
  label: string;
  toolCallId: string | null;
  state: unknown;
  createdAt: string;
}

export interface RunArtifactRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  kind: string;
  name: string;
  mediaType: string | null;
  path: string | null;
  content: string | null;
  metadata: unknown;
  createdAt: string;
}

export interface RunHistoryFilter {
  agentId?: string | null;
  taskId?: string | null;
  attemptId?: number | null;
}

export type ContextCompactionScope = 'task' | 'planner';

export interface ContextCompactionRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  sessionId: string | null;
  scope: ContextCompactionScope;
  summary: string;
  compactedMessageCount: number;
  sourceMessageIds: number[];
  tokenCountBefore: number;
  tokenCountAfter: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface WorkingNoteRecord {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  sessionId: string | null;
  key: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentMessage {
  id: number;
  runId: string;
  senderAgentId: string | null;
  recipientAgentId: string | null;
  taskId: string | null;
  attemptId: number | null;
  content: string;
  createdAt: string;
  deliveredAt: string | null;
}

export interface RunExecutionHistory {
  runId: string;
  inferenceRequests: InferenceRequestRecord[];
  messages: ConversationMessageRecord[];
  agentMessages: AgentMessage[];
  toolCalls: ToolCallRecord[];
  terminalCommands: TerminalCommandRecord[];
  checkpoints: RunCheckpointRecord[];
  artifacts: RunArtifactRecord[];
  compactions: ContextCompactionRecord[];
  workingNotes: WorkingNoteRecord[];
  usage: UsageLedgerEntry[];
}

export interface GitOperation {
  id: string;
  runId: string;
  taskId: string | null;
  kind: GitOperationKind;
  sourceBranch: string | null;
  targetBranch: string | null;
  sourceCommit: string | null;
  targetCommit: string | null;
  prNumber: number | null;
  prUrl: string | null;
  idempotencyKey: string;
  status: GitOperationStatus;
  error: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestCheck {
  name: string;
  status: string;
  conclusion: string | null;
  id?: string | number | null;
}

export interface PullRequestReview {
  author: string | null;
  state: string;
  body: string | null;
  id?: string | number | null;
  submittedAt?: string | null;
}

export interface PullRequestComment {
  author: string | null;
  body: string;
  id?: string | number | null;
  createdAt?: string | null;
}

export interface PullRequestFeedback {
  checks: PullRequestCheck[];
  reviews: PullRequestReview[];
  comments: PullRequestComment[];
}

export type RunIntegrationStatus = 'merged' | 'pr_open' | 'blocked' | 'remediating';

export interface PullRequestRemediationInfo {
  round: number;
  maxRounds: number;
  taskId: string;
  planTaskId: string;
  issueCount: number;
}

export interface RunIntegrationResult {
  policy: IntegrationPolicy;
  autoMergeAllowed: boolean;
  status: RunIntegrationStatus;
  branch: string;
  baseBranch: string;
  headCommit: string | null;
  prNumber: number | null;
  prUrl: string | null;
  prState: 'open' | 'closed' | 'merged' | null;
  mergeCommit: string | null;
  error: string | null;
  feedback: PullRequestFeedback | null;
  remediation?: PullRequestRemediationInfo | null;
}

export interface TaskUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export type TaskAttemptStatus = 'running' | 'succeeded' | 'failed' | 'stopped';

export interface TaskAttempt {
  id: number;
  taskId: string;
  attemptNumber: number;
  agentId: string | null;
  status: TaskAttemptStatus;
  startedAt: string | null;
  endedAt: string | null;
  inferenceUsage: TaskUsage;
  resultSummary: string | null;
  evidence: unknown[];
  error: string | null;
}

export type AgentSessionStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface AgentSession {
  id: string;
  agentId: string;
  taskId: string | null;
  status: AgentSessionStatus;
  startedAt: string;
  stoppedAt: string | null;
  lastActivityAt: string | null;
}

export type TaskEvidenceKind = 'tool' | 'test' | 'commit' | 'summary' | 'error' | string;

export interface TaskEvidence {
  id: number;
  taskId: string;
  taskAttemptId: number | null;
  kind: TaskEvidenceKind;
  summary: string | null;
  payload: unknown;
  createdAt: string;
}

export interface UsageLedgerEntry {
  id: number;
  runId: string;
  agentId: string | null;
  taskId: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  requestDurationMs: number | null;
  createdAt: string;
}

export interface Run {
  id: string;
  projectId: string;
  status: RunStatus;
  repository: RunRepositorySnapshot | null;
  planVersion: number;
  approvedPlanVersion: number | null;
  designApprovedAt: string | null;
  remediationDecision: RemediationDecision | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

export type PlannerMessageRole = 'user' | 'assistant';

export interface PlannerMessage {
  id: number;
  runId: string;
  role: PlannerMessageRole;
  content: string;
  createdAt: string;
}

export interface RunTask {
  id: string;
  runId: string;
  planVersion: number;
  planTaskId: string;
  taskKind: TaskKind;
  remediationRound: number;
  supersedesTaskId: string | null;
  title: string;
  description: string;
  role: string;
  status: TaskStatus;
  assignedAgentId: string | null;
  /** Plan task IDs this task depends on. */
  dependsOn: string[];
  requirementIds: string[];
  acceptanceCriteria: string[];
  fileScopes: string[];
  attemptCount: number;
  maxAttempts: number;
  branch: string | null;
  worktreePath: string | null;
  baseCommit: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface QuestionAnswer {
  questionId: string;
  answer: string;
  createdAt: string;
  updatedAt: string;
}

export interface QuestionOverride {
  reason: string | null;
  createdAt: string;
}

export interface BlockingQuestionState {
  planVersion: number;
  questions: PlanQuestion[];
  answers: QuestionAnswer[];
  override: QuestionOverride | null;
  unresolvedQuestionIds: string[];
}

export interface RemediationExhaustion {
  planVersion: number | null;
  remediationRounds: number;
  maxRemediationRounds: number;
  requiredChanges: string[];
  issues: string[];
}

export interface RoleInferenceSnapshot {
  model: string | null;
  baseUrl: string;
  maxTokens: number;
  timeoutMs: number;
  modelSource?: 'configured' | 'discovered' | 'unresolved';
}

export interface InferenceSnapshot {
  planner: RoleInferenceSnapshot;
  worker: RoleInferenceSnapshot;
}

export interface RunConfigVersionSummary {
  version: number;
  reason: string;
  agentCounts: Record<string, number>;
  templateHashes: Record<string, string>;
  communicationTopology: CommunicationEdge[];
  inference?: InferenceSnapshot;
  environment?: {
    variables: string[];
    secrets: string[];
  };
  createdAt: string;
}

export interface RunConfigurationState {
  version: number;
  /** Staged/effective instance counts for the next resume. */
  agentCounts: Record<string, number>;
  /** Instance counts from the latest applied configuration version. */
  appliedAgentCounts: Record<string, number>;
  /** Template hashes from the latest applied configuration version. */
  templateHashes: Record<string, string>;
  /** Staged/effective communication edges for the next resume. */
  communicationTopology: CommunicationEdge[];
  /** Communication edges from the latest applied configuration version. */
  appliedCommunicationTopology: CommunicationEdge[];
  versions: RunConfigVersionSummary[];
  canEdit: boolean;
}

export interface RunDetail {
  run: Run;
  roster: RunAgent[];
  plan: Plan | null;
  workspace: RunWorkspace | null;
  tasks: RunTask[];
  worktrees: RunWorktree[];
  messages: PlannerMessage[];
  events: RunEvent[];
  questionAnswers: QuestionAnswer[];
  questionOverride: QuestionOverride | null;
  unresolvedQuestionIds: string[];
  remediationExhaustion: RemediationExhaustion | null;
  effectiveIntegrationPolicy: IntegrationPolicy | null;
  integrationResult: RunIntegrationResult | null;
  gitOperations: GitOperation[];
  confirmations: RunConfirmation[];
  communicationTopology: CommunicationEdge[];
  agentMessages: AgentMessage[];
  configuration: RunConfigurationState;
}

export interface TaskCompletionEvidence {
  summary: string;
  acceptanceCriteria: { criterion: string; evidence: string }[];
  tests: { command: string; exitCode: number; summary: string }[];
  unresolvedIssues: string[];
  review: {
    verdict: string;
    findings: string[];
    requiredChanges: string[];
  } | null;
}

export interface TaskDiffEvidence {
  toolCallId: string;
  capturedAt: string;
  diff: string;
}

export interface RunReportTask {
  task: RunTask;
  attempts: TaskAttempt[];
  evidence: TaskEvidence[];
  completion: TaskCompletionEvidence | null;
  diffs: TaskDiffEvidence[];
}

export interface RunReportTestResult {
  taskId: string;
  planTaskId: string;
  attemptId: number | null;
  attemptNumber: number | null;
  command: string;
  exitCode: number;
  stdout: string | null;
  stderr: string | null;
  createdAt: string;
}

export interface RunReportReview {
  taskId: string;
  planTaskId: string;
  attemptId: number | null;
  attemptNumber: number | null;
  remediationRound: number;
  verdict: string;
  findings: string[];
  requiredChanges: string[];
  active: boolean;
  createdAt: string;
}

export interface RunReportUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  requestCount: number;
  requestDurationMs: number;
  models: string[];
}

export interface RunReportCompletion {
  canComplete: boolean;
  blockers: string[];
  acceptedAt: string | null;
  note: string | null;
}

export interface RunReport {
  runId: string;
  projectId: string;
  generatedAt: string;
  run: Run;
  plan: {
    version: number;
    summary: string;
    integrationPolicy: IntegrationPolicy;
    effectiveIntegrationPolicy: IntegrationPolicy;
  } | null;
  completion: RunReportCompletion;
  implementation: {
    tasks: RunReportTask[];
    totalTasks: number;
    succeededTasks: number;
    failedTasks: number;
    blockedTasks: number;
  };
  tests: RunReportTestResult[];
  reviews: RunReportReview[];
  outstandingIssues: string[];
  integration: RunIntegrationResult | null;
  usage: RunReportUsage;
  gitOperations: GitOperation[];
}

export interface RunEvent {
  seq: number;
  runId: string;
  type: string;
  agentId: string | null;
  taskId: string | null;
  payload: unknown;
  createdAt: string;
}

export interface ProjectDetail {
  project: Project;
  runs: Run[];
  /** SSH deploy-key credential when configured. */
  credential: RepoCredential | null;
  /** Fine-grained GitHub PAT credential when configured. */
  patCredential: RepoCredential | null;
}

export interface CreateProjectInput {
  name: string;
  prdMarkdown: string;
  repoUrl: string;
  baseBranch?: string;
  repoAccess?: RepoAccess;
}

export interface UpdateProjectRepositoryInput {
  repoUrl?: string;
  baseBranch?: string;
  repoAccess?: RepoAccess;
}

export interface CreateRunInput {
  agentCounts: Record<string, number>;
  communicationTopology?: CommunicationEdge[];
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface GraphConnection {
  source: string;
  target: string;
  sourceSlot?: string;
  targetSlot?: string;
  active?: boolean;
  messageCount?: number;
  lastMessageAt?: string | null;
}

export interface TaskState {
  id: string;
  status: TaskStatus;
  assignedAgentId?: string;
}

export interface HealthResponse {
  status: 'ok';
  service: string;
  time: string;
}
