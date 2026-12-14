import type { AgentStatus, RunStatus, TaskStatus } from './status';
import type { Plan } from './plan';
import type { RepoAccess, RepoCredentialKind, RepoCredentialStatus } from './repository';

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
  vmKeyPath: string;
  publicKey: string;
  status: RepoCredentialStatus;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryAccessVerification {
  ok: boolean;
  code: string;
  message: string;
  branch: string;
  remote: string;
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

export type RunWorktreeStatus = 'creating' | 'ready' | 'error';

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

export interface Run {
  id: string;
  projectId: string;
  status: RunStatus;
  repository: RunRepositorySnapshot | null;
  planVersion: number;
  approvedPlanVersion: number | null;
  designApprovedAt: string | null;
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

export interface RunDetail {
  run: Run;
  roster: RunAgent[];
  plan: Plan | null;
  workspace: RunWorkspace | null;
  tasks: RunTask[];
  worktrees: RunWorktree[];
  messages: PlannerMessage[];
  events: RunEvent[];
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
  credential: RepoCredential | null;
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
