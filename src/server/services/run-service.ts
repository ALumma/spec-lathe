import { createHash, randomUUID } from 'node:crypto';
import type { Plan, PlanContent, PlanIssue } from '../../shared/plan';
import { materializePlan, validatePlanContent } from '../../shared/plan';
import { effectiveIntegrationPolicy, type RemediationDecision } from '../../shared/remediation';
import { isActiveRunStatus, type RunStatus } from '../../shared/status';
import type {
  AgentTemplateSummary,
  BlockingQuestionState,
  CreateProjectInput,
  Project,
  ProjectDetail,
  QuestionAnswer,
  QuestionOverride,
  RemediationExhaustion,
  RepoCredential,
  Run,
  RunAgent,
  RunArtifactRecord,
  RunCheckpointRecord,
  RunConfirmation,
  RunDetail,
  RunEvent,
  RunExecutionHistory,
  RunHistoryFilter,
  RunIntegrationResult,
  RunReport,
  RunWorktree,
  UpdateProjectRepositoryInput,
} from '../../shared/types';
import { DEFAULT_BASE_BRANCH } from '../../shared/repository';
import { AppError, conflict, notFound, unprocessable } from '../errors';
import { buildRoster, loadAgentTemplates } from '../domain/templates';
import { validatePlanAgainstRoster } from '../domain/roster-plan';
import type { Store } from '../persistence/store';
import { CompletionGate, MAX_REVIEW_REMEDIATION_ROUNDS } from './completion-gate';
import type { RunFinalizer } from './run-finalization-service';
import { buildRunReport, resolveIntegrationResult } from './run-report';
import type { RunWorkspaceProvisioner } from './run-workspace-service';
import type { TaskWorktreeCleanupResult } from './worktree-service';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface CreateRunResult {
  run: Run;
  roster: RunAgent[];
}

export interface RunWorktreeProvisioner {
  ensureIntegrationWorktree(runId: string): Promise<RunWorktree>;
  cleanupPreservedTaskWorktree?(
    runId: string,
    taskId: string,
    confirmationId: string,
  ): Promise<TaskWorktreeCleanupResult>;
}

export interface ExecutionStarter {
  start(runId: string): void;
}

const CLEANUP_ALLOWED_RUN_STATUSES: readonly RunStatus[] = [
  'waiting_for_user',
  'stopped',
  'completed',
  'failed',
];

export class RunService {
  private readonly finalizationRetries = new Set<string>();
  private readonly confirmationActions = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly agentsDir: string,
    private readonly maxAgents = 8,
    private readonly workspaces?: RunWorkspaceProvisioner,
    private readonly worktrees?: RunWorktreeProvisioner,
    private readonly execution?: ExecutionStarter,
    private readonly finalizer?: RunFinalizer,
  ) {}

  listTemplates(): Promise<AgentTemplateSummary[]> {
    return loadAgentTemplates(this.agentsDir).then((templates) =>
      templates.map((template) => ({
        key: template.key,
        name: template.name,
        role: template.role,
        description: template.description,
        locked: template.locked,
        tools: template.tools,
        permissions: template.permissions,
        maxTurns: template.maxTurns,
        hash: template.hash,
        systemPrompt: template.systemPrompt,
      })),
    );
  }

  createProject(input: CreateProjectInput): Project {
    const id = randomUUID();
    return this.store.createProject({
      id,
      name: input.name.trim(),
      prdMarkdown: input.prdMarkdown,
      prdHash: sha256(input.prdMarkdown),
      repoUrl: input.repoUrl.trim(),
      baseBranch: input.baseBranch?.trim() || DEFAULT_BASE_BRANCH,
      repoAccess: input.repoAccess ?? 'read',
      credentialRef: null,
    });
  }

  listProjects(): Project[] {
    return this.store.listProjects();
  }

  updateRepository(
    projectId: string,
    input: UpdateProjectRepositoryInput,
  ): {
    project: Project;
    credential: RepoCredential | null;
    patCredential: RepoCredential | null;
  } {
    const current = this.store.getProject(projectId);
    if (!current) throw notFound('PROJECT_NOT_FOUND', `Project not found: ${projectId}`);

    const activeRun = this.store
      .listRunsForProject(projectId)
      .find((run) => isActiveRunStatus(run.status));
    if (activeRun) {
      throw conflict(
        'PROJECT_RUN_ACTIVE',
        `Stop the active run before changing repository settings`,
        { runId: activeRun.id, status: activeRun.status },
      );
    }

    const next = {
      repoUrl: input.repoUrl?.trim() ?? current.repoUrl,
      baseBranch: input.baseBranch?.trim() ?? current.baseBranch,
      repoAccess: input.repoAccess ?? current.repoAccess,
    };
    const changed =
      next.repoUrl !== current.repoUrl ||
      next.baseBranch !== current.baseBranch ||
      next.repoAccess !== current.repoAccess;

    if (!changed) {
      return {
        project: current,
        credential: this.store.getRepoCredential(projectId, 'ssh_deploy_key'),
        patCredential: this.store.getRepoCredential(projectId, 'pat'),
      };
    }

    const project = this.store.updateProjectRepository(projectId, next);
    let credential = this.store.getRepoCredential(projectId, 'ssh_deploy_key');
    if (credential) {
      credential = this.store.updateRepoCredentialStatus(
        credential.id,
        'pending',
        undefined,
        project.repoAccess,
      );
    }
    let patCredential = this.store.getRepoCredential(projectId, 'pat');
    if (patCredential) {
      patCredential = this.store.updateRepoCredentialStatus(
        patCredential.id,
        'pending',
        'unchecked',
        project.repoAccess,
      );
    }
    return { project, credential, patCredential };
  }

  getProjectDetail(projectId: string): ProjectDetail {
    const project = this.store.getProject(projectId);
    if (!project) throw notFound('PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    return {
      project,
      runs: this.store.listRunsForProject(projectId),
      credential: this.store.getRepoCredential(projectId, 'ssh_deploy_key'),
      patCredential: this.store.getRepoCredential(projectId, 'pat'),
    };
  }

  async createRun(
    projectId: string,
    agentCounts: Record<string, number>,
  ): Promise<CreateRunResult> {
    const project = this.store.getProject(projectId);
    if (!project) throw notFound('PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    if (!project.repoUrl) {
      throw unprocessable(
        'PROJECT_REPOSITORY_MISSING',
        `Project ${projectId} has no repository configured`,
      );
    }
    if (project.repoAccess === 'write' || project.credentialRef) {
      const credential = project.credentialRef
        ? this.store.getRepoCredentialById(project.credentialRef)
        : null;
      if (!credential || credential.status !== 'verified') {
        throw unprocessable(
          'REPOSITORY_CREDENTIAL_REQUIRED',
          `Project ${projectId} needs a verified repository credential before a run can be created`,
        );
      }
    }

    const templates = await loadAgentTemplates(this.agentsDir);
    const roster = buildRoster(templates, agentCounts, { maxAgents: this.maxAgents });
    const runId = randomUUID();
    const config = {
      maxAgents: this.maxAgents,
      agentCounts,
      templateHashes: Object.fromEntries(
        templates.map((template) => [template.key, template.hash]),
      ),
      inference: 'standard',
      repository: {
        repoUrl: project.repoUrl,
        baseBranch: project.baseBranch,
        repoAccess: project.repoAccess,
        credentialRef: project.credentialRef,
      },
    };

    const run = this.store.createRunWithAgents({
      id: runId,
      projectId,
      config,
      roster,
    });
    this.store.appendEvent({
      runId,
      type: 'run.created',
      payload: {
        projectId,
        agentCount: roster.length,
        maxAgents: this.maxAgents,
      },
    });

    return { run, roster: this.store.listRunAgents(runId) };
  }

  getRunDetail(runId: string): RunDetail {
    const run = this.requireRun(runId);
    const plan = this.store.getPlan(runId);
    const questionState = this.questionState(runId, plan);
    const events = this.store.listRecentEvents(runId);
    const remediationExhaustion = parseRemediationExhaustion(
      this.store.findLatestRunEvent(runId, 'run.remediation.exhausted', plan?.version ?? null),
      plan?.version ?? null,
    );
    return {
      run,
      roster: this.store.listRunAgents(runId),
      plan,
      workspace: this.store.getRunWorkspace(runId),
      tasks: this.store.listRunTasks(runId),
      worktrees: this.store.listRunWorktrees(runId),
      messages: this.store.listPlannerMessages(runId),
      events,
      questionAnswers: questionState.answers,
      questionOverride: questionState.override,
      unresolvedQuestionIds: questionState.unresolvedQuestionIds,
      remediationExhaustion,
      effectiveIntegrationPolicy: plan
        ? effectiveIntegrationPolicy(plan.integrationPolicy, run.remediationDecision)
        : null,
      integrationResult: resolveIntegrationResult(this.store, runId),
      gitOperations: this.store.listGitOperations(runId),
      confirmations: this.store.listRunConfirmations(runId),
    };
  }

  getRunRecord(runId: string): Run {
    return this.requireRun(runId);
  }

  getRunReport(runId: string): RunReport {
    this.requireRun(runId);
    return buildRunReport(this.store, runId);
  }

  /**
   * Explicit user acceptance. A run can only be completed from
   * `waiting_for_user` after tasks, gates, and integration are ready. The
   * transition and audit event are atomic; repeating the call is idempotent.
   */
  completeRun(runId: string, rawNote?: string): { run: Run; report: RunReport } {
    const run = this.requireRun(runId);
    if (run.status === 'completed') {
      return { run, report: buildRunReport(this.store, runId) };
    }
    if (run.status !== 'waiting_for_user') {
      throw conflict(
        'RUN_NOT_AWAITING_ACCEPTANCE',
        `Run ${runId} cannot be completed from status ${run.status}`,
      );
    }
    const report = buildRunReport(this.store, runId);
    if (!report.completion.canComplete) {
      throw conflict('RUN_NOT_READY_FOR_COMPLETION', `Run ${runId} is not ready for completion`, {
        blockers: report.completion.blockers,
      });
    }
    const note = rawNote?.trim() || null;
    const completed = this.store.completeRun(runId, note);
    if (!completed) {
      const latest = this.requireRun(runId);
      if (latest.status === 'completed') {
        return { run: latest, report: buildRunReport(this.store, runId) };
      }
      throw conflict(
        'RUN_STATE_CHANGED',
        `Run ${runId} changed while recording completion acceptance`,
      );
    }
    return { run: completed, report: buildRunReport(this.store, runId) };
  }

  requestWorktreeCleanup(runId: string, worktreeId: string): RunConfirmation {
    const run = this.requireRun(runId);
    if (!CLEANUP_ALLOWED_RUN_STATUSES.includes(run.status)) {
      throw conflict(
        'RUN_STATE_BLOCKS_CLEANUP',
        `Stop execution before requesting cleanup of preserved worktrees for run ${runId}`,
        { status: run.status },
      );
    }
    const worktree = this.store.listRunWorktrees(runId).find((entry) => entry.id === worktreeId);
    if (!worktree) {
      throw notFound('WORKTREE_NOT_FOUND', `Worktree ${worktreeId} was not found in run ${runId}`);
    }
    if (!worktree.taskId) {
      throw conflict(
        'WORKTREE_CLEANUP_FORBIDDEN',
        'The integration worktree cannot be removed through task cleanup',
      );
    }
    if (worktree.status === 'removed') {
      throw conflict(
        'WORKTREE_ALREADY_REMOVED',
        `Worktree ${worktree.branch} has already been removed`,
      );
    }
    const task = this.store.getTask(worktree.taskId);
    if (!task || task.runId !== runId) {
      throw notFound('TASK_NOT_FOUND', `Task ${worktree.taskId} was not found in run ${runId}`);
    }
    if (task.status === 'queued' || task.status === 'running') {
      throw conflict(
        'TASK_WORKTREE_ACTIVE',
        `Task ${task.planTaskId} is still active and its worktree cannot be removed`,
      );
    }

    const existingPending = this.store
      .listRunConfirmations(runId)
      .find(
        (confirmation) =>
          confirmation.status === 'pending' &&
          confirmation.kind === 'worktree_cleanup' &&
          confirmation.payload.worktreeId === worktree.id,
      );
    if (existingPending) return existingPending;

    const confirmation = this.store.createRunConfirmation({
      runId,
      kind: 'worktree_cleanup',
      payload: {
        worktreeId: worktree.id,
        taskId: task.id,
        planTaskId: task.planTaskId,
        taskTitle: task.title,
        taskStatus: task.status,
        branch: worktree.branch,
        path: worktree.path,
      },
    });
    this.store.appendEvent({
      runId,
      taskId: task.id,
      type: 'run.worktree.cleanup_requested',
      payload: {
        confirmationId: confirmation.id,
        worktreeId: worktree.id,
        planTaskId: task.planTaskId,
        branch: worktree.branch,
        path: worktree.path,
        taskStatus: task.status,
      },
    });
    return confirmation;
  }

  async confirmRunConfirmation(
    runId: string,
    confirmationId: string,
  ): Promise<{ confirmation: RunConfirmation; worktree: RunWorktree | null }> {
    const run = this.requireRun(runId);
    const confirmation = this.store.getRunConfirmation(confirmationId);
    if (!confirmation || confirmation.runId !== runId) {
      throw notFound(
        'CONFIRMATION_NOT_FOUND',
        `Confirmation ${confirmationId} was not found in run ${runId}`,
      );
    }
    if (confirmation.status !== 'pending') {
      throw conflict(
        'CONFIRMATION_NOT_PENDING',
        `Confirmation ${confirmationId} is already ${confirmation.status}`,
      );
    }
    if (confirmation.kind !== 'worktree_cleanup') {
      throw unprocessable(
        'CONFIRMATION_UNSUPPORTED',
        `Confirmation kind ${confirmation.kind} is not supported`,
      );
    }
    if (!CLEANUP_ALLOWED_RUN_STATUSES.includes(run.status)) {
      throw conflict(
        'RUN_STATE_BLOCKS_CLEANUP',
        `Stop execution before confirming cleanup of preserved worktrees for run ${runId}`,
        { status: run.status },
      );
    }
    if (this.confirmationActions.has(confirmation.id)) {
      throw conflict(
        'CONFIRMATION_IN_PROGRESS',
        `Confirmation ${confirmationId} is already being processed`,
      );
    }

    const worktreeId =
      typeof confirmation.payload.worktreeId === 'string' ? confirmation.payload.worktreeId : null;
    const taskId =
      typeof confirmation.payload.taskId === 'string' ? confirmation.payload.taskId : null;
    if (!worktreeId || !taskId) {
      throw unprocessable(
        'CONFIRMATION_INVALID',
        `Confirmation ${confirmationId} is missing worktree or task metadata`,
      );
    }
    const worktree = this.store.listRunWorktrees(runId).find((entry) => entry.id === worktreeId);
    if (!worktree || worktree.status === 'removed') {
      this.store.resolveRunConfirmation(confirmation.id, 'failed', {
        error: 'Worktree was already removed',
      });
      throw conflict('WORKTREE_ALREADY_REMOVED', `Worktree ${worktreeId} has already been removed`);
    }
    const task = this.store.getTask(taskId);
    if (!task || task.runId !== runId) {
      throw notFound('TASK_NOT_FOUND', `Task ${taskId} was not found in run ${runId}`);
    }
    if (task.status === 'queued' || task.status === 'running') {
      throw conflict(
        'TASK_WORKTREE_ACTIVE',
        `Task ${task.planTaskId} is still active and its worktree cannot be removed`,
      );
    }
    const cleaner = this.worktrees?.cleanupPreservedTaskWorktree;
    if (!cleaner) {
      throw new AppError(
        503,
        'WORKTREE_CLEANUP_UNAVAILABLE',
        'Preserved worktree cleanup is unavailable because VM/worktree access is not configured',
      );
    }

    this.confirmationActions.add(confirmation.id);
    try {
      const result = await cleaner.call(this.worktrees, runId, task.id, confirmation.id);
      const resolved = this.store.resolveRunConfirmation(confirmation.id, 'confirmed', { result });
      return {
        confirmation: resolved ?? this.store.getRunConfirmation(confirmation.id) ?? confirmation,
        worktree: this.store.getRunWorktree(runId, worktree.branch) ?? worktree,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Worktree cleanup failed';
      this.store.resolveRunConfirmation(confirmation.id, 'failed', { error: message });
      this.store.appendEvent({
        runId,
        taskId: task.id,
        type: 'run.worktree.cleanup_failed',
        payload: {
          confirmationId: confirmation.id,
          worktreeId: worktree.id,
          branch: worktree.branch,
          path: worktree.path,
          error: message,
          manual: true,
        },
      });
      throw error;
    } finally {
      this.confirmationActions.delete(confirmation.id);
    }
  }

  cancelRunConfirmation(runId: string, confirmationId: string): RunConfirmation {
    this.requireRun(runId);
    const confirmation = this.store.getRunConfirmation(confirmationId);
    if (!confirmation || confirmation.runId !== runId) {
      throw notFound(
        'CONFIRMATION_NOT_FOUND',
        `Confirmation ${confirmationId} was not found in run ${runId}`,
      );
    }
    if (confirmation.status !== 'pending') {
      throw conflict(
        'CONFIRMATION_NOT_PENDING',
        `Confirmation ${confirmationId} is already ${confirmation.status}`,
      );
    }
    if (this.confirmationActions.has(confirmation.id)) {
      throw conflict(
        'CONFIRMATION_IN_PROGRESS',
        `Confirmation ${confirmationId} is already being processed`,
      );
    }
    const resolved = this.store.resolveRunConfirmation(confirmation.id, 'cancelled');
    if (!resolved) {
      throw conflict(
        'CONFIRMATION_NOT_PENDING',
        `Confirmation ${confirmationId} is no longer pending`,
      );
    }
    this.store.appendEvent({
      runId,
      type: 'run.worktree.cleanup_cancelled',
      payload: {
        confirmationId: resolved.id,
        worktreeId: resolved.payload.worktreeId ?? null,
        taskId: resolved.payload.taskId ?? null,
        branch: resolved.payload.branch ?? null,
      },
    });
    return resolved;
  }

  /**
   * Explicitly reruns orchestrator-owned PR finalization for a blocked
   * integration while the run is waiting for user action. The finalizer owns
   * idempotency-keyed Git/PR operations, so retries reconcile existing remote
   * side effects rather than duplicating pushes, PRs, or merges.
   */
  async retryFinalization(
    runId: string,
  ): Promise<{ run: Run; integrationResult: RunIntegrationResult }> {
    const run = this.requireRun(runId);
    if (run.status !== 'waiting_for_user') {
      throw conflict(
        'RUN_NOT_WAITING_FOR_INTEGRATION_RETRY',
        `Run ${runId} cannot retry integration from status ${run.status}`,
      );
    }
    const integration = resolveIntegrationResult(this.store, runId);
    if (!integration || integration.status !== 'blocked') {
      throw conflict(
        'INTEGRATION_NOT_BLOCKED',
        `Run ${runId} has no blocked integration outcome to retry`,
      );
    }
    const tasks = this.store.listRunTasks(runId);
    if (tasks.length === 0 || tasks.some((task) => task.status !== 'succeeded')) {
      throw conflict(
        'INTEGRATION_RETRY_NOT_READY',
        `All tasks must have succeeded before integration can be retried for run ${runId}`,
      );
    }
    if (!this.finalizer) {
      throw new AppError(
        503,
        'FINALIZATION_UNAVAILABLE',
        'PR integration finalization is not configured',
      );
    }
    if (this.finalizationRetries.has(runId)) {
      throw conflict(
        'INTEGRATION_RETRY_IN_PROGRESS',
        `Integration retry is already in progress for run ${runId}`,
      );
    }

    this.finalizationRetries.add(runId);
    try {
      let result: RunIntegrationResult;
      try {
        result = await this.finalizer.finalizeRun(runId);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Integration finalization failed';
        this.store.appendEvent({
          runId,
          type: 'run.integration.failed',
          payload: { error: message, retry: true },
        });
        const resolved = resolveIntegrationResult(this.store, runId);
        if (!resolved) {
          throw new AppError(502, 'INTEGRATION_RETRY_FAILED', message);
        }
        result = resolved;
      }

      const error = result.status === 'blocked' ? (result.error ?? 'Integration is blocked') : null;
      const updated = this.store.setRunStatus(runId, 'waiting_for_user', {
        fromStatus: 'waiting_for_user',
        error,
      });
      const current = updated ?? this.requireRun(runId);
      this.store.appendEvent({
        runId,
        type: 'run.integration.retried',
        payload: {
          status: result.status,
          prNumber: result.prNumber,
          prUrl: result.prUrl,
          mergeCommit: result.mergeCommit,
          error,
          runStatus: current.status,
        },
      });
      return { run: current, integrationResult: result };
    } finally {
      this.finalizationRetries.delete(runId);
    }
  }

  getExecutionHistory(runId: string, filter: RunHistoryFilter = {}): RunExecutionHistory {
    this.requireRun(runId);
    return {
      runId,
      inferenceRequests: this.store.listInferenceRequests(runId, filter),
      messages: this.store.listConversationMessages(runId, filter),
      toolCalls: this.store.listToolCalls(runId, filter),
      terminalCommands: this.store.listTerminalCommands(runId, filter),
      checkpoints: this.store.listCheckpoints(runId, filter),
      artifacts: this.store.listArtifacts(runId, filter),
      usage: this.store.listUsageLedger(runId),
    };
  }

  listInferenceRequests(runId: string, filter: RunHistoryFilter = {}) {
    this.requireRun(runId);
    return this.store.listInferenceRequests(runId, filter);
  }

  listConversationMessages(runId: string, filter: RunHistoryFilter = {}) {
    this.requireRun(runId);
    return this.store.listConversationMessages(runId, filter);
  }

  listToolCalls(runId: string, filter: RunHistoryFilter = {}) {
    this.requireRun(runId);
    return this.store.listToolCalls(runId, filter);
  }

  listTerminalCommands(runId: string, filter: RunHistoryFilter = {}) {
    this.requireRun(runId);
    return this.store.listTerminalCommands(runId, filter);
  }

  listCheckpoints(runId: string, filter: RunHistoryFilter = {}): RunCheckpointRecord[] {
    this.requireRun(runId);
    return this.store.listCheckpoints(runId, filter);
  }

  listArtifacts(runId: string, filter: RunHistoryFilter = {}): RunArtifactRecord[] {
    this.requireRun(runId);
    return this.store.listArtifacts(runId, filter);
  }

  listUsage(runId: string) {
    this.requireRun(runId);
    return this.store.listUsageLedger(runId);
  }

  listRunEvents(runId: string, afterSeq = 0, limit = 1_000): RunEvent[] {
    this.requireRun(runId);
    return this.store.listEvents(runId, afterSeq, limit);
  }

  subscribeRunEvents(runId: string, listener: (event: RunEvent) => void): () => void {
    this.requireRun(runId);
    return this.store.subscribeRunEvents(runId, listener);
  }

  getQuestionState(runId: string): BlockingQuestionState {
    this.requireRun(runId);
    const plan = this.store.getPlan(runId);
    if (!plan) {
      return {
        planVersion: 0,
        questions: [],
        answers: [],
        override: null,
        unresolvedQuestionIds: [],
      };
    }
    const state = this.questionState(runId, plan);
    return {
      planVersion: plan.version,
      questions: plan.blockingQuestions,
      answers: state.answers,
      override: state.override,
      unresolvedQuestionIds: state.unresolvedQuestionIds,
    };
  }

  async startRun(runId: string): Promise<Run> {
    const run = this.requireRun(runId);
    if (run.status !== 'draft') {
      throw conflict('RUN_NOT_DRAFT', `Run ${runId} cannot start from status ${run.status}`);
    }
    this.assertNoOtherActiveRun(runId);

    const workspace = this.workspaces ? await this.workspaces.provision(runId) : null;
    const updated = this.store.startRun(runId);
    this.store.appendEvent({
      runId,
      type: 'run.started',
      payload: {
        status: updated.status,
        workspacePath: workspace?.vmWorkspacePath ?? null,
        baseCommit: workspace?.baseCommit ?? null,
      },
    });
    return updated;
  }

  validatePlanForRun(runId: string, rawPlan: unknown): { plan?: PlanContent; issues: PlanIssue[] } {
    this.requireRun(runId);
    const validation = validatePlanContent(rawPlan);
    const issues: PlanIssue[] = [...validation.issues];
    if (validation.plan) {
      issues.push(...validatePlanAgainstRoster(validation.plan, this.store.listRunAgents(runId)));
    }
    return {
      plan: issues.length === 0 ? validation.plan : undefined,
      issues,
    };
  }

  submitPlan(runId: string, rawPlan: unknown): RunDetail {
    const run = this.requireRun(runId);
    if (!['planning', 'awaiting_answers', 'plan_review'].includes(run.status)) {
      throw conflict(
        'PLAN_NOT_ACCEPTING',
        `Run ${runId} cannot accept a plan from status ${run.status}`,
      );
    }

    const validation = this.validatePlanForRun(runId, rawPlan);
    if (!validation.plan || validation.issues.length > 0) {
      throw unprocessable('PLAN_INVALID', 'The submitted plan failed validation', {
        issues: validation.issues,
      });
    }

    const version = run.planVersion + 1;
    const plan = materializePlan(validation.plan, version);
    const status: RunStatus =
      plan.blockingQuestions.length > 0 ? 'awaiting_answers' : 'plan_review';
    this.store.savePlan(runId, plan, status);
    this.store.appendEvent({
      runId,
      type: 'plan.submitted',
      payload: {
        version,
        status,
        requirementCount: plan.requirements.length,
        taskCount: plan.tasks.length,
        assumptionCount: plan.assumptions.length,
        blockingQuestionCount: plan.blockingQuestions.length,
      },
    });
    if (status === 'awaiting_answers') {
      this.store.appendEvent({
        runId,
        type: 'run.awaiting_answers',
        payload: {
          planVersion: version,
          questionIds: plan.blockingQuestions.map((question) => question.id),
        },
      });
    }

    return this.getRunDetail(runId);
  }

  approvePlan(runId: string): RunDetail {
    const run = this.requireRun(runId);
    if (run.status !== 'plan_review' && run.status !== 'awaiting_answers') {
      throw conflict('PLAN_NOT_IN_REVIEW', `Run ${runId} is not awaiting plan approval`);
    }
    if (run.planVersion < 1) {
      throw conflict('PLAN_MISSING', `Run ${runId} has no plan to approve`);
    }
    const plan = this.store.getPlan(runId);
    if (!plan) throw conflict('PLAN_MISSING', `Run ${runId} has no plan to approve`);
    const unresolved = this.questionState(runId, plan).unresolvedQuestionIds;
    if (unresolved.length > 0) {
      throw conflict(
        'BLOCKING_QUESTIONS_UNRESOLVED',
        'Answer or explicitly override blocking planner questions before approving the plan',
        { questionIds: unresolved },
      );
    }
    if (run.status !== 'plan_review') {
      throw conflict('PLAN_NOT_IN_REVIEW', `Run ${runId} is not awaiting plan approval`);
    }
    const issues = validatePlanAgainstRoster(plan, this.store.listRunAgents(runId));
    if (issues.length > 0) {
      throw unprocessable('PLAN_INVALID', 'The plan cannot be approved', { issues });
    }

    this.store.approvePlan(runId, run.planVersion);
    this.store.appendEvent({
      runId,
      type: 'plan.approved',
      payload: { version: run.planVersion },
    });
    return this.getRunDetail(runId);
  }

  answerBlockingQuestion(runId: string, questionId: string, rawAnswer: string): RunDetail {
    const run = this.requireRun(runId);
    const plan = this.store.getPlan(runId);
    if (!plan) throw conflict('PLAN_MISSING', `Run ${runId} has no plan with blocking questions`);
    if (!['awaiting_answers', 'plan_review', 'stopped'].includes(run.status)) {
      throw conflict(
        'RUN_NOT_AWAITING_ANSWERS',
        `Run ${runId} cannot accept question answers from status ${run.status}`,
      );
    }
    if (plan.blockingQuestions.length === 0) {
      throw conflict(
        'NO_BLOCKING_QUESTIONS',
        `Plan v${plan.version} has no blocking questions to answer`,
      );
    }
    if (!plan.blockingQuestions.some((question) => question.id === questionId)) {
      throw notFound(
        'QUESTION_NOT_FOUND',
        `Blocking question ${questionId} was not found in plan v${plan.version}`,
      );
    }
    const answer = rawAnswer.trim();
    if (!answer) {
      throw unprocessable('EMPTY_ANSWER', 'The answer to a blocking question cannot be empty');
    }

    this.store.saveQuestionAnswer({
      runId,
      planVersion: plan.version,
      questionId,
      answer,
    });
    this.store.appendEvent({
      runId,
      type: 'plan.question.answered',
      payload: { planVersion: plan.version, questionId },
    });

    const unresolved = this.questionState(runId, plan).unresolvedQuestionIds;
    if (unresolved.length === 0 && run.status === 'awaiting_answers') {
      const updated = this.store.setRunStatus(runId, 'plan_review', {
        fromStatus: 'awaiting_answers',
      });
      if (updated) {
        this.store.appendEvent({
          runId,
          type: 'run.answers_resolved',
          payload: { planVersion: plan.version },
        });
      }
    }
    return this.getRunDetail(runId);
  }

  overrideBlockingQuestions(runId: string, rawReason?: string): RunDetail {
    const run = this.requireRun(runId);
    const plan = this.store.getPlan(runId);
    if (!plan) throw conflict('PLAN_MISSING', `Run ${runId} has no plan with blocking questions`);
    if (!['awaiting_answers', 'plan_review', 'stopped'].includes(run.status)) {
      throw conflict(
        'RUN_NOT_AWAITING_ANSWERS',
        `Run ${runId} cannot override questions from status ${run.status}`,
      );
    }
    if (plan.blockingQuestions.length === 0) {
      throw conflict(
        'NO_BLOCKING_QUESTIONS',
        `Plan v${plan.version} has no blocking questions to override`,
      );
    }
    const state = this.questionState(runId, plan);
    if (state.unresolvedQuestionIds.length === 0) {
      throw conflict(
        'NO_UNRESOLVED_QUESTIONS',
        `Plan v${plan.version} has no unresolved blocking questions to override`,
      );
    }
    const reason = rawReason?.trim() || null;
    this.store.saveQuestionOverride({
      runId,
      planVersion: plan.version,
      reason,
    });
    this.store.appendEvent({
      runId,
      type: 'run.blocking_questions_overridden',
      payload: {
        planVersion: plan.version,
        questionIds: state.unresolvedQuestionIds,
        reason,
      },
    });
    if (run.status === 'awaiting_answers') {
      this.store.setRunStatus(runId, 'plan_review', { fromStatus: 'awaiting_answers' });
    }
    return this.getRunDetail(runId);
  }

  /**
   * Explicit human choice after the four-round review remediation limit:
   * continue the run without automatic merging. Failed reviews stay on record
   * and the effective integration policy is forced to review.
   */
  proceedWithoutAutoMerge(runId: string, rawReason?: string): RunDetail {
    const run = this.requireRun(runId);
    if (run.remediationDecision?.kind === 'proceed_without_auto_merge') {
      return this.getRunDetail(runId);
    }
    if (run.status !== 'waiting_for_user' && run.status !== 'stopped') {
      throw conflict(
        'RUN_NOT_AWAITING_REMEDIATION_DECISION',
        `Run ${runId} cannot record a remediation decision from status ${run.status}`,
      );
    }
    const plan = this.store.getPlan(runId);
    const exhaustion = parseRemediationExhaustion(
      this.store.findLatestRunEvent(runId, 'run.remediation.exhausted', plan?.version ?? null),
      plan?.version ?? null,
    );
    if (!exhaustion) {
      throw conflict(
        'REMEDIATION_NOT_EXHAUSTED',
        `Run ${runId} has not exhausted review remediation`,
      );
    }

    const reason = rawReason?.trim() || null;
    const gate = new CompletionGate(this.store).evaluate(runId);
    const decision: RemediationDecision = {
      kind: 'proceed_without_auto_merge',
      decidedBy: 'human',
      reason,
      decidedAt: new Date().toISOString(),
    };
    const integrationPolicy = effectiveIntegrationPolicy(
      plan?.integrationPolicy ?? 'review',
      decision,
    );
    const recorded = this.store.recordRemediationDecision({
      runId,
      decision,
      event: {
        type: 'run.remediation.proceeded_without_auto_merge',
        payload: {
          planVersion: plan?.version ?? null,
          decision: decision.kind,
          decidedBy: decision.decidedBy,
          reason: decision.reason,
          decidedAt: decision.decidedAt,
          autoMergeAllowed: false,
          integrationPolicy,
          humanConsultationRequired: false,
          failedReviews: gate.failedReviews,
          requiredChanges: gate.requiredChanges,
          issues: gate.issues,
        },
      },
    });
    if (!recorded) {
      const latest = this.requireRun(runId);
      if (latest.remediationDecision?.kind === 'proceed_without_auto_merge') {
        return this.getRunDetail(runId);
      }
      throw conflict(
        'RUN_STATE_CHANGED',
        `Run ${runId} changed while recording the remediation decision`,
      );
    }
    return this.getRunDetail(runId);
  }

  stopRun(runId: string): Run {
    const run = this.requireRun(runId);
    if (
      ![
        'planning',
        'awaiting_answers',
        'plan_review',
        'approved',
        'executing',
        'waiting_for_user',
      ].includes(run.status)
    ) {
      throw conflict('RUN_NOT_ACTIVE', `Run ${runId} is not active and cannot be stopped`);
    }

    const updated = this.store.stopRun(runId);
    this.store.appendEvent({
      runId,
      type: 'run.stopped',
      payload: { status: updated.status },
    });
    return updated;
  }

  resumeRun(runId: string): Run {
    const run = this.requireRun(runId);
    if (run.status !== 'stopped') {
      throw conflict('RUN_NOT_STOPPED', `Run ${runId} is not stopped`);
    }
    this.assertNoOtherActiveRun(runId);

    let nextStatus: RunStatus;
    if (run.approvedPlanVersion === run.planVersion && run.planVersion > 0) {
      nextStatus = 'approved';
    } else if (run.planVersion > 0) {
      const plan = this.store.getPlan(runId);
      const hasUnresolved = plan
        ? this.questionState(runId, plan).unresolvedQuestionIds.length > 0
        : false;
      nextStatus = hasUnresolved ? 'awaiting_answers' : 'plan_review';
    } else {
      nextStatus = 'planning';
    }
    const updated = this.store.resumeRun(runId, nextStatus);
    this.store.appendEvent({
      runId,
      type: 'run.resumed',
      payload: { status: nextStatus },
    });
    return updated;
  }

  async startExecution(runId: string): Promise<Run> {
    const run = this.requireRun(runId);
    if (run.status !== 'approved') {
      throw conflict('PLAN_NOT_APPROVED', `Run ${runId} must be approved before execution`);
    }
    const plan = this.store.getPlan(runId);
    if (!plan) {
      throw conflict('PLAN_MISSING', `Run ${runId} has no plan to execute`);
    }
    if (run.approvedPlanVersion !== plan.version) {
      throw conflict(
        'PLAN_NOT_APPROVED',
        `Run ${runId} has not approved plan version ${plan.version}`,
      );
    }
    const unresolved = this.questionState(runId, plan).unresolvedQuestionIds;
    if (unresolved.length > 0) {
      throw conflict(
        'BLOCKING_QUESTIONS_UNRESOLVED',
        'Answer or explicitly override blocking planner questions before execution',
        { questionIds: unresolved },
      );
    }

    const existing = this.store.listRunTasks(runId);
    const stale = existing.find((task) => task.planVersion !== plan.version);
    if (stale) {
      throw conflict(
        'TASK_PLAN_VERSION_MISMATCH',
        `Run ${runId} already has tasks for plan version ${stale.planVersion}`,
        { approvedPlanVersion: plan.version },
      );
    }

    // Create the integration worktree before flipping the run to executing.
    // A failure here leaves the run approved and safe to retry.
    if (this.worktrees) {
      await this.worktrees.ensureIntegrationWorktree(runId);
    }

    const updated = this.store.startExecution(runId, plan);
    if (!updated) {
      throw conflict(
        'RUN_STATE_CHANGED',
        `Run ${runId} is no longer approved; another execution start won the race`,
      );
    }
    const tasks = this.store.listRunTasks(runId);
    if (tasks.length > existing.length) {
      this.store.appendEvent({
        runId,
        type: 'tasks.materialized',
        payload: { planVersion: plan.version, taskCount: tasks.length },
      });
    }
    this.store.appendEvent({
      runId,
      type: 'run.execution_started',
      payload: { planVersion: plan.version, taskCount: tasks.length },
    });
    this.execution?.start(runId);
    return updated;
  }

  getActiveRun(): Run | null {
    return this.store.findActiveRun();
  }

  private questionState(
    runId: string,
    plan: Plan | null,
  ): {
    answers: QuestionAnswer[];
    override: QuestionOverride | null;
    unresolvedQuestionIds: string[];
  } {
    if (!plan) {
      return { answers: [], override: null, unresolvedQuestionIds: [] };
    }
    const answers = this.store.listQuestionAnswers(runId, plan.version);
    const override = this.store.getQuestionOverride(runId, plan.version);
    if (override) {
      return { answers, override, unresolvedQuestionIds: [] };
    }
    const answered = new Set(answers.map((entry) => entry.questionId));
    const unresolvedQuestionIds = plan.blockingQuestions
      .map((question) => question.id)
      .filter((id) => !answered.has(id));
    return { answers, override, unresolvedQuestionIds };
  }

  private requireRun(runId: string): Run {
    const run = this.store.getRun(runId);
    if (!run) throw notFound('RUN_NOT_FOUND', `Run not found: ${runId}`);
    return run;
  }

  private assertNoOtherActiveRun(runId: string): void {
    const active = this.store.findActiveRun();
    if (active && active.id !== runId) {
      throw conflict('PROJECT_ALREADY_ACTIVE', 'Another project run is already active', {
        runId: active.id,
        projectId: active.projectId,
        status: active.status,
      });
    }
  }
}

function parseRemediationExhaustion(
  event: RunEvent | null,
  planVersion: number | null,
): RemediationExhaustion | null {
  if (!event) return null;
  const payload =
    typeof event.payload === 'object' && event.payload !== null
      ? (event.payload as Record<string, unknown>)
      : {};
  const eventPlanVersion = typeof payload.planVersion === 'number' ? payload.planVersion : null;
  if (eventPlanVersion !== null && planVersion !== null && eventPlanVersion !== planVersion) {
    return null;
  }
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  return {
    planVersion: eventPlanVersion,
    remediationRounds:
      typeof payload.remediationRounds === 'number' ? payload.remediationRounds : 0,
    maxRemediationRounds:
      typeof payload.maxRemediationRounds === 'number'
        ? payload.maxRemediationRounds
        : MAX_REVIEW_REMEDIATION_ROUNDS,
    requiredChanges: strings(payload.requiredChanges),
    issues: strings(payload.issues),
  };
}

// Re-exported for convenience in route and future planner code.
export type { Plan, PlanContent };
