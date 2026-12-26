import { createHash, randomUUID } from 'node:crypto';
import type { Plan, PlanContent, PlanIssue } from '../../shared/plan';
import { materializePlan, validatePlanContent } from '../../shared/plan';
import { effectiveIntegrationPolicy, type RemediationDecision } from '../../shared/remediation';
import {
  isActiveRunStatus,
  isWorktreeCleanupAllowedForRunStatus,
  isWorktreeCleanupEligibleTaskStatus,
  type RunStatus,
} from '../../shared/status';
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
  RunAgentConfig,
  RunArtifactRecord,
  RunCheckpointRecord,
  RunConfigVersionSummary,
  RunConfigurationState,
  RunConfirmation,
  RunDetail,
  RunEvent,
  RunExecutionHistory,
  RunHistoryFilter,
  RunIntegrationResult,
  RunRepositorySnapshot,
  RunReport,
  RunWorktree,
  UpdateProjectRepositoryInput,
} from '../../shared/types';
import { DEFAULT_BASE_BRANCH } from '../../shared/repository';
import {
  canonicalizeCommunicationTopology,
  communicationTopologySchema,
  parseStoredCommunicationTopology,
  topologySlotsForCounts,
  type CommunicationEdge,
} from '../../shared/topology';
import type { AgentTemplateInput, CreateAgentTemplateInput } from '../../shared/templates';
import { AppError, conflict, notFound, unprocessable } from '../errors';
import {
  parseStoredInferenceSnapshot,
  sameInferenceEndpoint,
  type InferenceSnapshot,
} from '../inference/config';
import {
  buildRoster,
  createAgentTemplate,
  loadAgentTemplates,
  updateAgentTemplate,
  type AgentTemplate,
} from '../domain/templates';
import { validatePlanAgainstRoster } from '../domain/roster-plan';
import type { Store } from '../persistence/store';
import { redactRunConfigurationValue } from '../redaction';
import { availableTools } from './agent-runtime';
import { agentMessageToolDefinition, agentToolIsEnabled } from './communication-topology';
import { CompletionGate, MAX_REVIEW_REMEDIATION_ROUNDS } from './completion-gate';
import { ConfigurationLock, defaultConfigurationLock } from './configuration-lock';
import {
  DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
  contextNoteToolDefinition,
  contextRecallToolDefinition,
  contextToolsFitBudget,
  estimateToolsTokens,
} from './context-manager';
import { plannerRepositoryToolDefinitions } from './repository-inspector';
import type { RunFinalizer } from './run-finalization-service';
import type { InferenceFunctionTool } from '../inference/types';
import { buildRunReport, resolveIntegrationResult } from './run-report';
import type { RunWorkspaceProvisioner } from './run-workspace-service';
import type { TaskWorktreeCleanupResult } from './worktree-service';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function toAgentTemplateSummary(template: AgentTemplate): AgentTemplateSummary {
  return {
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
  };
}

interface EffectiveTemplateSnapshot {
  key: string;
  name: string;
  role: string;
  description: string;
  locked: boolean;
  tools: string[];
  permissions: string[];
  maxTurns: number;
  systemPrompt: string;
  hash: string;
  sourcePath: string;
}

interface RunEnvironmentSnapshot {
  variables: { name: string; value: string; valueHash: string }[];
  secrets: { name: string; updatedAt: string; vmPath: string }[];
}

interface RunConfigurationSnapshot {
  [key: string]: unknown;
  maxAgents: number;
  agentCounts: Record<string, number>;
  templateHashes: Record<string, string>;
  templates: Record<string, EffectiveTemplateSnapshot>;
  inference: string | InferenceSnapshot;
  repository: RunRepositorySnapshot | null;
  environment: RunEnvironmentSnapshot;
  communicationTopology: CommunicationEdge[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storedInferenceSnapshot(value: unknown): string | InferenceSnapshot {
  if (typeof value === 'string') {
    return value;
  }
  return parseStoredInferenceSnapshot(value) ?? 'standard';
}

function preserveResolvedModelsOnOutage(
  resolved: InferenceSnapshot,
  storedValue: unknown,
): InferenceSnapshot {
  const stored = parseStoredInferenceSnapshot(storedValue);
  if (!stored) return resolved;
  const preserveRole = (
    resolvedRole: InferenceSnapshot['planner'],
    storedRole: InferenceSnapshot['planner'],
  ): InferenceSnapshot['planner'] => {
    if (
      resolvedRole.modelSource !== 'unresolved' ||
      storedRole.modelSource !== 'discovered' ||
      !storedRole.model ||
      !sameInferenceEndpoint(storedRole.baseUrl, resolvedRole.baseUrl)
    ) {
      return resolvedRole;
    }
    return {
      ...resolvedRole,
      model: storedRole.model,
      modelSource: storedRole.modelSource,
    };
  };
  return {
    planner: preserveRole(resolved.planner, stored.planner),
    worker: preserveRole(resolved.worker, stored.worker),
  };
}

function normalizeAgentCounts(
  templates: AgentTemplate[],
  counts: Record<string, number>,
): Record<string, number> {
  const normalized: Record<string, number> = {};
  for (const template of templates) {
    if (template.role === 'planner') continue;
    normalized[template.key] = counts[template.key] ?? 0;
  }
  return normalized;
}

function buildEnvironmentSnapshot(store: Store): RunEnvironmentSnapshot {
  return {
    variables: store.listEnvironmentVariables().map((variable) => ({
      name: variable.name,
      value: variable.value,
      valueHash: sha256(variable.value),
    })),
    secrets: store.listEnvironmentSecrets().map((secret) => ({
      name: secret.name,
      updatedAt: secret.updatedAt,
      vmPath: secret.vmPath,
    })),
  };
}

function buildRunConfigurationSnapshot(input: {
  maxAgents: number;
  templates: AgentTemplate[];
  agentCounts: Record<string, number>;
  inference: string | InferenceSnapshot;
  repository: RunRepositorySnapshot | null;
  environment: RunEnvironmentSnapshot;
  communicationTopology: CommunicationEdge[];
}): RunConfigurationSnapshot {
  return {
    maxAgents: input.maxAgents,
    agentCounts: normalizeAgentCounts(input.templates, input.agentCounts),
    templateHashes: Object.fromEntries(
      input.templates.map((template) => [template.key, template.hash]),
    ),
    templates: Object.fromEntries(
      input.templates.map((template) => [
        template.key,
        {
          key: template.key,
          name: template.name,
          role: template.role,
          description: template.description,
          locked: template.locked,
          tools: [...template.tools],
          permissions: [...template.permissions],
          maxTurns: template.maxTurns,
          systemPrompt: template.systemPrompt,
          hash: template.hash,
          sourcePath: template.sourcePath,
        },
      ]),
    ),
    inference: input.inference,
    repository: input.repository,
    environment: input.environment,
    communicationTopology: canonicalizeCommunicationTopology(input.communicationTopology),
  };
}

function normalizeTopologyInput(raw: unknown): CommunicationEdge[] {
  const parsed = communicationTopologySchema.safeParse(raw);
  if (!parsed.success) {
    throw unprocessable('TOPOLOGY_INVALID', 'The communication topology is invalid', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    });
  }
  return canonicalizeCommunicationTopology(parsed.data);
}

function assertTopologyFitsRoster(
  edges: readonly CommunicationEdge[],
  templates: AgentTemplate[],
  agentCounts: Record<string, number>,
): void {
  const slots = new Set(
    topologySlotsForCounts(templates, normalizeAgentCounts(templates, agentCounts)).map(
      (slot) => slot.slot,
    ),
  );
  const issues: { path: string; message: string }[] = [];
  edges.forEach((edge, index) => {
    if (!slots.has(edge.source)) {
      issues.push({
        path: `${index}.source`,
        message: `Topology source ${edge.source} is not in the configured roster`,
      });
    }
    if (!slots.has(edge.target)) {
      issues.push({
        path: `${index}.target`,
        message: `Topology target ${edge.target} is not in the configured roster`,
      });
    }
  });
  if (issues.length > 0) {
    throw unprocessable(
      'TOPOLOGY_INVALID',
      'The communication topology references agents that are not in the configured roster',
      { issues },
    );
  }
}

function numericRecord(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number',
    ),
  );
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

function environmentSummary(value: unknown): RunConfigVersionSummary['environment'] {
  if (!isRecord(value)) return undefined;
  const names = (entries: unknown): string[] =>
    Array.isArray(entries)
      ? entries
          .map((entry) => (isRecord(entry) && typeof entry.name === 'string' ? entry.name : null))
          .filter((name): name is string => name !== null)
      : [];
  return {
    variables: names(value.variables),
    secrets: names(value.secrets),
  };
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

export class RunService {
  /** One in-flight lifecycle/recovery action per run; prevents races across transitions. */
  private readonly runActionLocks = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly agentsDir: string,
    private readonly maxAgents = 8,
    private readonly workspaces?: RunWorkspaceProvisioner,
    private readonly worktrees?: RunWorktreeProvisioner,
    private readonly execution?: ExecutionStarter,
    private readonly finalizer?: RunFinalizer,
    private readonly configurationLock: ConfigurationLock = defaultConfigurationLock,
    private readonly contextMaxTokens: number = DEFAULT_CONTEXT_MANAGEMENT_CONFIG.maxTokens,
    private readonly plannerRepositoryToolsEnabled = false,
    private readonly inferenceSnapshot?: () => InferenceSnapshot | Promise<InferenceSnapshot>,
  ) {}

  private effectiveToolSchemas(agent: { role: string; tools: string[] }): InferenceFunctionTool[] {
    if (agent.role !== 'planner') {
      return availableTools(agent.tools);
    }
    const tools: InferenceFunctionTool[] = [];
    if (this.plannerRepositoryToolsEnabled) {
      tools.push(...plannerRepositoryToolDefinitions());
    }
    if (agentToolIsEnabled(agent.tools, 'agent_message')) {
      tools.push(agentMessageToolDefinition);
    }
    if (agentToolIsEnabled(agent.tools, 'context_note')) {
      tools.push(contextNoteToolDefinition);
    }
    if (agentToolIsEnabled(agent.tools, 'context_recall')) {
      tools.push(contextRecallToolDefinition);
    }
    return tools;
  }

  private validateToolSchemasForAgents(
    agents: Array<{
      id?: string;
      name: string;
      role: string;
      templateKey: string;
      tools: string[];
    }>,
    runId?: string,
  ): void {
    for (const agent of agents) {
      const tools = this.effectiveToolSchemas(agent);
      if (contextToolsFitBudget(tools, this.contextMaxTokens)) continue;
      const toolsTokens = estimateToolsTokens(tools);
      const details = {
        agentId: agent.id ?? null,
        templateKey: agent.templateKey,
        role: agent.role,
        tools: agent.tools,
        toolsTokens,
        maxTokens: this.contextMaxTokens,
      };
      if (runId) {
        this.store.appendEvent({
          runId,
          type: 'run.context_tool_budget_invalid',
          agentId: agent.id ?? null,
          payload: details,
        });
      }
      throw unprocessable(
        'CONTEXT_TOOL_SCHEMA_TOO_LARGE',
        `Agent ${agent.name} (${agent.role}) active tool schemas require about ${toolsTokens} tokens, exceeding the context maxTokens budget of ${this.contextMaxTokens} tokens`,
        details,
      );
    }
  }

  private validateStoredRunToolSchemas(runId: string, configs?: RunAgentConfig[]): void {
    const agents = this.store.listRunAgents(runId).filter((agent) => agent.status !== 'retired');
    const resolved = configs
      ? agents
          .map((agent) => configs.find((candidate) => candidate.id === agent.id))
          .filter((agent): agent is RunAgentConfig => agent !== undefined)
      : agents
          .map((agent) => this.store.getRunAgentConfig(runId, agent.id))
          .filter((agent): agent is RunAgentConfig => agent !== null);
    this.validateToolSchemasForAgents(
      resolved.map((agent) => ({
        id: agent.id,
        name: agent.name,
        role: agent.role,
        templateKey: agent.templateKey,
        tools: agent.tools,
      })),
      runId,
    );
  }

  private assertRunActionAvailable(runId: string, action: string): void {
    const activeAction = this.runActionLocks.get(runId);
    if (activeAction) {
      throw conflict(
        'RUN_ACTION_IN_PROGRESS',
        `Run ${runId} is busy with ${activeAction}; cannot ${action}`,
        { activeAction, action },
      );
    }
  }

  private async withRunActionLock<T>(
    runId: string,
    action: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertRunActionAvailable(runId, action);
    this.runActionLocks.set(runId, action);
    try {
      return await operation();
    } finally {
      if (this.runActionLocks.get(runId) === action) {
        this.runActionLocks.delete(runId);
      }
    }
  }

  async listTemplates(): Promise<AgentTemplateSummary[]> {
    const templates = await loadAgentTemplates(this.agentsDir);
    return templates.map(toAgentTemplateSummary);
  }

  private assertTemplateEditingAllowed(): void {
    const activeRun = this.store.findActiveRun();
    if (activeRun) {
      throw conflict(
        'ACTIVE_RUN_CONFIGURATION_FROZEN',
        `Stop run ${activeRun.id.slice(0, 8)} before editing agent templates`,
        { runId: activeRun.id, status: activeRun.status },
      );
    }
  }

  async createTemplate(input: CreateAgentTemplateInput): Promise<AgentTemplateSummary> {
    return this.configurationLock.runExclusive(async () => {
      this.assertTemplateEditingAllowed();
      const template = await createAgentTemplate(this.agentsDir, input);
      return toAgentTemplateSummary(template);
    });
  }

  async updateTemplate(key: string, input: AgentTemplateInput): Promise<AgentTemplateSummary> {
    return this.configurationLock.runExclusive(async () => {
      this.assertTemplateEditingAllowed();
      const template = await updateAgentTemplate(this.agentsDir, key, input);
      return toAgentTemplateSummary(template);
    });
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
    communicationTopology: unknown = [],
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
    this.validateToolSchemasForAgents(
      roster.map((agent) => ({
        id: agent.id,
        name: agent.displayName,
        role: agent.role,
        templateKey: agent.templateKey,
        tools: agent.tools,
      })),
    );
    const topology = normalizeTopologyInput(communicationTopology);
    assertTopologyFitsRoster(topology, templates, agentCounts);
    const runId = randomUUID();
    const repository: RunRepositorySnapshot = {
      repoUrl: project.repoUrl,
      baseBranch: project.baseBranch,
      repoAccess: project.repoAccess,
      credentialRef: project.credentialRef,
    };
    const inference = this.inferenceSnapshot ? await this.inferenceSnapshot() : 'standard';
    const config = redactRunConfigurationValue(
      buildRunConfigurationSnapshot({
        maxAgents: this.maxAgents,
        templates,
        agentCounts,
        inference,
        repository,
        environment: buildEnvironmentSnapshot(this.store),
        communicationTopology: topology,
      }),
    );

    const run = this.store.createRunWithAgents({
      id: runId,
      projectId,
      config,
      roster,
    });
    this.store.createRunConfigVersion({
      runId,
      version: 1,
      reason: 'run_created',
      config,
    });
    this.store.appendEvent({
      runId,
      type: 'run.created',
      payload: {
        projectId,
        agentCount: roster.length,
        maxAgents: this.maxAgents,
        configVersion: 1,
      },
    });

    return { run, roster: this.store.listRunAgents(runId) };
  }

  getRunDetail(runId: string): RunDetail {
    const run = this.requireRun(runId);
    this.store.reconcilePendingWorktreeCleanupConfirmations(runId);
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
      communicationTopology: parseStoredCommunicationTopology(
        this.store.getRunConfig(runId)?.communicationTopology,
      ),
      agentMessages: this.store.listAgentMessages(runId),
      configuration: this.getRunConfigurationState(run),
    };
  }

  private getRunConfigurationState(run: Run): RunConfigurationState {
    const config = this.store.getRunConfig(run.id) ?? {};
    const versions = this.store.listRunConfigVersions(run.id);
    const latest = versions.at(-1);
    const stagedCounts = numericRecord(config.agentCounts);
    const appliedCounts = numericRecord(latest?.config.agentCounts);
    const templateHashes = stringRecord(latest?.config.templateHashes ?? config.templateHashes);
    const stagedTopology = parseStoredCommunicationTopology(config.communicationTopology);
    const appliedTopology = latest
      ? parseStoredCommunicationTopology(latest.config.communicationTopology)
      : stagedTopology;
    return {
      version: latest?.version ?? 1,
      agentCounts: stagedCounts,
      appliedAgentCounts:
        Object.keys(appliedCounts).length > 0 ? appliedCounts : { ...stagedCounts },
      templateHashes,
      communicationTopology: stagedTopology,
      appliedCommunicationTopology: appliedTopology,
      versions: versions.map<RunConfigVersionSummary>((version) => {
        const inference = parseStoredInferenceSnapshot(version.config.inference);
        const environment = environmentSummary(version.config.environment);
        return {
          version: version.version,
          reason: version.reason,
          agentCounts: numericRecord(version.config.agentCounts),
          templateHashes: stringRecord(version.config.templateHashes),
          communicationTopology: parseStoredCommunicationTopology(
            version.config.communicationTopology,
          ),
          ...(inference ? { inference } : {}),
          ...(environment ? { environment } : {}),
          createdAt: version.createdAt,
        };
      }),
      canEdit: run.status === 'draft' || run.status === 'stopped',
    };
  }

  async updateRunConfiguration(
    runId: string,
    input: {
      agentCounts?: Record<string, number>;
      communicationTopology?: CommunicationEdge[];
    },
  ): Promise<RunDetail> {
    const initial = this.requireRun(runId);
    return this.withRunActionLock(runId, 'update configuration', async () => {
      const run = this.requireRun(initial.id);
      if (run.status !== 'draft' && run.status !== 'stopped') {
        throw conflict(
          'RUN_CONFIGURATION_FROZEN',
          `Stop run ${runId} before changing its configuration`,
          { status: run.status },
        );
      }
      const templates = await loadAgentTemplates(this.agentsDir);
      const config = this.store.getRunConfig(runId) ?? {};
      const stagedCounts = input.agentCounts ?? numericRecord(config.agentCounts);
      buildRoster(templates, stagedCounts, { maxAgents: this.maxAgents });
      const normalized = normalizeAgentCounts(templates, stagedCounts);
      const topology =
        input.communicationTopology !== undefined
          ? normalizeTopologyInput(input.communicationTopology)
          : parseStoredCommunicationTopology(config.communicationTopology);
      assertTopologyFitsRoster(topology, templates, normalized);
      this.store.stageRunConfiguration(runId, normalized, topology);
      this.store.appendEvent({
        runId,
        type: 'run.configuration.staged',
        payload: {
          agentCounts: normalized,
          communicationTopology: topology,
          communicationEdgeCount: topology.length,
          status: run.status,
        },
      });
      return this.getRunDetail(runId);
    });
  }

  private async validateEffectiveConfigurationToolSchemas(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const config = this.store.getRunConfig(runId) ?? {};
    const templates = await loadAgentTemplates(this.agentsDir);
    const normalizedCounts = normalizeAgentCounts(templates, numericRecord(config.agentCounts));
    const desiredBase = buildRoster(templates, normalizedCounts, {
      maxAgents: this.maxAgents,
      idFactory: () => randomUUID(),
    });
    this.validateToolSchemasForAgents(
      desiredBase.map((agent) => ({
        id: agent.id,
        name: agent.displayName,
        role: agent.role,
        templateKey: agent.templateKey,
        tools: agent.tools,
      })),
      run.id,
    );
  }

  async applyEffectiveConfiguration(
    runId: string,
    reason: 'start' | 'resume',
  ): Promise<{
    migrated: boolean;
    version: number;
    inserted: number;
    updated: number;
    retired: number;
  }> {
    const run = this.requireRun(runId);
    const config = this.store.getRunConfig(runId) ?? {};
    const templates = await loadAgentTemplates(this.agentsDir);
    const stagedCounts = numericRecord(config.agentCounts);
    const normalizedCounts = normalizeAgentCounts(templates, stagedCounts);
    const desiredBase = buildRoster(templates, normalizedCounts, {
      maxAgents: this.maxAgents,
      idFactory: () => randomUUID(),
    });
    this.validateToolSchemasForAgents(
      desiredBase.map((agent) => ({
        id: agent.id,
        name: agent.displayName,
        role: agent.role,
        templateKey: agent.templateKey,
        tools: agent.tools,
      })),
      runId,
    );
    const topology = parseStoredCommunicationTopology(config.communicationTopology);
    assertTopologyFitsRoster(topology, templates, normalizedCounts);
    const repository = run.repository ?? (isRecord(config.repository) ? config.repository : null);
    const resolvedInference = this.inferenceSnapshot ? await this.inferenceSnapshot() : undefined;
    const inference = resolvedInference
      ? preserveResolvedModelsOnOutage(resolvedInference, config.inference)
      : storedInferenceSnapshot(config.inference);
    const snapshot = redactRunConfigurationValue(
      buildRunConfigurationSnapshot({
        maxAgents: this.maxAgents,
        templates,
        agentCounts: normalizedCounts,
        inference,
        repository: repository as RunRepositorySnapshot | null,
        environment: buildEnvironmentSnapshot(this.store),
        communicationTopology: topology,
      }),
    );
    const versions = this.store.listRunConfigVersions(runId);
    const latest = versions.at(-1);
    if (latest && JSON.stringify(latest.config) === JSON.stringify(snapshot)) {
      return {
        migrated: false,
        version: latest.version,
        inserted: 0,
        updated: 0,
        retired: 0,
      };
    }

    const existingAgents = this.store.listRunAgents(runId);
    const existingBySlot = new Map(
      existingAgents.map((agent) => [`${agent.templateKey}:${agent.ordinal}`, agent]),
    );
    const desiredAgents = desiredBase.map((agent) => {
      const existing = existingBySlot.get(`${agent.templateKey}:${agent.ordinal}`);
      if (!existing) return agent;
      return {
        ...agent,
        id: existing.id,
        status:
          existing.status === 'retired' || existing.status === 'running' ? 'idle' : existing.status,
      };
    });
    const desiredIds = new Set(desiredAgents.map((agent) => agent.id));
    const retiredAgentIds = existingAgents
      .filter((agent) => !desiredIds.has(agent.id) && agent.status !== 'retired')
      .map((agent) => agent.id);
    const nextVersion = (latest?.version ?? 0) + 1;
    const applied = this.store.applyRunConfigurationVersion({
      runId,
      version: nextVersion,
      reason: reason === 'start' ? 'start_migration' : 'resume_migration',
      config: snapshot,
      desiredAgents,
      retiredAgentIds,
    });
    this.store.appendEvent({
      runId,
      type: 'run.configuration.versioned',
      payload: {
        version: nextVersion,
        previousVersion: latest?.version ?? null,
        reason: reason === 'start' ? 'start_migration' : 'resume_migration',
        insertedAgents: applied.inserted,
        updatedAgents: applied.updated,
        retiredAgents: applied.retired,
        agentCounts: snapshot.agentCounts,
        templateHashes: snapshot.templateHashes,
        inference: snapshot.inference,
        communicationEdgeCount: snapshot.communicationTopology.length,
      },
    });
    return {
      migrated: true,
      version: nextVersion,
      inserted: applied.inserted,
      updated: applied.updated,
      retired: applied.retired,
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
    this.assertRunActionAvailable(runId, 'complete run');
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
    this.assertRunActionAvailable(runId, 'request worktree cleanup');
    if (!isWorktreeCleanupAllowedForRunStatus(run.status)) {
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
    if (!isWorktreeCleanupEligibleTaskStatus(task.status)) {
      throw conflict(
        'TASK_WORKTREE_NOT_ELIGIBLE',
        `Task ${task.planTaskId} is ${task.status}; only failed or blocked preserved worktrees can be force-cleaned`,
        { status: task.status },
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
    if (existingPending) {
      const staleReason = this.cleanupConfirmationStateError(existingPending, task, worktree);
      if (!staleReason) return existingPending;
      this.store.resolveRunConfirmation(existingPending.id, 'failed', { error: staleReason });
    }

    const confirmation = this.store.createRunConfirmation({
      runId,
      kind: 'worktree_cleanup',
      payload: {
        worktreeId: worktree.id,
        taskId: task.id,
        planTaskId: task.planTaskId,
        taskTitle: task.title,
        taskStatus: task.status,
        taskAttemptCount: task.attemptCount,
        worktreeUpdatedAt: worktree.updatedAt,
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
        taskAttemptCount: task.attemptCount,
        worktreeUpdatedAt: worktree.updatedAt,
      },
    });
    return confirmation;
  }

  private cleanupConfirmationStateError(
    confirmation: RunConfirmation,
    task: { id: string; planTaskId: string; status: string; attemptCount: number },
    worktree: RunWorktree,
  ): string | null {
    const payload = confirmation.payload;
    if (payload.taskId !== task.id || payload.worktreeId !== worktree.id) {
      return 'Confirmation does not match the current task or worktree';
    }
    if (
      typeof payload.taskAttemptCount !== 'number' ||
      payload.taskAttemptCount !== task.attemptCount
    ) {
      return `Task ${task.planTaskId} attempts changed since cleanup was requested`;
    }
    if (payload.taskStatus !== task.status) {
      return `Task ${task.planTaskId} status changed from ${String(payload.taskStatus)} to ${task.status}`;
    }
    if (
      typeof payload.worktreeUpdatedAt !== 'string' ||
      payload.worktreeUpdatedAt !== worktree.updatedAt
    ) {
      return `Worktree ${worktree.branch} changed since cleanup was requested`;
    }
    if (payload.branch !== worktree.branch || payload.path !== worktree.path) {
      return `Worktree ${worktree.branch} path or branch changed since cleanup was requested`;
    }
    return null;
  }

  private reconcileAlreadyCleanedConfirmation(
    runId: string,
    confirmation: RunConfirmation,
  ): RunConfirmation | null {
    this.store.reconcilePendingWorktreeCleanupConfirmations(runId);
    const updated = this.store.getRunConfirmation(confirmation.id);
    return updated?.status === 'confirmed' ? updated : null;
  }

  async confirmRunConfirmation(
    runId: string,
    confirmationId: string,
  ): Promise<{ confirmation: RunConfirmation; worktree: RunWorktree | null }> {
    const initialRun = this.requireRun(runId);
    return this.withRunActionLock(runId, 'confirm worktree cleanup', async () => {
      const run = this.requireRun(initialRun.id);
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

      const reconciled = this.reconcileAlreadyCleanedConfirmation(runId, confirmation);
      if (reconciled) {
        const worktreeId =
          typeof confirmation.payload.worktreeId === 'string'
            ? confirmation.payload.worktreeId
            : null;
        return {
          confirmation: reconciled,
          worktree: worktreeId
            ? (this.store.listRunWorktrees(runId).find((entry) => entry.id === worktreeId) ?? null)
            : null,
        };
      }

      if (!isWorktreeCleanupAllowedForRunStatus(run.status)) {
        throw conflict(
          'RUN_STATE_BLOCKS_CLEANUP',
          `Stop execution before confirming cleanup of preserved worktrees for run ${runId}`,
          { status: run.status },
        );
      }

      const worktreeId =
        typeof confirmation.payload.worktreeId === 'string'
          ? confirmation.payload.worktreeId
          : null;
      const taskId =
        typeof confirmation.payload.taskId === 'string' ? confirmation.payload.taskId : null;
      if (!worktreeId || !taskId) {
        throw unprocessable(
          'CONFIRMATION_INVALID',
          `Confirmation ${confirmationId} is missing worktree or task metadata`,
        );
      }
      const worktree = this.store.listRunWorktrees(runId).find((entry) => entry.id === worktreeId);
      if (!worktree) {
        this.store.resolveRunConfirmation(confirmation.id, 'failed', {
          error: 'Worktree no longer exists',
        });
        throw notFound(
          'WORKTREE_NOT_FOUND',
          `Worktree ${worktreeId} was not found in run ${runId}`,
        );
      }
      if (worktree.status === 'removed') {
        const resolved = this.reconcileAlreadyCleanedConfirmation(runId, confirmation);
        if (resolved) return { confirmation: resolved, worktree };
        this.store.resolveRunConfirmation(confirmation.id, 'failed', {
          error: 'Worktree was already removed',
        });
        throw conflict(
          'WORKTREE_ALREADY_REMOVED',
          `Worktree ${worktreeId} has already been removed`,
        );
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
      const staleReason = this.cleanupConfirmationStateError(confirmation, task, worktree);
      if (staleReason) {
        this.store.resolveRunConfirmation(confirmation.id, 'failed', { error: staleReason });
        this.store.appendEvent({
          runId,
          taskId: task.id,
          type: 'run.worktree.cleanup_failed',
          payload: {
            confirmationId: confirmation.id,
            worktreeId: worktree.id,
            branch: worktree.branch,
            path: worktree.path,
            error: staleReason,
            manual: true,
            stale: true,
          },
        });
        throw conflict('CONFIRMATION_STALE', staleReason, {
          confirmationId: confirmation.id,
          taskAttemptCount: task.attemptCount,
          worktreeUpdatedAt: worktree.updatedAt,
        });
      }
      const cleaner = this.worktrees?.cleanupPreservedTaskWorktree;
      if (!cleaner) {
        throw new AppError(
          503,
          'WORKTREE_CLEANUP_UNAVAILABLE',
          'Preserved worktree cleanup is unavailable because VM/worktree access is not configured',
        );
      }

      const expectedTaskAttemptCount = task.attemptCount;
      const expectedTaskStatus = task.status;
      let result: TaskWorktreeCleanupResult;
      try {
        result = await cleaner.call(this.worktrees, runId, task.id, confirmation.id);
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
      }

      const latestRun = this.requireRun(runId);
      const latestTask = this.store.getTask(task.id);
      const stateChanged =
        !isWorktreeCleanupAllowedForRunStatus(latestRun.status) ||
        !latestTask ||
        latestTask.attemptCount !== expectedTaskAttemptCount ||
        latestTask.status !== expectedTaskStatus;
      const postCleanupStaleReason = stateChanged
        ? 'Run or task state changed while worktree cleanup was running'
        : null;
      if (postCleanupStaleReason) {
        this.store.appendEvent({
          runId,
          taskId: task.id,
          type: 'run.worktree.cleanup_completed_stale',
          payload: {
            confirmationId: confirmation.id,
            worktreeId: worktree.id,
            branch: worktree.branch,
            path: worktree.path,
            result,
            reason: postCleanupStaleReason,
            runStatus: latestRun.status,
            taskStatus: latestTask?.status ?? null,
            taskAttemptCount: latestTask?.attemptCount ?? null,
            manual: true,
            stale: true,
          },
        });
      }
      const resolved = this.store.resolveRunConfirmation(confirmation.id, 'confirmed', {
        result,
        ...(postCleanupStaleReason
          ? {
              stale: true,
              staleReason: postCleanupStaleReason,
              runStatus: latestRun.status,
              taskStatus: latestTask?.status ?? null,
              taskAttemptCount: latestTask?.attemptCount ?? null,
            }
          : {}),
      });
      return {
        confirmation: resolved ?? this.store.getRunConfirmation(confirmation.id) ?? confirmation,
        worktree: this.store.getRunWorktree(runId, worktree.branch) ?? worktree,
      };
    });
  }

  cancelRunConfirmation(runId: string, confirmationId: string): RunConfirmation {
    this.requireRun(runId);
    this.assertRunActionAvailable(runId, 'cancel confirmation');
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
    const initialRun = this.requireRun(runId);
    return this.withRunActionLock(runId, 'retry integration', async () => {
      const run = this.requireRun(initialRun.id);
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

      const latestRun = this.requireRun(runId);
      if (result.status === 'remediating') {
        if (latestRun.status !== 'waiting_for_user') {
          this.store.appendEvent({
            runId,
            type: 'run.integration.retried',
            payload: {
              status: result.status,
              prNumber: result.prNumber,
              prUrl: result.prUrl,
              mergeCommit: result.mergeCommit,
              remediation: result.remediation ?? null,
              error: null,
              runStatus: latestRun.status,
              stateChanged: true,
            },
          });
          return { run: latestRun, integrationResult: result };
        }
        if (!this.execution) {
          const error =
            'PR feedback remediation tasks are queued but the execution scheduler is unavailable';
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
              remediation: result.remediation ?? null,
              error,
              runStatus: current.status,
            },
          });
          return { run: current, integrationResult: result };
        }
        const resumed = this.store.restartExecutionForRemediation(runId);
        if (!resumed) {
          const current = this.requireRun(runId);
          this.store.appendEvent({
            runId,
            type: 'run.integration.retried',
            payload: {
              status: result.status,
              prNumber: result.prNumber,
              prUrl: result.prUrl,
              mergeCommit: result.mergeCommit,
              remediation: result.remediation ?? null,
              error: null,
              runStatus: current.status,
              stateChanged: true,
            },
          });
          return { run: current, integrationResult: result };
        }
        this.store.appendEvent({
          runId,
          type: 'run.integration.retried',
          payload: {
            status: result.status,
            prNumber: result.prNumber,
            prUrl: result.prUrl,
            mergeCommit: result.mergeCommit,
            remediation: result.remediation ?? null,
            error: null,
            runStatus: resumed.status,
          },
        });
        this.execution.start(runId);
        return { run: resumed, integrationResult: result };
      }
      const error = result.status === 'blocked' ? (result.error ?? 'Integration is blocked') : null;
      if (latestRun.status !== 'waiting_for_user') {
        this.store.appendEvent({
          runId,
          type: 'run.integration.retried',
          payload: {
            status: result.status,
            prNumber: result.prNumber,
            prUrl: result.prUrl,
            mergeCommit: result.mergeCommit,
            error,
            runStatus: latestRun.status,
            stateChanged: true,
          },
        });
        return { run: latestRun, integrationResult: result };
      }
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
    });
  }

  getExecutionHistory(runId: string, filter: RunHistoryFilter = {}): RunExecutionHistory {
    this.requireRun(runId);
    return {
      runId,
      inferenceRequests: this.store.listInferenceRequests(runId, filter),
      messages: this.store.listConversationMessages(runId, filter),
      agentMessages: this.store.listAgentMessages(runId, filter),
      toolCalls: this.store.listToolCalls(runId, filter),
      terminalCommands: this.store.listTerminalCommands(runId, filter),
      checkpoints: this.store.listCheckpoints(runId, filter),
      artifacts: this.store.listArtifacts(runId, filter),
      compactions: this.store.listContextCompactions(runId, filter),
      workingNotes: this.store.listWorkingNotes(runId, filter),
      usage: this.store.listUsageLedger(runId),
    };
  }

  listContextCompactions(runId: string, filter: RunHistoryFilter = {}) {
    this.requireRun(runId);
    return this.store.listContextCompactions(runId, filter);
  }

  listWorkingNotes(runId: string, filter: RunHistoryFilter = {}) {
    this.requireRun(runId);
    return this.store.listWorkingNotes(runId, filter);
  }

  listAgentMessages(runId: string, filter: RunHistoryFilter = {}) {
    this.requireRun(runId);
    return this.store.listAgentMessages(runId, filter);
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
    const initial = this.requireRun(runId);
    return this.withRunActionLock(runId, 'start run', () =>
      this.configurationLock.runExclusive(async () => {
        const run = this.requireRun(initial.id);
        if (run.status !== 'draft') {
          throw conflict('RUN_NOT_DRAFT', `Run ${runId} cannot start from status ${run.status}`);
        }
        this.assertNoOtherActiveRun(runId);
        await this.validateEffectiveConfigurationToolSchemas(runId);

        const workspace = this.workspaces ? await this.workspaces.provision(runId) : null;
        const migration = await this.applyEffectiveConfiguration(runId, 'start');
        const updated = this.store.startRun(runId);
        this.store.appendEvent({
          runId,
          type: 'run.started',
          payload: {
            status: updated.status,
            workspacePath: workspace?.vmWorkspacePath ?? null,
            baseCommit: workspace?.baseCommit ?? null,
            configVersion: migration.version,
            configurationMigrated: migration.migrated,
          },
        });
        return updated;
      }),
    );
  }

  validatePlanForRun(runId: string, rawPlan: unknown): { plan?: PlanContent; issues: PlanIssue[] } {
    this.requireRun(runId);
    const validation = validatePlanContent(rawPlan);
    const issues: PlanIssue[] = [...validation.issues];
    if (validation.plan) {
      issues.push(
        ...validatePlanAgainstRoster(
          validation.plan,
          this.store.listRunAgents(runId).filter((agent) => agent.status !== 'retired'),
        ),
      );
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
    const issues = validatePlanAgainstRoster(
      plan,
      this.store.listRunAgents(runId).filter((agent) => agent.status !== 'retired'),
    );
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
    this.assertRunActionAvailable(runId, 'record remediation decision');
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
    this.assertRunActionAvailable(runId, 'stop run');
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

  async resumeRun(runId: string): Promise<Run> {
    const initial = this.requireRun(runId);
    return this.withRunActionLock(runId, 'resume run', () =>
      this.configurationLock.runExclusive(async () => {
        const run = this.requireRun(initial.id);
        if (run.status !== 'stopped') {
          throw conflict('RUN_NOT_STOPPED', `Run ${runId} is not stopped`);
        }
        this.assertNoOtherActiveRun(runId);
        await this.validateEffectiveConfigurationToolSchemas(runId);

        const migration = await this.applyEffectiveConfiguration(runId, 'resume');
        const plan = this.store.getPlan(runId);
        let planValidationIssues: PlanIssue[] = [];
        let nextStatus: RunStatus;
        if (run.approvedPlanVersion === run.planVersion && run.planVersion > 0) {
          planValidationIssues = plan
            ? validatePlanAgainstRoster(
                plan,
                this.store.listRunAgents(runId).filter((agent) => agent.status !== 'retired'),
              )
            : [];
          nextStatus = planValidationIssues.length > 0 ? 'plan_review' : 'approved';
        } else if (run.planVersion > 0) {
          const hasUnresolved = plan
            ? this.questionState(runId, plan).unresolvedQuestionIds.length > 0
            : false;
          nextStatus = hasUnresolved ? 'awaiting_answers' : 'plan_review';
        } else {
          nextStatus = 'planning';
        }
        const updated = this.store.resumeRun(runId, nextStatus);
        const invalidated = this.store.invalidatePendingWorktreeCleanupConfirmations(
          runId,
          'Run was resumed after the cleanup confirmation was requested',
        );
        if (invalidated > 0) {
          this.store.appendEvent({
            runId,
            type: 'run.worktree.cleanup_invalidated',
            payload: {
              count: invalidated,
              reason: 'Run was resumed after the cleanup confirmation was requested',
            },
          });
        }
        if (planValidationIssues.length > 0) {
          this.store.appendEvent({
            runId,
            type: 'run.plan.revalidation_failed',
            payload: {
              planVersion: run.planVersion,
              issues: planValidationIssues,
              nextStatus,
            },
          });
        }
        this.store.appendEvent({
          runId,
          type: 'run.resumed',
          payload: {
            status: nextStatus,
            configVersion: migration.version,
            configurationMigrated: migration.migrated,
            ...(planValidationIssues.length > 0 ? { planValidationIssues } : {}),
          },
        });
        return updated;
      }),
    );
  }

  async startExecution(runId: string): Promise<Run> {
    const initial = this.requireRun(runId);
    return this.withRunActionLock(runId, 'start execution', async () => {
      const run = this.requireRun(initial.id);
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
      const rosterIssues = validatePlanAgainstRoster(
        plan,
        this.store.listRunAgents(runId).filter((agent) => agent.status !== 'retired'),
      );
      if (rosterIssues.length > 0) {
        throw unprocessable(
          'PLAN_INVALID',
          'The approved plan is incompatible with the configured roster',
          { issues: rosterIssues },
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

      this.validateStoredRunToolSchemas(runId);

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
      const invalidated = this.store.invalidatePendingWorktreeCleanupConfirmations(
        runId,
        'Run execution restarted after the cleanup confirmation was requested',
      );
      if (invalidated > 0) {
        this.store.appendEvent({
          runId,
          type: 'run.worktree.cleanup_invalidated',
          payload: {
            count: invalidated,
            reason: 'Run execution restarted after the cleanup confirmation was requested',
          },
        });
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
    });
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
