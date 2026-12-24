import type { EnvironmentState } from '../shared/environment';
import type { PlanContent } from '../shared/plan';
import type { CommunicationEdge } from '../shared/topology';
import type { AgentTemplateInput, CreateAgentTemplateInput } from '../shared/templates';
import type {
  AgentTemplateSummary,
  ApiErrorBody,
  CreateProjectInput,
  CreateRunInput,
  HealthResponse,
  Project,
  ProjectDetail,
  RepoCredential,
  RepositoryAccessVerification,
  Run,
  RunAgent,
  RunConfirmation,
  RunDetail,
  RunExecutionHistory,
  RunIntegrationResult,
  RunReport,
  RunWorktree,
  UpdateProjectRepositoryInput,
} from '../shared/types';

const API_BASE = '/api';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const response = await fetch(`${API_BASE}${path}`, { ...init, headers });
  const text = await response.text();
  const body: unknown = text ? JSON.parse(text) : null;

  if (!response.ok) {
    const errorBody = body as ApiErrorBody | null;
    throw new ApiRequestError(
      response.status,
      errorBody?.error?.code ?? 'REQUEST_FAILED',
      errorBody?.error?.message ?? `Request failed with status ${response.status}`,
      errorBody?.error?.details,
    );
  }

  return body as T;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

export const api = {
  health(): Promise<HealthResponse> {
    return request('/health');
  },

  getEnvironment(): Promise<{ environment: EnvironmentState }> {
    return request('/environment');
  },

  startVm(): Promise<{ environment: EnvironmentState }> {
    return request('/vm/start', { method: 'POST' });
  },

  stopVm(): Promise<{ environment: EnvironmentState }> {
    return request('/vm/stop', { method: 'POST' });
  },

  checkVmHealth(): Promise<{ environment: EnvironmentState }> {
    return request('/vm/health', { method: 'POST' });
  },

  setEnvironmentVariable(name: string, value: string): Promise<{ environment: EnvironmentState }> {
    return request(`/environment/variables/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: jsonBody({ value }),
    });
  },

  deleteEnvironmentVariable(name: string): Promise<{ environment: EnvironmentState }> {
    return request(`/environment/variables/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  },

  setEnvironmentSecret(name: string, value: string): Promise<{ environment: EnvironmentState }> {
    return request(`/environment/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: jsonBody({ value }),
    });
  },

  deleteEnvironmentSecret(name: string): Promise<{ environment: EnvironmentState }> {
    return request(`/environment/secrets/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  },

  listTemplates(): Promise<{ templates: AgentTemplateSummary[] }> {
    return request('/templates');
  },

  createTemplate(input: CreateAgentTemplateInput): Promise<{ template: AgentTemplateSummary }> {
    return request('/templates', {
      method: 'POST',
      body: jsonBody(input),
    });
  },

  updateTemplate(
    key: string,
    input: AgentTemplateInput,
  ): Promise<{ template: AgentTemplateSummary }> {
    return request(`/templates/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: jsonBody(input),
    });
  },

  listProjects(): Promise<{ projects: Project[] }> {
    return request('/projects');
  },

  createProject(input: CreateProjectInput): Promise<{ project: Project }> {
    return request('/projects', {
      method: 'POST',
      body: jsonBody(input),
    });
  },

  getProject(projectId: string): Promise<ProjectDetail> {
    return request(`/projects/${projectId}`);
  },

  updateProjectRepository(
    projectId: string,
    input: UpdateProjectRepositoryInput,
  ): Promise<{
    project: Project;
    credential: RepoCredential | null;
    patCredential: RepoCredential | null;
  }> {
    return request(`/projects/${projectId}/repository`, {
      method: 'PATCH',
      body: jsonBody(input),
    });
  },

  generateRepoCredential(projectId: string): Promise<{ credential: RepoCredential }> {
    return request(`/projects/${projectId}/repository/credential`, { method: 'POST' });
  },

  verifyRepoAccess(
    projectId: string,
  ): Promise<{ credential: RepoCredential | null; verification: RepositoryAccessVerification }> {
    return request(`/projects/${projectId}/repository/verify`, { method: 'POST' });
  },

  configurePat(projectId: string, token: string): Promise<{ credential: RepoCredential }> {
    return request(`/projects/${projectId}/repository/credential/pat`, {
      method: 'PUT',
      body: jsonBody({ token }),
    });
  },

  verifyPat(
    projectId: string,
  ): Promise<{ credential: RepoCredential | null; verification: RepositoryAccessVerification }> {
    return request(`/projects/${projectId}/repository/credential/pat/verify`, { method: 'POST' });
  },

  createRun(projectId: string, input: CreateRunInput): Promise<{ run: Run; roster: RunAgent[] }> {
    return request(`/projects/${projectId}/runs`, {
      method: 'POST',
      body: jsonBody(input),
    });
  },

  getRun(runId: string): Promise<RunDetail> {
    return request(`/runs/${runId}`);
  },

  getRunHistory(runId: string): Promise<RunExecutionHistory> {
    return request(`/runs/${runId}/history`);
  },

  getRunReport(runId: string): Promise<RunReport> {
    return request(`/runs/${runId}/report`);
  },

  updateRunConfiguration(
    runId: string,
    input: {
      agentCounts?: Record<string, number>;
      communicationTopology?: CommunicationEdge[];
    },
  ): Promise<RunDetail> {
    return request(`/runs/${runId}/configuration`, {
      method: 'PUT',
      body: jsonBody(input),
    });
  },

  getActiveRun(): Promise<{ run: Run | null }> {
    return request('/active-run');
  },

  startRun(runId: string): Promise<{ run: Run }> {
    return request(`/runs/${runId}/start`, { method: 'POST' });
  },

  sendPlannerMessage(runId: string, message: string): Promise<RunDetail> {
    return request(`/runs/${runId}/planner/messages`, {
      method: 'POST',
      body: jsonBody({ message }),
    });
  },

  generatePlan(runId: string): Promise<RunDetail> {
    return request(`/runs/${runId}/planner/plan`, {
      method: 'POST',
    });
  },

  answerBlockingQuestion(runId: string, questionId: string, answer: string): Promise<RunDetail> {
    return request(`/runs/${runId}/questions/${encodeURIComponent(questionId)}/answer`, {
      method: 'POST',
      body: jsonBody({ answer }),
    });
  },

  overrideBlockingQuestions(runId: string, reason?: string): Promise<RunDetail> {
    return request(`/runs/${runId}/questions/override`, {
      method: 'POST',
      body: jsonBody(reason ? { reason } : {}),
    });
  },

  submitPlan(runId: string, plan: PlanContent): Promise<RunDetail> {
    return request(`/runs/${runId}/plan`, {
      method: 'PUT',
      body: jsonBody(plan),
    });
  },

  approvePlan(runId: string): Promise<RunDetail> {
    return request(`/runs/${runId}/approve`, { method: 'POST' });
  },

  proceedWithoutAutoMerge(runId: string, reason?: string): Promise<RunDetail> {
    return request(`/runs/${runId}/remediation/proceed-without-auto-merge`, {
      method: 'POST',
      body: jsonBody(reason ? { reason } : {}),
    });
  },

  startExecution(runId: string): Promise<{ run: Run }> {
    return request(`/runs/${runId}/execution/start`, { method: 'POST' });
  },

  stopRun(runId: string): Promise<{ run: Run }> {
    return request(`/runs/${runId}/stop`, { method: 'POST' });
  },

  resumeRun(runId: string): Promise<{ run: Run }> {
    return request(`/runs/${runId}/resume`, { method: 'POST' });
  },

  completeRun(runId: string, note?: string): Promise<{ run: Run; report: RunReport }> {
    return request(`/runs/${runId}/complete`, {
      method: 'POST',
      body: jsonBody(note ? { note } : {}),
    });
  },

  retryIntegration(runId: string): Promise<{ run: Run; integrationResult: RunIntegrationResult }> {
    return request(`/runs/${runId}/integration/retry`, { method: 'POST' });
  },

  requestWorktreeCleanup(
    runId: string,
    worktreeId: string,
  ): Promise<{ confirmation: RunConfirmation }> {
    return request(`/runs/${runId}/worktrees/${worktreeId}/cleanup-confirmations`, {
      method: 'POST',
    });
  },

  confirmWorktreeCleanup(
    runId: string,
    confirmationId: string,
  ): Promise<{ confirmation: RunConfirmation; worktree: RunWorktree | null }> {
    return request(`/runs/${runId}/confirmations/${confirmationId}/confirm`, {
      method: 'POST',
    });
  },

  cancelWorktreeCleanup(
    runId: string,
    confirmationId: string,
  ): Promise<{ confirmation: RunConfirmation }> {
    return request(`/runs/${runId}/confirmations/${confirmationId}/cancel`, {
      method: 'POST',
    });
  },
};
