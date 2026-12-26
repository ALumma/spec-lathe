import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanContent } from '../../shared/plan';
import type { RunWorkspace, RunWorktree } from '../../shared/types';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { EMPTY_TASK_USAGE, Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { ConfigurationLock } from './configuration-lock';
import { EnvironmentConfigService } from './environment-config-service';
import { ExecutionScheduler } from './execution-scheduler';
import { RunService, type ExecutionStarter, type RunWorktreeProvisioner } from './run-service';
import type { RunWorkspaceProvisioner } from './run-workspace-service';

const templateWriteHooks = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  reached: null as (() => void) | null,
}));

vi.mock('../domain/templates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../domain/templates')>();
  return {
    ...actual,
    updateAgentTemplate: async (...args: Parameters<typeof actual.updateAgentTemplate>) => {
      templateWriteHooks.reached?.();
      if (templateWriteHooks.gate) await templateWriteHooks.gate;
      return actual.updateAgentTemplate(...args);
    },
  };
});

function templateMarkdown(options: {
  key: string;
  name: string;
  role: string;
  locked?: boolean;
}): string {
  return `---
key: ${options.key}
name: ${options.name}
role: ${options.role}
description: Test template
locked: ${options.locked ?? false}
tools:
  - shell
permissions:
  - workspace.read
maxTurns: 30
---

You are the ${options.name} in a test run.
`;
}

class FakeProvisioner implements RunWorkspaceProvisioner {
  readonly provisioned: string[] = [];
  failure: Error | null = null;

  async provision(runId: string): Promise<RunWorkspace> {
    if (this.failure) throw this.failure;
    this.provisioned.push(runId);
    return {
      id: 'workspace-1',
      runId,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: 'a'.repeat(40),
      vmWorkspacePath: `/Users/admin/spec-lathe/runs/${runId}/repo`,
      cloneStatus: 'ready',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    };
  }
}

class FakeWorktrees implements RunWorktreeProvisioner {
  readonly provisioned: string[] = [];
  failure: Error | null = null;
  onProvision: ((runId: string) => void) | null = null;

  async ensureIntegrationWorktree(runId: string): Promise<RunWorktree> {
    if (this.failure) throw this.failure;
    this.provisioned.push(runId);
    this.onProvision?.(runId);
    return {
      id: 'worktree-1',
      runId,
      runWorkspaceId: 'workspace-1',
      taskId: null,
      branch: `spec-lathe/run-${runId.slice(0, 8)}/integration`,
      path: `/Users/admin/spec-lathe/runs/${runId}/integration`,
      baseCommit: 'a'.repeat(40),
      status: 'ready',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    };
  }
}

class FakeScheduler implements ExecutionStarter {
  readonly started: string[] = [];

  start(runId: string): void {
    this.started.push(runId);
  }
}

function plan(): PlanContent {
  return {
    summary: 'Build the intake flow.',
    designMarkdown: '# Design',
    integrationPolicy: 'auto-merge',
    assumptions: [],
    blockingQuestions: [],
    requirements: [
      { id: 'R-1', title: 'Persist a project', source: 'PRD §1', disposition: 'planned' },
      { id: 'R-2', title: 'Verify the flow', source: 'PRD §2', disposition: 'planned' },
    ],
    tasks: [
      {
        id: 'T-1',
        title: 'Implement intake',
        description: 'Persist the project.',
        role: 'worker',
        requirementIds: ['R-1'],
        dependsOn: [],
        acceptanceCriteria: ['The project can be fetched'],
        fileScopes: ['src/server'],
      },
      {
        id: 'T-2',
        title: 'Verify intake',
        description: 'Review the flow.',
        role: 'reviewer',
        requirementIds: ['R-2'],
        dependsOn: ['T-1'],
        acceptanceCriteria: ['The flow is verified'],
        fileScopes: [],
      },
    ],
  };
}

function planWithQuestions(): PlanContent {
  return {
    ...plan(),
    assumptions: ['The initial release can use SQLite.'],
    blockingQuestions: [
      {
        id: 'Q-1',
        question: 'Which persistence engine should be used?',
        reason: 'The choice changes the architecture and migration strategy.',
        options: ['SQLite', 'Postgres'],
      },
    ],
  };
}

describe('RunService repository credential gate', () => {
  let agentsDir: string;
  let db: DatabaseConnection;
  let store: Store;
  let service: RunService;

  beforeAll(async () => {
    agentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-run-service-'));
    await Promise.all([
      writeFile(
        join(agentsDir, 'planner.md'),
        templateMarkdown({ key: 'planner', name: 'Planner', role: 'planner', locked: true }),
      ),
      writeFile(
        join(agentsDir, 'worker.md'),
        templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
      ),
      writeFile(
        join(agentsDir, 'reviewer.md'),
        templateMarkdown({ key: 'reviewer', name: 'Reviewer', role: 'reviewer' }),
      ),
    ]);
  });

  afterAll(async () => {
    await rm(agentsDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    service = new RunService(store, agentsDir);
  });

  afterEach(() => {
    db.close();
  });

  function createWriteProject() {
    return service.createProject({
      name: 'Write project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'write',
    });
  }

  async function createApprovedRun(target: RunService): Promise<string> {
    const project = target.createProject({
      name: 'Execution project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await target.createRun(project.id, { worker: 1, reviewer: 1 });
    await target.startRun(created.run.id);
    target.submitPlan(created.run.id, plan());
    target.approvePlan(created.run.id);
    return created.run.id;
  }

  async function createPlanningRun(target: RunService = service): Promise<string> {
    const project = target.createProject({
      name: 'Question gate project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await target.createRun(project.id, { worker: 1, reviewer: 1 });
    await target.startRun(created.run.id);
    return created.run.id;
  }

  async function createExhaustedRun(
    target: RunService = service,
    options: { stop?: boolean; noiseEventsBeforeExhaustion?: number } = {},
  ): Promise<string> {
    const runId = await createPlanningRun(target);
    target.submitPlan(runId, plan());
    target.approvePlan(runId);
    await target.startExecution(runId);

    const tasks = store.listRunTasks(runId);
    const reviewer = tasks.find((task) => task.role === 'reviewer')!;
    const reviewerAgent = store.listRunAgents(runId).find((agent) => agent.role === 'reviewer')!;
    const attempt = store.createTaskAttempt({ taskId: reviewer.id, agentId: reviewerAgent.id });
    store.finishTaskAttempt(attempt.id, {
      status: 'succeeded',
      usage: EMPTY_TASK_USAGE,
      resultSummary: 'Reviewer returned fail after remediation exhaustion',
      evidence: [],
      error: null,
    });
    store.appendTaskEvidence({
      taskId: reviewer.id,
      taskAttemptId: attempt.id,
      kind: 'review',
      summary: 'Review verdict: fail',
      payload: {
        verdict: 'fail',
        findings: ['The acceptance test still fails'],
        requiredChanges: ['Fix the failing acceptance test'],
      },
    });
    store.setRunAgentStatus(reviewerAgent.id, 'idle');
    for (const task of tasks) {
      store.setTaskStatus(task.id, 'succeeded');
    }
    store.setRunStatus(runId, 'waiting_for_user', {
      fromStatus: 'executing',
      error:
        'Human consultation required: Review remediation reached its 4-round limit; Reviewer task T-2 returned verdict fail',
    });
    for (let index = 0; index < (options.noiseEventsBeforeExhaustion ?? 0); index += 1) {
      store.appendEvent({ runId, type: 'test.noise', payload: { index } });
    }
    store.appendEvent({
      runId,
      type: 'run.remediation.exhausted',
      payload: {
        planVersion: 1,
        reason: 'Review remediation reached its 4-round limit',
        issues: ['Reviewer task T-2 returned verdict fail'],
        requiredChanges: ['Fix the failing acceptance test'],
        failedReviews: [
          {
            taskId: reviewer.id,
            planTaskId: 'T-2',
            remediationRound: 4,
            findings: ['The acceptance test still fails'],
            requiredChanges: ['Fix the failing acceptance test'],
          },
        ],
        remediationRounds: 4,
        maxRemediationRounds: 4,
        humanConsultationRequired: true,
        autoMergeAllowed: false,
      },
    });
    if (options.stop) target.stopRun(runId);
    return runId;
  }

  it('provisions a workspace before starting a run', async () => {
    const provisioner = new FakeProvisioner();
    const withWorkspace = new RunService(store, agentsDir, 8, provisioner);
    const project = withWorkspace.createProject({
      name: 'Read project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await withWorkspace.createRun(project.id, { worker: 1, reviewer: 1 });

    const run = await withWorkspace.startRun(created.run.id);

    expect(provisioner.provisioned).toEqual([created.run.id]);
    expect(run.status).toBe('planning');
    const started = store.listEvents(created.run.id).find((event) => event.type === 'run.started');
    expect(started?.payload).toMatchObject({
      workspacePath: `/Users/admin/spec-lathe/runs/${created.run.id}/repo`,
      baseCommit: 'a'.repeat(40),
    });
  });

  it('leaves the run in draft when workspace provisioning fails', async () => {
    const provisioner = new FakeProvisioner();
    provisioner.failure = new Error('clone failed');
    const withWorkspace = new RunService(store, agentsDir, 8, provisioner);
    const project = withWorkspace.createProject({
      name: 'Read project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await withWorkspace.createRun(project.id, { worker: 1, reviewer: 1 });

    await expect(withWorkspace.startRun(created.run.id)).rejects.toThrow('clone failed');

    expect(store.getRun(created.run.id)?.status).toBe('draft');
    expect(store.listEvents(created.run.id).some((event) => event.type === 'run.started')).toBe(
      false,
    );
  });

  it('blocks a write-access run until the credential is verified', async () => {
    const project = createWriteProject();

    await expect(service.createRun(project.id, { worker: 1, reviewer: 1 })).rejects.toMatchObject({
      code: 'REPOSITORY_CREDENTIAL_REQUIRED',
    });

    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'pending',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    await expect(service.createRun(project.id, { worker: 1, reviewer: 1 })).rejects.toMatchObject({
      code: 'REPOSITORY_CREDENTIAL_REQUIRED',
    });
  });

  it('updates repository settings and invalidates an existing credential', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    const result = service.updateRepository(project.id, {
      repoUrl: 'https://github.com/example/other-repo.git',
      baseBranch: 'release/v1',
      repoAccess: 'read',
    });

    expect(result.project).toMatchObject({
      repoUrl: 'https://github.com/example/other-repo.git',
      baseBranch: 'release/v1',
      repoAccess: 'read',
    });
    expect(result.credential?.status).toBe('pending');
  });

  it('does not invalidate a credential when repository settings are unchanged', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    const result = service.updateRepository(project.id, {
      repoUrl: project.repoUrl ?? undefined,
      baseBranch: project.baseBranch,
      repoAccess: project.repoAccess,
    });

    expect(result.credential?.status).toBe('verified');
  });

  it('blocks repository edits while a run is active', async () => {
    const project = service.createProject({
      name: 'Read project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });
    await service.startRun(created.run.id);

    try {
      service.updateRepository(project.id, { baseBranch: 'release/v1' });
      expect.fail('Expected repository update to be rejected');
    } catch (error) {
      expect(error).toMatchObject({ code: 'PROJECT_RUN_ACTIVE' });
    }
  });

  it('snapshots a verified write credential into the run', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    const result = await service.createRun(project.id, { worker: 1, reviewer: 1 });

    expect(result.run.repository).toEqual({
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'write',
      credentialRef: credential.id,
    });
  });

  it('uses a verified PAT as the active write credential and invalidates it on repository edits', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'pat',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/github_token',
      publicKey: '',
      status: 'verified',
      pullRequestAccess: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });
    expect(created.run.repository?.credentialRef).toBe(credential.id);
    expect(service.getProjectDetail(project.id).patCredential).toMatchObject({
      id: credential.id,
      status: 'verified',
      pullRequestAccess: 'verified',
    });

    const updated = service.updateRepository(project.id, { baseBranch: 'release/v1' });
    expect(updated.patCredential).toMatchObject({
      id: credential.id,
      status: 'pending',
      pullRequestAccess: 'unchecked',
    });
  });

  it('exposes parsed integration results and Git operations on run detail', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'pat',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/github_token',
      publicKey: '',
      status: 'verified',
      pullRequestAccess: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);
    const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });
    const runId = created.run.id;
    const operation = store.beginGitOperation({
      runId,
      kind: 'push',
      sourceBranch: 'integration',
      targetBranch: 'integration',
      sourceCommit: 'a'.repeat(40),
      idempotencyKey: `push:${runId}:integration:${'a'.repeat(40)}`,
      status: 'succeeded',
    });
    store.appendEvent({
      runId,
      type: 'run.integration.completed',
      payload: {
        policy: 'review',
        autoMergeAllowed: false,
        status: 'pr_open',
        branch: 'integration',
        baseBranch: 'main',
        headCommit: 'a'.repeat(40),
        prNumber: 12,
        prUrl: 'https://github.com/example/spec-lathe/pull/12',
        prState: 'open',
        mergeCommit: null,
        error: null,
        feedback: null,
      },
    });

    const detail = service.getRunDetail(runId);

    expect(detail.integrationResult).toMatchObject({
      policy: 'review',
      autoMergeAllowed: false,
      status: 'pr_open',
      prNumber: 12,
      prUrl: 'https://github.com/example/spec-lathe/pull/12',
      prState: 'open',
      mergeCommit: null,
    });
    expect(detail.gitOperations).toEqual([operation]);
  });

  it('creates the integration worktree before starting execution', async () => {
    const worktrees = new FakeWorktrees();
    const withWorktrees = new RunService(store, agentsDir, 8, undefined, worktrees);
    const runId = await createApprovedRun(withWorktrees);

    const run = await withWorktrees.startExecution(runId);

    expect(worktrees.provisioned).toEqual([runId]);
    expect(run.status).toBe('executing');
    expect(store.listRunTasks(runId)).toHaveLength(2);
  });

  it('starts persisted dispatch after execution begins', async () => {
    const worktrees = new FakeWorktrees();
    const scheduler = new FakeScheduler();
    const withBoth = new RunService(store, agentsDir, 8, undefined, worktrees, scheduler);
    const runId = await createApprovedRun(withBoth);

    await withBoth.startExecution(runId);

    expect(scheduler.started).toEqual([runId]);
  });

  it('leaves the run approved when integration worktree creation fails', async () => {
    const worktrees = new FakeWorktrees();
    const scheduler = new FakeScheduler();
    const withWorktrees = new RunService(store, agentsDir, 8, undefined, worktrees, scheduler);
    const runId = await createApprovedRun(withWorktrees);
    worktrees.failure = new Error('worktree unavailable');

    await expect(withWorktrees.startExecution(runId)).rejects.toThrow('worktree unavailable');

    expect(store.getRun(runId)?.status).toBe('approved');
    expect(store.listRunTasks(runId)).toHaveLength(0);
    expect(store.listEvents(runId).some((event) => event.type === 'run.execution_started')).toBe(
      false,
    );
    expect(scheduler.started).toEqual([]);
  });

  it('rejects an execution start that loses the status race', async () => {
    const worktrees = new FakeWorktrees();
    const withWorktrees = new RunService(store, agentsDir, 8, undefined, worktrees);
    const runId = await createApprovedRun(withWorktrees);
    worktrees.onProvision = () => {
      const plan = store.getPlan(runId);
      if (plan) store.startExecution(runId, plan);
    };

    await expect(withWorktrees.startExecution(runId)).rejects.toMatchObject({
      code: 'RUN_STATE_CHANGED',
    });

    expect(store.getRun(runId)?.status).toBe('executing');
    expect(store.listRunTasks(runId)).toHaveLength(2);
  });

  it('moves to awaiting_answers and blocks approval until blocking questions are answered', async () => {
    const runId = await createPlanningRun();

    const submitted = service.submitPlan(runId, planWithQuestions());

    expect(submitted.run.status).toBe('awaiting_answers');
    expect(submitted.plan?.assumptions).toEqual(['The initial release can use SQLite.']);
    expect(submitted.plan?.blockingQuestions).toHaveLength(1);
    expect(submitted.unresolvedQuestionIds).toEqual(['Q-1']);
    expect(store.listEvents(runId).some((event) => event.type === 'run.awaiting_answers')).toBe(
      true,
    );
    expect(() => service.approvePlan(runId)).toThrow(
      expect.objectContaining({ code: 'BLOCKING_QUESTIONS_UNRESOLVED' }),
    );

    const answered = service.answerBlockingQuestion(runId, 'Q-1', 'SQLite');

    expect(answered.run.status).toBe('plan_review');
    expect(answered.unresolvedQuestionIds).toEqual([]);
    expect(answered.questionAnswers).toMatchObject([{ questionId: 'Q-1', answer: 'SQLite' }]);
    expect(store.listEvents(runId).some((event) => event.type === 'run.answers_resolved')).toBe(
      true,
    );

    const approved = service.approvePlan(runId);
    expect(approved.run.status).toBe('approved');
  });

  it('requires a new answer when a redraft has the same blocking question', async () => {
    const runId = await createPlanningRun();
    service.submitPlan(runId, planWithQuestions());
    service.answerBlockingQuestion(runId, 'Q-1', 'SQLite');

    const redrafted = service.submitPlan(runId, planWithQuestions());

    expect(redrafted.plan?.version).toBe(2);
    expect(redrafted.run.status).toBe('awaiting_answers');
    expect(redrafted.unresolvedQuestionIds).toEqual(['Q-1']);
    expect(redrafted.questionAnswers).toEqual([]);
  });

  it('allows an explicit override to move blocking questions to plan review', async () => {
    const runId = await createPlanningRun();
    service.submitPlan(runId, planWithQuestions());

    const overridden = service.overrideBlockingQuestions(runId, 'Proceed with SQLite first');

    expect(overridden.run.status).toBe('plan_review');
    expect(overridden.unresolvedQuestionIds).toEqual([]);
    expect(overridden.questionOverride).toMatchObject({ reason: 'Proceed with SQLite first' });
    const event = store
      .listEvents(runId)
      .find((entry) => entry.type === 'run.blocking_questions_overridden');
    expect(event?.payload).toMatchObject({
      planVersion: 1,
      questionIds: ['Q-1'],
      reason: 'Proceed with SQLite first',
    });
    expect(service.approvePlan(runId).run.status).toBe('approved');
  });

  it('blocks execution if an approved run still carries unresolved questions', async () => {
    const worktrees = new FakeWorktrees();
    const withWorktrees = new RunService(store, agentsDir, 8, undefined, worktrees);
    const runId = await createPlanningRun(withWorktrees);
    withWorktrees.submitPlan(runId, planWithQuestions());
    const plan = store.getPlan(runId)!;
    store.approvePlan(runId, plan.version);

    await expect(withWorktrees.startExecution(runId)).rejects.toMatchObject({
      code: 'BLOCKING_QUESTIONS_UNRESOLVED',
    });
    expect(worktrees.provisioned).toEqual([]);
    expect(store.getRun(runId)?.status).toBe('approved');
  });

  it('restores awaiting_answers on resume when questions remain unresolved', async () => {
    const runId = await createPlanningRun();
    service.submitPlan(runId, planWithQuestions());
    service.stopRun(runId);

    const resumed = await service.resumeRun(runId);

    expect(resumed.status).toBe('awaiting_answers');

    service.answerBlockingQuestion(runId, 'Q-1', 'SQLite');
    service.stopRun(runId);
    expect((await service.resumeRun(runId)).status).toBe('plan_review');
  });

  it('uses the normal not-in-review error when awaiting_answers was already fully resolved', async () => {
    const runId = await createPlanningRun();
    const submitted = service.submitPlan(runId, planWithQuestions());
    store.saveQuestionAnswer({
      runId,
      planVersion: submitted.plan!.version,
      questionId: 'Q-1',
      answer: 'SQLite',
    });

    expect(() => service.approvePlan(runId)).toThrow(
      expect.objectContaining({ code: 'PLAN_NOT_IN_REVIEW' }),
    );
  });

  it('keeps the original override timestamp when an override is updated', async () => {
    const runId = await createPlanningRun();
    const first = store.saveQuestionOverride({
      runId,
      planVersion: 1,
      reason: 'First reason',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = store.saveQuestionOverride({
      runId,
      planVersion: 1,
      reason: 'Updated reason',
    });

    expect(second.reason).toBe('Updated reason');
    expect(second.createdAt).toBe(first.createdAt);
  });

  it('rejects proceeding without auto-merge before remediation is exhausted', async () => {
    const runId = await createPlanningRun();
    service.submitPlan(runId, plan());
    service.approvePlan(runId);

    expect(() => service.proceedWithoutAutoMerge(runId)).toThrow(
      expect.objectContaining({ code: 'RUN_NOT_AWAITING_REMEDIATION_DECISION' }),
    );

    await service.startExecution(runId);
    store.setRunStatus(runId, 'waiting_for_user', {
      fromStatus: 'executing',
      error: 'Execution paused because no runnable tasks remain',
    });
    expect(() => service.proceedWithoutAutoMerge(runId)).toThrow(
      expect.objectContaining({ code: 'REMEDIATION_NOT_EXHAUSTED' }),
    );
  });

  it('records an explicit human decision to proceed without auto-merge after exhaustion', async () => {
    const runId = await createExhaustedRun();

    const detail = service.proceedWithoutAutoMerge(runId, 'Review the branch manually');

    expect(detail.run.status).toBe('approved');
    expect(detail.run.error).toBeNull();
    expect(detail.run.remediationDecision).toMatchObject({
      kind: 'proceed_without_auto_merge',
      decidedBy: 'human',
      reason: 'Review the branch manually',
    });
    expect(detail.run.remediationDecision?.decidedAt).toBeTruthy();
    expect(detail.effectiveIntegrationPolicy).toBe('review');
    expect(detail.remediationExhaustion).toMatchObject({
      planVersion: 1,
      remediationRounds: 4,
      maxRemediationRounds: 4,
      requiredChanges: ['Fix the failing acceptance test'],
    });
    const event = store
      .listEvents(runId)
      .find((entry) => entry.type === 'run.remediation.proceeded_without_auto_merge');
    expect(event?.payload).toMatchObject({
      planVersion: 1,
      previousStatus: 'waiting_for_user',
      nextStatus: 'approved',
      decision: 'proceed_without_auto_merge',
      decidedBy: 'human',
      reason: 'Review the branch manually',
      autoMergeAllowed: false,
      integrationPolicy: 'review',
      humanConsultationRequired: false,
      requiredChanges: ['Fix the failing acceptance test'],
      issues: ['Reviewer task T-2 returned verdict fail'],
    });
    expect(event?.payload).toMatchObject({
      failedReviews: [
        expect.objectContaining({
          planTaskId: 'T-2',
          requiredChanges: ['Fix the failing acceptance test'],
        }),
      ],
    });

    const repeated = service.proceedWithoutAutoMerge(runId, 'A different reason');
    expect(repeated.run.remediationDecision?.reason).toBe('Review the branch manually');
    expect(
      store
        .listEvents(runId)
        .filter((entry) => entry.type === 'run.remediation.proceeded_without_auto_merge'),
    ).toHaveLength(1);
  });

  it('records the decision while stopped without resuming the run', async () => {
    const runId = await createExhaustedRun(service, { stop: true });

    const detail = service.proceedWithoutAutoMerge(runId);

    expect(detail.run.status).toBe('stopped');
    expect(detail.run.error).toBeNull();
    expect(detail.effectiveIntegrationPolicy).toBe('review');
    expect(detail.run.remediationDecision).toMatchObject({
      kind: 'proceed_without_auto_merge',
      reason: null,
    });
    expect((await service.resumeRun(runId)).status).toBe('approved');
  });

  it('does not revive a run stopped between the status read and the decision update', async () => {
    const runId = await createExhaustedRun();
    const original = store.recordRemediationDecision.bind(store);
    const spy = vi.spyOn(store, 'recordRemediationDecision').mockImplementation((input) => {
      store.stopRun(runId);
      return original(input);
    });

    try {
      const detail = service.proceedWithoutAutoMerge(runId, 'Review manually');

      expect(detail.run.status).toBe('stopped');
      expect(detail.run.error).toBeNull();
      const event = store.findLatestRunEvent(runId, 'run.remediation.proceeded_without_auto_merge');
      expect(event?.payload).toMatchObject({
        previousStatus: 'stopped',
        nextStatus: 'stopped',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('rolls back the decision when its audit event cannot be recorded', async () => {
    const runId = await createExhaustedRun();
    db.exec(`
      CREATE TRIGGER fail_remediation_event
      BEFORE INSERT ON events
      WHEN NEW.type = 'run.remediation.proceeded_without_auto_merge'
      BEGIN
        SELECT RAISE(ABORT, 'event insert failed');
      END;
    `);

    expect(() => service.proceedWithoutAutoMerge(runId, 'Review manually')).toThrow(
      /event insert failed/,
    );

    const run = store.getRun(runId);
    expect(run?.status).toBe('waiting_for_user');
    expect(run?.remediationDecision).toBeNull();
    expect(run?.error).toContain('Human consultation required');
    expect(
      store.findLatestRunEvent(runId, 'run.remediation.proceeded_without_auto_merge'),
    ).toBeNull();
  });

  it('finds remediation exhaustion beyond the paginated event feed', async () => {
    const runId = await createExhaustedRun(service, { noiseEventsBeforeExhaustion: 1_050 });

    const detail = service.getRunDetail(runId);
    expect(detail.events).toHaveLength(1_000);
    expect(detail.events.at(-1)).toMatchObject({ type: 'run.remediation.exhausted' });
    expect(detail.events.at(-1)?.seq).toBe(
      store.findLatestRunEvent(runId, 'run.remediation.exhausted')?.seq,
    );
    expect(detail.remediationExhaustion).toMatchObject({
      remediationRounds: 4,
      requiredChanges: ['Fix the failing acceptance test'],
    });

    const decided = service.proceedWithoutAutoMerge(runId);
    expect(decided.run.status).toBe('approved');
  });

  it('completes without auto-merge when execution starts after the decision', async () => {
    const runId = await createExhaustedRun();
    const scheduler = new ExecutionScheduler({
      store,
      runtime: {
        runTask: async () => {
          throw new Error('No task should run after remediation exhaustion');
        },
      },
      maxConcurrent: 1,
      retryDelayMs: 0,
    });
    let scheduled: Promise<void> | null = null;
    const withScheduler = new RunService(store, agentsDir, 8, undefined, undefined, {
      start: (id) => {
        scheduled = scheduler.run(id);
      },
    });

    const decided = withScheduler.proceedWithoutAutoMerge(runId, 'Review the branch manually');
    expect(decided.run.status).toBe('approved');
    expect(decided.effectiveIntegrationPolicy).toBe('review');
    await withScheduler.startExecution(runId);
    expect(scheduled).not.toBeNull();
    await scheduled!;

    const detail = withScheduler.getRunDetail(runId);
    expect(detail.run.status).toBe('waiting_for_user');
    expect(detail.run.error).toBeNull();
    expect(detail.run.remediationDecision).toMatchObject({
      kind: 'proceed_without_auto_merge',
      reason: 'Review the branch manually',
    });
    expect(detail.effectiveIntegrationPolicy).toBe('review');
    const completed = detail.events.findLast((event) => event.type === 'run.execution_completed');
    expect(completed?.payload).toMatchObject({
      integrationPolicy: 'review',
      autoMergeAllowed: false,
      reviewRequired: true,
    });
    expect(
      detail.events.filter((event) => event.type === 'run.remediation.exhausted'),
    ).toHaveLength(1);
  });

  async function createReadyForCompletionRun(): Promise<string> {
    const runId = await createPlanningRun();
    service.submitPlan(runId, plan());
    service.approvePlan(runId);
    await service.startExecution(runId);
    const tasks = store.listRunTasks(runId);
    const agents = store.listRunAgents(runId);
    const worker = tasks.find((task) => task.role === 'worker')!;
    const workerAgent = agents.find((agent) => agent.role === 'worker')!;
    const workerAttempt = store.createTaskAttempt({ taskId: worker.id, agentId: workerAgent.id });
    store.appendTaskEvidence({
      taskId: worker.id,
      taskAttemptId: workerAttempt.id,
      kind: 'summary',
      summary: 'Implemented intake',
      payload: {
        summary: 'Implemented intake',
        acceptanceCriteria: [
          { criterion: 'The project can be fetched', evidence: 'npm test passed' },
        ],
        tests: [{ command: 'npm test', exitCode: 0, summary: 'passed' }],
        unresolvedIssues: ['Clean up sample state later'],
      },
    });
    store.finishTaskAttempt(workerAttempt.id, {
      status: 'succeeded',
      usage: { ...EMPTY_TASK_USAGE, inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      resultSummary: 'Implemented intake',
      evidence: [],
      error: null,
    });
    const diffCall = store.beginToolCall({
      runId,
      agentId: workerAgent.id,
      taskId: worker.id,
      attemptId: workerAttempt.id,
      toolCallId: 'diff-call-1',
      toolName: 'git_diff',
      arguments: {},
    });
    store.finishToolCall(diffCall.id, {
      outcome: { ok: true, output: 'diff --git a/src/intake.ts b/src/intake.ts\n+export {};' },
      durationMs: 5,
    });
    store.appendUsage({
      runId,
      agentId: workerAgent.id,
      taskId: worker.id,
      model: 'fake-model',
      usage: { ...EMPTY_TASK_USAGE, inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      requestDurationMs: 42,
    });
    store.setRunAgentStatus(workerAgent.id, 'idle');
    store.setTaskStatus(worker.id, 'succeeded');

    const reviewer = tasks.find((task) => task.role === 'reviewer')!;
    const reviewerAgent = agents.find((agent) => agent.role === 'reviewer')!;
    const reviewerAttempt = store.createTaskAttempt({
      taskId: reviewer.id,
      agentId: reviewerAgent.id,
    });
    store.appendTaskEvidence({
      taskId: reviewer.id,
      taskAttemptId: reviewerAttempt.id,
      kind: 'review',
      summary: 'Review verdict: pass',
      payload: { verdict: 'pass', findings: ['Meets the requirements'], requiredChanges: [] },
    });
    store.appendTaskEvidence({
      taskId: reviewer.id,
      taskAttemptId: reviewerAttempt.id,
      kind: 'summary',
      summary: 'Review complete',
      payload: {
        summary: 'Review complete',
        acceptanceCriteria: [
          { criterion: 'The flow is verified', evidence: 'Inspected intake diff' },
        ],
        tests: [],
        unresolvedIssues: [],
        review: { verdict: 'pass', findings: ['Meets the requirements'], requiredChanges: [] },
      },
    });
    store.finishTaskAttempt(reviewerAttempt.id, {
      status: 'succeeded',
      usage: EMPTY_TASK_USAGE,
      resultSummary: 'Review complete',
      evidence: [],
      error: null,
    });
    store.setRunAgentStatus(reviewerAgent.id, 'idle');
    store.setTaskStatus(reviewer.id, 'succeeded');

    store.setRunStatus(runId, 'waiting_for_user', { fromStatus: 'executing' });
    store.appendEvent({
      runId,
      type: 'run.execution_completed',
      payload: { taskCount: tasks.length, integrationPolicy: 'auto-merge', autoMergeAllowed: true },
    });
    store.appendEvent({
      runId,
      type: 'run.integration.completed',
      payload: {
        policy: 'auto-merge',
        autoMergeAllowed: true,
        status: 'merged',
        branch: 'spec-lathe/run-integration',
        baseBranch: 'main',
        headCommit: 'b'.repeat(40),
        prNumber: 7,
        prUrl: 'https://github.com/example/spec-lathe/pull/7',
        prState: 'merged',
        mergeCommit: 'c'.repeat(40),
        error: null,
        feedback: {
          checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
          reviews: [{ author: 'reviewer', state: 'APPROVED', body: 'Looks good' }],
          comments: [{ author: 'reviewer', body: 'Nice work' }],
        },
      },
    });
    return runId;
  }

  it('builds a final report from tasks, attempts, evidence, tests, reviews, diffs, usage, and integration', async () => {
    const runId = await createReadyForCompletionRun();

    const report = service.getRunReport(runId);

    expect(report.runId).toBe(runId);
    expect(report.completion).toMatchObject({ canComplete: true, blockers: [], acceptedAt: null });
    expect(report.plan).toMatchObject({ version: 1, integrationPolicy: 'auto-merge' });
    expect(report.implementation).toMatchObject({
      totalTasks: 2,
      succeededTasks: 2,
      failedTasks: 0,
      blockedTasks: 0,
    });
    const worker = report.implementation.tasks.find((entry) => entry.task.planTaskId === 'T-1')!;
    expect(worker.attempts).toHaveLength(1);
    expect(worker.evidence.some((entry) => entry.kind === 'summary')).toBe(true);
    expect(worker.diffs).toEqual([
      expect.objectContaining({
        toolCallId: 'diff-call-1',
        diff: expect.stringContaining('diff --git a/src/intake.ts'),
      }),
    ]);
    expect(report.tests).toEqual([]);
    expect(report.reviews).toEqual([
      expect.objectContaining({
        planTaskId: 'T-2',
        verdict: 'pass',
        active: true,
        findings: ['Meets the requirements'],
      }),
    ]);
    expect(report.outstandingIssues).toEqual(['T-1: Clean up sample state later']);
    expect(report.usage).toMatchObject({
      totalTokens: 30,
      requestCount: 1,
      requestDurationMs: 42,
      models: ['fake-model'],
    });
    expect(report.integration).toMatchObject({
      status: 'merged',
      prNumber: 7,
      mergeCommit: 'c'.repeat(40),
      feedback: {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        reviews: [{ author: 'reviewer', state: 'APPROVED', body: 'Looks good' }],
        comments: [{ author: 'reviewer', body: 'Nice work' }],
      },
    });
  });

  it('completes a waiting run only through explicit user acceptance and records it once', async () => {
    const runId = await createReadyForCompletionRun();

    const first = service.completeRun(runId, 'Accepted after reviewing the report');
    expect(first.run.status).toBe('completed');
    expect(first.run.completedAt).toBeTruthy();
    expect(first.report.completion).toMatchObject({
      acceptedAt: first.run.completedAt,
      note: 'Accepted after reviewing the report',
      canComplete: false,
    });
    const completionEvents = store
      .listEvents(runId)
      .filter((event) => event.type === 'run.completed');
    expect(completionEvents).toHaveLength(1);
    expect(completionEvents[0]?.payload).toMatchObject({
      acceptedBy: 'user',
      note: 'Accepted after reviewing the report',
      completedAt: first.run.completedAt,
    });

    const second = service.completeRun(runId, 'Another note');
    expect(second.run.status).toBe('completed');
    expect(second.run.completedAt).toBe(first.run.completedAt);
    expect(store.listEvents(runId).filter((event) => event.type === 'run.completed')).toHaveLength(
      1,
    );
  });

  it('rejects completion before waiting_for_user or when the completion gate is unsatisfied', async () => {
    const approvedRunId = await createApprovedRun(service);
    expect(() => service.completeRun(approvedRunId)).toThrow(
      expect.objectContaining({ code: 'RUN_NOT_AWAITING_ACCEPTANCE' }),
    );
    service.stopRun(approvedRunId);

    const exhaustedRunId = await createExhaustedRun();
    const report = service.getRunReport(exhaustedRunId);
    expect(report.completion.canComplete).toBe(false);
    expect(report.completion.blockers).toContain('Reviewer task T-2 returned verdict fail');
    expect(() => service.completeRun(exhaustedRunId)).toThrow(
      expect.objectContaining({ code: 'RUN_NOT_READY_FOR_COMPLETION' }),
    );
    expect(store.getRun(exhaustedRunId)?.status).toBe('waiting_for_user');
  });

  it('blocks completion when PR integration is blocked', async () => {
    const runId = await createReadyForCompletionRun();
    store.appendEvent({
      runId,
      type: 'run.integration.blocked',
      payload: {
        policy: 'auto-merge',
        autoMergeAllowed: true,
        status: 'blocked',
        branch: 'spec-lathe/run-integration',
        baseBranch: 'main',
        headCommit: null,
        prNumber: null,
        prUrl: null,
        prState: null,
        mergeCommit: null,
        error: 'Branch protection rejected the merge',
        feedback: null,
      },
    });

    const report = service.getRunReport(runId);
    expect(report.completion.canComplete).toBe(false);
    expect(report.completion.blockers).toContain(
      'Integration is blocked: Branch protection rejected the merge',
    );
    expect(() => service.completeRun(runId)).toThrow(
      expect.objectContaining({ code: 'RUN_NOT_READY_FOR_COMPLETION' }),
    );
  });

  it('blocks completion while PR feedback remediation is in progress', async () => {
    const runId = await createReadyForCompletionRun();
    store.appendEvent({
      runId,
      type: 'run.integration.remediating',
      payload: {
        policy: 'auto-merge',
        autoMergeAllowed: true,
        status: 'remediating',
        branch: 'spec-lathe/run-integration',
        baseBranch: 'main',
        headCommit: 'a'.repeat(40),
        prNumber: 12,
        prUrl: 'https://github.com/example/spec-lathe/pull/12',
        prState: 'open',
        mergeCommit: null,
        error: null,
        feedback: {
          checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
          reviews: [],
          comments: [],
        },
        remediation: {
          round: 1,
          maxRounds: 4,
          taskId: 'task-remediation',
          planTaskId: 'PR-FEEDBACK-R1',
          issueCount: 1,
        },
      },
    });

    const report = service.getRunReport(runId);
    expect(report.integration).toMatchObject({
      status: 'remediating',
      remediation: { round: 1, maxRounds: 4, planTaskId: 'PR-FEEDBACK-R1' },
    });
    expect(report.completion.canComplete).toBe(false);
    expect(report.completion.blockers).toContain(
      'Integration is still remediating pull request feedback',
    );
    expect(report.outstandingIssues).toContain(
      'Integration: PR feedback remediation round 1 of 4 is in progress',
    );
    expect(() => service.completeRun(runId)).toThrow(
      expect.objectContaining({ code: 'RUN_NOT_READY_FOR_COMPLETION' }),
    );
  });

  it('blocks completion when finalization throws after successful tasks', async () => {
    const runId = await createReadyForCompletionRun();
    store.appendEvent({
      runId,
      type: 'run.integration.failed',
      payload: { error: 'Finalizer crashed before push' },
    });
    store.setRunStatus(runId, 'waiting_for_user', {
      fromStatus: 'waiting_for_user',
      error: 'Finalizer crashed before push',
    });

    const report = service.getRunReport(runId);
    expect(report.integration).toMatchObject({
      status: 'blocked',
      error: 'Finalizer crashed before push',
    });
    expect(report.completion.canComplete).toBe(false);
    expect(report.completion.blockers).toContain(
      'Integration is blocked: Finalizer crashed before push',
    );
    expect(report.outstandingIssues).toContain('Integration: Finalizer crashed before push');
    expect(service.getRunDetail(runId).integrationResult).toMatchObject({
      status: 'blocked',
      error: 'Finalizer crashed before push',
    });
    expect(() => service.completeRun(runId)).toThrow(
      expect.objectContaining({ code: 'RUN_NOT_READY_FOR_COMPLETION' }),
    );
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('returns the run to waiting_for_user if the completion audit event cannot be recorded', async () => {
    const runId = await createReadyForCompletionRun();
    db.exec(`
      CREATE TRIGGER fail_completion_event
      BEFORE INSERT ON events
      WHEN NEW.type = 'run.completed'
      BEGIN
        SELECT RAISE(ABORT, 'completion event insert failed');
      END;
    `);

    expect(() => service.completeRun(runId, 'Accept')).toThrow(/completion event insert failed/);
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.getRun(runId)?.completedAt).toBeNull();
  });

  it('versions run configuration at creation and migrates stopped template and roster edits on resume', async () => {
    const runId = await createApprovedRun(service);
    await service.startExecution(runId);
    const tasks = store.listRunTasks(runId);
    const beforeAgents = store.listRunAgents(runId);
    const planner = beforeAgents.find((agent) => agent.role === 'planner')!;
    const worker = beforeAgents.find((agent) => agent.role === 'worker')!;
    const reviewer = beforeAgents.find((agent) => agent.role === 'reviewer')!;
    const session = store.startAgentSession({ agentId: worker.id, taskId: tasks[0]?.id ?? null });
    service.stopRun(runId);

    const before = service.getRunDetail(runId);
    expect(before.configuration).toMatchObject({
      version: 1,
      canEdit: true,
      agentCounts: { worker: 1, reviewer: 1 },
      appliedAgentCounts: { worker: 1, reviewer: 1 },
    });
    expect(before.configuration.versions).toEqual([
      expect.objectContaining({ version: 1, reason: 'run_created' }),
    ]);

    const workerPath = join(agentsDir, 'worker.md');
    const originalWorkerRaw = await readFile(workerPath, 'utf8');
    try {
      const updatedTemplate = await service.updateTemplate('worker', {
        name: 'Worker',
        role: 'worker',
        description: 'Updated worker template',
        tools: ['repo_read', 'repo_write', 'shell', 'tests_run', 'git_commit', 'agent_message'],
        permissions: ['workspace.read', 'workspace.write'],
        maxTurns: 99,
        systemPrompt: 'Updated worker prompt.',
      });
      expect(updatedTemplate.hash).not.toBe(before.configuration.templateHashes.worker);

      const staged = await service.updateRunConfiguration(runId, {
        agentCounts: { worker: 2, reviewer: 2 },
      });
      expect(staged.configuration.version).toBe(1);
      expect(staged.configuration.agentCounts).toMatchObject({ worker: 2, reviewer: 2 });
      expect(staged.roster).toHaveLength(3);

      const resumed = await service.resumeRun(runId);
      expect(resumed.status).toBe('approved');
      const after = service.getRunDetail(runId);
      expect(after.configuration.version).toBe(2);
      expect(after.configuration.versions.map((version) => version.reason)).toEqual([
        'run_created',
        'resume_migration',
      ]);
      expect(after.configuration.agentCounts).toMatchObject({ worker: 2, reviewer: 2 });
      expect(after.roster).toHaveLength(5);

      const workerOne = after.roster.find(
        (agent) => agent.templateKey === 'worker' && agent.ordinal === 1,
      )!;
      const workerTwo = after.roster.find(
        (agent) => agent.templateKey === 'worker' && agent.ordinal === 2,
      )!;
      const reviewerOne = after.roster.find(
        (agent) => agent.templateKey === 'reviewer' && agent.ordinal === 1,
      )!;
      const reviewerTwo = after.roster.find(
        (agent) => agent.templateKey === 'reviewer' && agent.ordinal === 2,
      )!;
      expect(workerOne.id).toBe(worker.id);
      expect(workerTwo.id).not.toBe(worker.id);
      expect(workerTwo.status).toBe('idle');
      expect(reviewerOne.id).toBe(reviewer.id);
      expect(reviewerTwo.id).not.toBe(reviewer.id);
      expect(store.getRunAgentConfig(runId, worker.id)).toMatchObject({
        maxTurns: 99,
        systemPrompt: 'Updated worker prompt.',
        status: 'idle',
      });
      expect(store.getRunAgentConfig(runId, planner.id)?.systemPrompt).toContain(
        'You are the Planner in a test run.',
      );
      expect(after.roster.find((agent) => agent.id === planner.id)).toBeTruthy();
      expect(store.getAgentSession(session.id)?.agentId).toBe(worker.id);
      expect(
        after.events.some(
          (event) =>
            event.type === 'run.configuration.versioned' &&
            (event.payload as { version?: number }).version === 2,
        ),
      ).toBe(true);
      expect(after.events.findLast((event) => event.type === 'run.resumed')?.payload).toMatchObject(
        { configVersion: 2, configurationMigrated: true },
      );
    } finally {
      await writeFile(workerPath, originalWorkerRaw, 'utf8');
    }
  });

  it('rejects configuration edits while active and keeps active snapshots insulated from direct file edits', async () => {
    const runId = await createPlanningRun();
    const worker = service.getRunDetail(runId).roster.find((agent) => agent.role === 'worker')!;
    await expect(
      service.updateRunConfiguration(runId, { agentCounts: { worker: 2 } }),
    ).rejects.toMatchObject({ code: 'RUN_CONFIGURATION_FROZEN' });
    await expect(
      service.updateTemplate('worker', {
        name: 'Worker',
        role: 'worker',
        description: '',
        tools: [],
        permissions: [],
        maxTurns: 40,
        systemPrompt: 'Blocked edit.',
      }),
    ).rejects.toMatchObject({ code: 'ACTIVE_RUN_CONFIGURATION_FROZEN' });

    const workerPath = join(agentsDir, 'worker.md');
    const originalWorkerRaw = await readFile(workerPath, 'utf8');
    const snapshotBeforeEdit = store.getRunAgentConfig(runId, worker.id)!;
    try {
      await writeFile(
        workerPath,
        originalWorkerRaw.replace('You are the Worker in a test run.', 'Edited directly on disk.'),
        'utf8',
      );
      const detail = service.getRunDetail(runId);
      const activeWorker = detail.roster.find((agent) => agent.id === worker.id)!;
      expect(activeWorker.id).toBe(worker.id);
      const snapshotAfterEdit = store.getRunAgentConfig(runId, worker.id)!;
      expect(snapshotAfterEdit.systemPrompt).toBe(snapshotBeforeEdit.systemPrompt);
      expect(snapshotAfterEdit.maxTurns).toBe(snapshotBeforeEdit.maxTurns);
    } finally {
      await writeFile(workerPath, originalWorkerRaw, 'utf8');
    }
  });

  it('keeps the configuration version when resuming without effective changes', async () => {
    const runId = await createPlanningRun();
    service.stopRun(runId);

    const resumed = await service.resumeRun(runId);

    expect(resumed.status).toBe('planning');
    const detail = service.getRunDetail(runId);
    expect(detail.configuration.version).toBe(1);
    expect(detail.configuration.versions).toHaveLength(1);
    expect(detail.events.some((event) => event.type === 'run.configuration.versioned')).toBe(false);
  });

  it('snapshots role inference configuration and versions it when it changes on resume', async () => {
    let currentInference = {
      planner: {
        model: 'DeepSeek-V4.1-Flash-1214',
        baseUrl: 'http://127.0.0.1:8080/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
      worker: {
        model: 'Qwen4-35B-A3B',
        baseUrl: 'http://127.0.0.1:8300/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
    };
    const createRoleService = () =>
      new RunService(
        store,
        agentsDir,
        8,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => currentInference,
      );
    const roleService = createRoleService();
    const project = roleService.createProject({
      name: 'Role inference project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await roleService.createRun(project.id, { worker: 1, reviewer: 1 });
    expect(store.getRunConfig(created.run.id)?.inference).toEqual(currentInference);

    await roleService.startRun(created.run.id);
    roleService.stopRun(created.run.id);
    currentInference = {
      ...currentInference,
      worker: { ...currentInference.worker, model: 'Qwen4-35B-A3B-next', maxTokens: 8192 },
    };
    const resumed = await createRoleService().resumeRun(created.run.id);

    expect(resumed.status).toBe('planning');
    const versions = store.listRunConfigVersions(created.run.id);
    expect(versions.map((version) => version.reason)).toEqual(['run_created', 'resume_migration']);
    expect(versions[0]?.config.inference).toMatchObject({
      planner: { model: 'DeepSeek-V4.1-Flash-1214' },
      worker: { model: 'Qwen4-35B-A3B' },
    });
    expect(versions[1]?.config.inference).toEqual(currentInference);
    const detail = createRoleService().getRunDetail(created.run.id);
    expect(detail.configuration.versions[0]?.inference).toMatchObject({
      planner: { model: 'DeepSeek-V4.1-Flash-1214' },
      worker: { model: 'Qwen4-35B-A3B' },
    });
    expect(detail.configuration.versions[1]?.inference).toEqual(currentInference);
    expect(
      detail.events.findLast((event) => event.type === 'run.configuration.versioned')?.payload,
    ).toMatchObject({ version: 2, inference: currentInference });
  });

  it('versions discovered model changes and preserves resolved models during an outage on resume', async () => {
    const roleSnapshot = (plannerModel: string | null, workerModel: string | null) => ({
      planner: {
        model: plannerModel,
        modelSource: plannerModel ? ('discovered' as const) : ('unresolved' as const),
        baseUrl: 'http://127.0.0.1:8080/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
      worker: {
        model: workerModel,
        modelSource: workerModel ? ('discovered' as const) : ('unresolved' as const),
        baseUrl: 'http://127.0.0.1:8300/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
    });
    let currentInference = roleSnapshot('planner-a', 'worker-a');
    const createRoleService = () =>
      new RunService(
        store,
        agentsDir,
        8,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => currentInference,
      );
    const roleService = createRoleService();
    const project = roleService.createProject({
      name: 'Discovered inference project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await roleService.createRun(project.id, { worker: 1, reviewer: 1 });
    expect(roleService.getRunDetail(created.run.id).configuration.versions[0]?.inference).toEqual(
      currentInference,
    );

    await roleService.startRun(created.run.id);
    roleService.stopRun(created.run.id);
    currentInference = roleSnapshot('planner-a', null);
    await createRoleService().resumeRun(created.run.id);
    let versions = store.listRunConfigVersions(created.run.id);
    expect(versions.map((version) => version.reason)).toEqual(['run_created']);
    expect(
      roleService.getRunDetail(created.run.id).configuration.versions[0]?.inference?.worker,
    ).toMatchObject({ model: 'worker-a', modelSource: 'discovered' });

    roleService.stopRun(created.run.id);
    currentInference = roleSnapshot('planner-a', 'worker-b');
    await createRoleService().resumeRun(created.run.id);
    versions = store.listRunConfigVersions(created.run.id);
    expect(versions.map((version) => version.reason)).toEqual(['run_created', 'resume_migration']);
    expect(versions[1]?.config.inference).toEqual(currentInference);
  });

  it('does not preserve a discovered model when the role endpoint changes during an outage', async () => {
    const snapshot = (
      workerModel: string | null,
      workerBaseUrl: string,
      modelSource: 'discovered' | 'unresolved',
    ) => ({
      planner: {
        model: 'planner-a',
        modelSource: 'discovered' as const,
        baseUrl: 'http://127.0.0.1:8080/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
      worker: {
        model: workerModel,
        modelSource,
        baseUrl: workerBaseUrl,
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
    });
    let currentInference = snapshot('worker-a', 'http://127.0.0.1:8300/v1', 'discovered');
    const createRoleService = () =>
      new RunService(
        store,
        agentsDir,
        8,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => currentInference,
      );
    const roleService = createRoleService();
    const project = roleService.createProject({
      name: 'Endpoint change outage project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await roleService.createRun(project.id, { worker: 1, reviewer: 1 });
    await roleService.startRun(created.run.id);
    roleService.stopRun(created.run.id);

    currentInference = snapshot(null, 'http://127.0.0.1:9300/v1', 'unresolved');
    await createRoleService().resumeRun(created.run.id);

    const versions = store.listRunConfigVersions(created.run.id);
    expect(versions.map((version) => version.reason)).toEqual(['run_created', 'resume_migration']);
    expect(versions[1]?.config.inference).toEqual(currentInference);
  });

  it('does not preserve a configured model when it is removed during an outage', async () => {
    const snapshot = (workerModel: string | null, modelSource: 'configured' | 'unresolved') => ({
      planner: {
        model: 'planner-a',
        modelSource: 'discovered' as const,
        baseUrl: 'http://127.0.0.1:8080/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
      worker: {
        model: workerModel,
        modelSource,
        baseUrl: 'http://127.0.0.1:8300/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
    });
    let currentInference = snapshot('worker-configured', 'configured');
    const createRoleService = () =>
      new RunService(
        store,
        agentsDir,
        8,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => currentInference,
      );
    const roleService = createRoleService();
    const project = roleService.createProject({
      name: 'Model removal outage project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await roleService.createRun(project.id, { worker: 1, reviewer: 1 });
    await roleService.startRun(created.run.id);
    roleService.stopRun(created.run.id);

    currentInference = snapshot(null, 'unresolved');
    await createRoleService().resumeRun(created.run.id);

    const versions = store.listRunConfigVersions(created.run.id);
    expect(versions.map((version) => version.reason)).toEqual(['run_created', 'resume_migration']);
    expect(versions[1]?.config.inference).toEqual(currentInference);
  });

  it('applies draft configuration edits as a new version when the run starts', async () => {
    const project = service.createProject({
      name: 'Draft config project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });
    const beforeIds = new Map(
      store
        .listRunAgents(created.run.id)
        .map((agent) => [`${agent.templateKey}:${agent.ordinal}`, agent.id]),
    );
    await service.updateRunConfiguration(created.run.id, {
      agentCounts: { worker: 1, reviewer: 2 },
    });

    await service.startRun(created.run.id);

    const detail = service.getRunDetail(created.run.id);
    expect(detail.configuration.version).toBe(2);
    expect(detail.configuration.versions.map((version) => version.reason)).toEqual([
      'run_created',
      'start_migration',
    ]);
    expect(
      detail.roster.find((agent) => agent.templateKey === 'worker' && agent.ordinal === 1)?.id,
    ).toBe(beforeIds.get('worker:1'));
    expect(
      detail.roster.find((agent) => agent.templateKey === 'reviewer' && agent.ordinal === 1)?.id,
    ).toBe(beforeIds.get('reviewer:1'));
    expect(
      detail.roster.find((agent) => agent.templateKey === 'reviewer' && agent.ordinal === 2)?.id,
    ).not.toBe(beforeIds.get('reviewer:1'));
  });

  it('validates, stages, freezes, and versions communication topology with the roster', async () => {
    const project = service.createProject({
      name: 'Topology config project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });

    await expect(
      service.createRun(project.id, { worker: 1 }, [{ source: 'planner:1', target: 'worker:2' }]),
    ).rejects.toMatchObject({ code: 'TOPOLOGY_INVALID' });
    await expect(
      service.createRun(project.id, { worker: 1 }, [{ source: 'planner:1', target: 'planner:1' }]),
    ).rejects.toMatchObject({ code: 'TOPOLOGY_INVALID' });

    const created = await service.createRun(project.id, { worker: 2, reviewer: 1 }, [
      { source: 'worker:1', target: 'worker:2' },
      { source: 'planner:1', target: 'worker:1' },
    ]);
    const runId = created.run.id;
    const initial = service.getRunDetail(runId);
    const canonical = [
      { source: 'planner:1', target: 'worker:1' },
      { source: 'worker:1', target: 'worker:2' },
    ];
    expect(initial.communicationTopology).toEqual(canonical);
    expect(initial.configuration.communicationTopology).toEqual(canonical);
    expect(initial.configuration.appliedCommunicationTopology).toEqual(canonical);
    expect(initial.configuration.versions[0]?.communicationTopology).toEqual(canonical);
    expect(store.listRunConfigVersions(runId)[0]?.config.communicationTopology).toEqual(canonical);

    const staged = await service.updateRunConfiguration(runId, {
      communicationTopology: [{ source: 'worker:1', target: 'worker:2' }],
    });
    expect(staged.configuration.communicationTopology).toEqual([
      { source: 'worker:1', target: 'worker:2' },
    ]);
    expect(staged.configuration.appliedCommunicationTopology).toEqual(canonical);
    expect(staged.configuration.version).toBe(1);
    expect(
      staged.events.some(
        (event) =>
          event.type === 'run.configuration.staged' &&
          (event.payload as { communicationEdgeCount?: number }).communicationEdgeCount === 1,
      ),
    ).toBe(true);

    await expect(
      service.updateRunConfiguration(runId, { agentCounts: { worker: 1, reviewer: 1 } }),
    ).rejects.toMatchObject({ code: 'TOPOLOGY_INVALID' });

    await service.updateRunConfiguration(runId, {
      agentCounts: { worker: 1, reviewer: 1 },
      communicationTopology: [],
    });
    await service.startRun(runId);
    const started = service.getRunDetail(runId);
    expect(started.configuration.version).toBe(2);
    expect(started.configuration.appliedCommunicationTopology).toEqual([]);
    expect(started.configuration.versions.map((version) => version.communicationTopology)).toEqual([
      canonical,
      [],
    ]);

    await expect(
      service.updateRunConfiguration(runId, {
        communicationTopology: [{ source: 'planner:1', target: 'worker:1' }],
      }),
    ).rejects.toMatchObject({ code: 'RUN_CONFIGURATION_FROZEN' });

    service.stopRun(runId);
    const workerOne = started.roster.find(
      (agent) => agent.templateKey === 'worker' && agent.ordinal === 1,
    )!;
    await service.updateRunConfiguration(runId, {
      agentCounts: { worker: 2, reviewer: 1 },
      communicationTopology: [{ source: 'worker:1', target: 'worker:2' }],
    });
    const resumed = await service.resumeRun(runId);
    expect(resumed.status).toBe('planning');
    const after = service.getRunDetail(runId);
    expect(after.configuration.version).toBe(3);
    expect(after.configuration.appliedCommunicationTopology).toEqual([
      { source: 'worker:1', target: 'worker:2' },
    ]);
    expect(after.configuration.versions.map((version) => version.communicationTopology)).toEqual([
      canonical,
      [],
      [{ source: 'worker:1', target: 'worker:2' }],
    ]);
    expect(
      after.roster.find((agent) => agent.templateKey === 'worker' && agent.ordinal === 1)?.id,
    ).toBe(workerOne.id);
  });

  it('returns an approved run to plan review when resume migration makes the plan incompatible', async () => {
    const runId = await createApprovedRun(service);
    service.stopRun(runId);
    await service.updateRunConfiguration(runId, {
      agentCounts: { worker: 1, reviewer: 0 },
    });

    const resumed = await service.resumeRun(runId);

    expect(resumed.status).toBe('plan_review');
    const detail = service.getRunDetail(runId);
    expect(detail.configuration.version).toBe(2);
    expect(detail.roster.find((agent) => agent.role === 'reviewer')?.status).toBe('retired');
    const revalidation = detail.events.findLast(
      (event) => event.type === 'run.plan.revalidation_failed',
    );
    expect(revalidation?.payload).toMatchObject({
      planVersion: 1,
      nextStatus: 'plan_review',
    });
    expect(
      (revalidation?.payload as { issues?: { code: string }[] }).issues?.map((issue) => issue.code),
    ).toEqual(expect.arrayContaining(['NO_REVIEWER_AGENT', 'TASK_ROLE_UNAVAILABLE']));
    expect(detail.events.findLast((event) => event.type === 'run.resumed')?.payload).toMatchObject({
      status: 'plan_review',
      configVersion: 2,
    });
    expect(() => service.approvePlan(runId)).toThrow(
      expect.objectContaining({ code: 'PLAN_INVALID' }),
    );
  });

  it('revalidates the approved plan against active agents before starting execution', async () => {
    const runId = await createApprovedRun(service);
    const reviewer = store.listRunAgents(runId).find((agent) => agent.role === 'reviewer')!;
    store.setRunAgentStatus(reviewer.id, 'retired');

    await expect(service.startExecution(runId)).rejects.toMatchObject({
      code: 'PLAN_INVALID',
    });
    expect(store.getRun(runId)?.status).toBe('approved');
  });

  it('does not persist configuration migration when workspace provisioning fails', async () => {
    const provisioner = new FakeProvisioner();
    const withWorkspace = new RunService(store, agentsDir, 8, provisioner);
    const project = withWorkspace.createProject({
      name: 'Failed provisioning project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await withWorkspace.createRun(project.id, { worker: 1, reviewer: 1 });
    const runId = created.run.id;
    await withWorkspace.updateRunConfiguration(runId, {
      agentCounts: { worker: 1, reviewer: 0 },
    });
    provisioner.failure = new Error('clone failed');

    await expect(withWorkspace.startRun(runId)).rejects.toThrow('clone failed');

    expect(store.getRun(runId)?.status).toBe('draft');
    expect(store.listRunConfigVersions(runId)).toEqual([
      expect.objectContaining({ version: 1, reason: 'run_created' }),
    ]);
    expect(store.listRunAgents(runId).find((agent) => agent.role === 'reviewer')?.status).not.toBe(
      'retired',
    );
    expect(
      store.listEvents(runId).some((event) => event.type === 'run.configuration.versioned'),
    ).toBe(false);

    provisioner.failure = null;
    await withWorkspace.startRun(runId);
    expect(store.getRun(runId)?.status).toBe('planning');
    expect(store.listRunConfigVersions(runId).map((version) => version.reason)).toEqual([
      'run_created',
      'start_migration',
    ]);
    expect(store.listRunAgents(runId).find((agent) => agent.role === 'reviewer')?.status).toBe(
      'retired',
    );
    expect(
      store.listEvents(runId).some((event) => event.type === 'run.configuration.versioned'),
    ).toBe(true);
  });

  it('preserves template keys that collide with sensitive redaction names', async () => {
    const tokenPath = join(agentsDir, 'token.md');
    await writeFile(
      tokenPath,
      templateMarkdown({ key: 'token', name: 'Token Worker', role: 'worker' }),
    );
    try {
      const project = service.createProject({
        name: 'Sensitive template key project',
        prdMarkdown: '# PRD',
        repoUrl: 'https://github.com/example/spec-lathe.git',
        baseBranch: 'main',
        repoAccess: 'read',
      });
      const created = await service.createRun(project.id, { token: 1, reviewer: 1 }, [
        { source: 'token:1', target: 'reviewer:1' },
      ]);
      const runId = created.run.id;
      const templateHash = (await service.listTemplates()).find(
        (template) => template.key === 'token',
      )!.hash;

      const initial = service.getRunDetail(runId);
      expect(initial.configuration.agentCounts.token).toBe(1);
      expect(initial.configuration.templateHashes.token).toBe(templateHash);
      const initialConfig = store.getRunConfig(runId)!;
      expect((initialConfig.agentCounts as Record<string, unknown>).token).toBe(1);
      expect((initialConfig.templates as Record<string, unknown>).token).toEqual(
        expect.objectContaining({ key: 'token' }),
      );

      await service.startRun(runId);
      const started = service.getRunDetail(runId);
      expect(started.configuration.version).toBe(1);
      expect(started.configuration.versions).toHaveLength(1);
      expect(started.configuration.agentCounts.token).toBe(1);
      expect(
        started.roster.find((agent) => agent.templateKey === 'token' && agent.ordinal === 1)
          ?.status,
      ).toBe('idle');

      service.stopRun(runId);
      await service.resumeRun(runId);
      const resumed = service.getRunDetail(runId);
      expect(resumed.configuration.version).toBe(1);
      expect(resumed.configuration.versions).toHaveLength(1);

      service.stopRun(runId);
      await service.updateRunConfiguration(runId, {
        agentCounts: { token: 2, reviewer: 1 },
      });
      const staged = service
        .getRunDetail(runId)
        .events.findLast((event) => event.type === 'run.configuration.staged');
      expect(staged?.payload).toMatchObject({
        communicationTopology: [{ source: 'token:1', target: 'reviewer:1' }],
        communicationEdgeCount: 1,
      });
      expect(JSON.stringify(staged?.payload)).not.toContain('[redacted]');
      expect(service.getRunDetail(runId).configuration.agentCounts.token).toBe(2);
      await service.resumeRun(runId);
      const migrated = service.getRunDetail(runId);
      expect(migrated.configuration.version).toBe(2);
      expect(migrated.configuration.agentCounts.token).toBe(2);
      expect(migrated.configuration.templateHashes.token).toBe(templateHash);
      expect(
        migrated.roster.find((agent) => agent.templateKey === 'token' && agent.ordinal === 2),
      ).toBeTruthy();
      const latestConfig = store.getRunConfig(runId)!;
      expect((latestConfig.agentCounts as Record<string, unknown>).token).toBe(2);
      expect((latestConfig.templates as Record<string, unknown>).token).toEqual(
        expect.objectContaining({ key: 'token' }),
      );
      const versioned = migrated.events.findLast(
        (event) => event.type === 'run.configuration.versioned',
      );
      expect(
        (versioned?.payload as { agentCounts?: Record<string, number> }).agentCounts?.token,
      ).toBe(2);
    } finally {
      await rm(tokenPath, { force: true });
    }
  });

  it('versions environment configuration changes when a stopped run resumes', async () => {
    const runId = await createPlanningRun();
    const initial = service.getRunDetail(runId);
    expect(initial.configuration.versions[0]?.environment).toEqual({
      variables: [],
      secrets: [],
    });
    store.upsertEnvironmentVariable({ name: 'API_BASE_URL', value: 'https://example.test' });
    service.stopRun(runId);

    const resumed = await service.resumeRun(runId);

    expect(resumed.status).toBe('planning');
    const detail = service.getRunDetail(runId);
    expect(detail.configuration.version).toBe(2);
    expect(detail.configuration.versions.map((version) => version.reason)).toEqual([
      'run_created',
      'resume_migration',
    ]);
    expect(detail.configuration.versions[1]?.environment).toEqual({
      variables: ['API_BASE_URL'],
      secrets: [],
    });
    expect(JSON.stringify(detail.configuration.versions)).not.toContain('https://example.test');
  });

  it('serializes start-run with secret writes through the shared configuration lock', async () => {
    const lock = new ConfigurationLock();
    const withService = new RunService(
      store,
      agentsDir,
      8,
      undefined,
      undefined,
      undefined,
      undefined,
      lock,
    );
    const calls: string[] = [];
    let releaseWrite!: () => void;
    let writeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const vm: VmCommandExecutor = {
      async run(command) {
        calls.push(command);
        if (command.includes('SECRET_STORED')) {
          writeStarted();
          await gate;
          return { stdout: 'SECRET_STORED\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    };
    const environment = new EnvironmentConfigService({
      store,
      vm,
      workspaceRoot: '/Users/admin/spec-lathe',
      configurationLock: lock,
    });
    const project = withService.createProject({
      name: 'Concurrent start project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await withService.createRun(project.id, { worker: 1, reviewer: 1 });
    const secretValue = 'secret-value-123';

    const secretPromise = environment.setSecret('DEPLOY_TOKEN', secretValue);
    await started;
    let startFinished = false;
    const startPromise = withService.startRun(created.run.id).then((run) => {
      startFinished = true;
      return run;
    });
    await Promise.resolve();
    expect(startFinished).toBe(false);
    expect(store.getRun(created.run.id)?.status).toBe('draft');

    releaseWrite();
    await secretPromise;
    const startedRun = await startPromise;
    expect(startedRun.status).toBe('planning');
    expect(calls.length).toBeGreaterThan(0);
    const detail = withService.getRunDetail(created.run.id);
    expect(detail.configuration.version).toBe(2);
    expect(detail.configuration.versions.at(-1)).toMatchObject({
      reason: 'start_migration',
      environment: { secrets: ['DEPLOY_TOKEN'] },
    });
    expect(JSON.stringify(store.getRunConfig(created.run.id))).not.toContain(secretValue);
  });

  it('rolls back a secret write if a run becomes active before commit', async () => {
    const calls: string[] = [];
    const project = service.createProject({
      name: 'Secret rollback project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });
    const vm: VmCommandExecutor = {
      async run(command) {
        calls.push(command);
        if (command.includes('SECRET_STORED')) {
          store.startRun(created.run.id);
        }
        return {
          stdout: command.includes('SECRET_STORED') ? 'SECRET_STORED\n' : '',
          stderr: '',
          exitCode: 0,
        };
      },
    };
    const environment = new EnvironmentConfigService({
      store,
      vm,
      workspaceRoot: '/Users/admin/spec-lathe',
    });

    await expect(environment.setSecret('DEPLOY_TOKEN', 'secret-value-123')).rejects.toMatchObject({
      code: 'ACTIVE_RUN_CONFIGURATION_FROZEN',
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('rm -f --');
    expect(store.listEnvironmentSecrets()).toEqual([]);
  });

  it('serializes concurrent secret writes with unique temp files', async () => {
    const lock = new ConfigurationLock();
    const calls: { command: string; input?: string }[] = [];
    const vm: VmCommandExecutor = {
      async run(command, options) {
        calls.push({ command, input: options?.input });
        return {
          stdout: command.includes('SECRET_STORED') ? 'SECRET_STORED\n' : '',
          stderr: '',
          exitCode: 0,
        };
      },
    };
    const environment = new EnvironmentConfigService({
      store,
      vm,
      workspaceRoot: '/Users/admin/spec-lathe',
      configurationLock: lock,
    });

    await Promise.all([
      environment.setSecret('CONCURRENT_TOKEN', 'value-one-123'),
      environment.setSecret('CONCURRENT_TOKEN', 'value-two-456'),
    ]);

    expect(calls).toHaveLength(2);
    expect(
      calls.every(
        (call) =>
          call.command.includes('mktemp') &&
          !call.command.includes('/.spec-lathe/secrets/CONCURRENT_TOKEN.tmp'),
      ),
    ).toBe(true);
    expect(calls.map((call) => call.input)).toEqual(['value-one-123', 'value-two-456']);
    expect(store.listEnvironmentSecrets()).toHaveLength(1);
  });

  it('keeps configuration versions stable when template text contains redactable assignments', async () => {
    const workerPath = join(agentsDir, 'worker.md');
    const originalWorkerRaw = await readFile(workerPath, 'utf8');
    try {
      await service.updateTemplate('worker', {
        name: 'Worker',
        role: 'worker',
        description: 'Worker with api_key = example-test-value',
        tools: ['shell'],
        permissions: ['workspace.read'],
        maxTurns: 30,
        systemPrompt: 'Follow instructions.\napi_key = example-test-value',
      });
      const project = service.createProject({
        name: 'Redacted template snapshot project',
        prdMarkdown: '# PRD',
        repoUrl: 'https://github.com/example/spec-lathe.git',
        baseBranch: 'main',
        repoAccess: 'read',
      });
      const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });
      const runId = created.run.id;
      const stored = store.getRunConfig(runId)!;
      expect(JSON.stringify(stored)).not.toContain('example-test-value');
      expect(
        (stored.templates as Record<string, { systemPrompt: string }>).worker?.systemPrompt,
      ).toContain('[redacted]');

      await service.startRun(runId);
      expect(service.getRunDetail(runId).configuration.version).toBe(1);
      service.stopRun(runId);
      await service.resumeRun(runId);

      const detail = service.getRunDetail(runId);
      expect(detail.configuration.version).toBe(1);
      expect(detail.configuration.versions).toHaveLength(1);
      expect(
        detail.events.filter((event) => event.type === 'run.configuration.versioned'),
      ).toHaveLength(0);
    } finally {
      await writeFile(workerPath, originalWorkerRaw, 'utf8');
    }
  });

  it('serializes template updates with start-run through the shared configuration lock', async () => {
    const workerPath = join(agentsDir, 'worker.md');
    const originalWorkerRaw = await readFile(workerPath, 'utf8');
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let reachedResolve!: () => void;
    const reached = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseWrite();
    };
    templateWriteHooks.gate = gate;
    templateWriteHooks.reached = reachedResolve;
    let updatePromise: Promise<unknown> | null = null;
    try {
      const project = service.createProject({
        name: 'Concurrent template project',
        prdMarkdown: '# PRD',
        repoUrl: 'https://github.com/example/spec-lathe.git',
        baseBranch: 'main',
        repoAccess: 'read',
      });
      const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });

      updatePromise = service.updateTemplate('worker', {
        name: 'Worker',
        role: 'worker',
        description: 'Updated while draft.',
        tools: ['shell'],
        permissions: ['workspace.read'],
        maxTurns: 30,
        systemPrompt: 'Updated while draft.',
      });
      await reached;

      let startFinished = false;
      const startPromise = service.startRun(created.run.id).then((run) => {
        startFinished = true;
        return run;
      });
      await Promise.resolve();
      expect(startFinished).toBe(false);
      expect(store.getRun(created.run.id)?.status).toBe('draft');

      release();
      await updatePromise;
      const startedRun = await startPromise;
      expect(startedRun.status).toBe('planning');
      const detail = service.getRunDetail(created.run.id);
      expect(detail.configuration.version).toBe(2);
      const worker = detail.roster.find((agent) => agent.templateKey === 'worker')!;
      expect(store.getRunAgentConfig(created.run.id, worker.id)?.systemPrompt).toContain(
        'Updated while draft.',
      );
    } finally {
      release();
      await updatePromise?.catch(() => undefined);
      templateWriteHooks.gate = null;
      templateWriteHooks.reached = null;
      await writeFile(workerPath, originalWorkerRaw, 'utf8');
    }
  });
});

describe('RunService context tool schema validation', () => {
  let agentsDir: string;
  let db: DatabaseConnection;
  let store: Store;

  beforeAll(async () => {
    agentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-run-context-budget-'));
    await Promise.all([
      writeFile(
        join(agentsDir, 'planner.md'),
        templateMarkdown({ key: 'planner', name: 'Planner', role: 'planner', locked: true }),
      ),
      writeFile(
        join(agentsDir, 'worker.md'),
        templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
      ),
      writeFile(
        join(agentsDir, 'reviewer.md'),
        templateMarkdown({ key: 'reviewer', name: 'Reviewer', role: 'reviewer' }),
      ),
    ]);
  });

  afterAll(async () => {
    await rm(agentsDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
  });

  afterEach(() => {
    db.close();
  });

  function createProject(service: RunService) {
    return service.createProject({
      name: 'Context budget project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
  }

  it('rejects run creation when active tool schemas exceed the context maxTokens budget', async () => {
    const limited = new RunService(
      store,
      agentsDir,
      8,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      128,
    );
    const project = createProject(limited);
    await expect(limited.createRun(project.id, { worker: 1, reviewer: 1 })).rejects.toMatchObject({
      statusCode: 422,
      code: 'CONTEXT_TOOL_SCHEMA_TOO_LARGE',
      details: expect.objectContaining({
        toolsTokens: expect.any(Number),
        maxTokens: 128,
      }),
    });
    expect(store.listRunsForProject(project.id)).toEqual([]);
  });

  it('rejects starting execution as a configuration error without creating worktrees or task attempts', async () => {
    const generous = new RunService(store, agentsDir);
    const project = createProject(generous);
    const created = await generous.createRun(project.id, { worker: 1, reviewer: 1 });

    const provisioner = new FakeProvisioner();
    const limited = new RunService(
      store,
      agentsDir,
      8,
      provisioner,
      undefined,
      undefined,
      undefined,
      undefined,
      128,
    );
    await expect(limited.startRun(created.run.id)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CONTEXT_TOOL_SCHEMA_TOO_LARGE',
    });
    expect(store.getRun(created.run.id)?.status).toBe('draft');
    expect(provisioner.provisioned).toEqual([]);

    await generous.startRun(created.run.id);
    generous.submitPlan(created.run.id, plan());
    generous.approvePlan(created.run.id);
    const worktrees = new FakeWorktrees();
    const scheduler = new FakeScheduler();
    const limitedExecution = new RunService(
      store,
      agentsDir,
      8,
      undefined,
      worktrees,
      scheduler,
      undefined,
      undefined,
      128,
    );
    await expect(limitedExecution.startExecution(created.run.id)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CONTEXT_TOOL_SCHEMA_TOO_LARGE',
    });
    expect(store.getRun(created.run.id)?.status).toBe('approved');
    expect(worktrees.provisioned).toEqual([]);
    expect(scheduler.started).toEqual([]);
    expect(store.listRunTasks(created.run.id)).toEqual([]);
    expect(
      store
        .listEvents(created.run.id)
        .some((event) => event.type === 'run.context_tool_budget_invalid'),
    ).toBe(true);
  });
});
