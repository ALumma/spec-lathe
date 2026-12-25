import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { materializePlan, type PlanContent } from '../../shared/plan';
import type { RunIntegrationResult, RunWorktree } from '../../shared/types';
import type { RunAgentSnapshot } from '../domain/templates';
import { AppError } from '../errors';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { RunFinalizer } from './run-finalization-service';
import { RunService, type ExecutionStarter, type RunWorktreeProvisioner } from './run-service';
import { taskBranchName, taskWorktreePath } from './worktree-service';

const WORKSPACE_ROOT = '/vm/spec-lathe';
const BLOCKED_RESULT: RunIntegrationResult = {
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
};

const MERGED_RESULT: RunIntegrationResult = {
  ...BLOCKED_RESULT,
  status: 'merged',
  headCommit: 'b'.repeat(40),
  prNumber: 12,
  prUrl: 'https://github.com/example/spec-lathe/pull/12',
  prState: 'merged',
  mergeCommit: 'c'.repeat(40),
  error: null,
};

function agent(role: string): RunAgentSnapshot {
  return {
    id: randomUUID(),
    templateKey: role,
    templateName: role,
    displayName: role,
    role,
    ordinal: 1,
    systemPrompt: `You are a ${role}.`,
    tools: [],
    permissions: [],
    maxTurns: 10,
    configHash: 'hash',
    sourcePath: `agents/${role}.md`,
    status: 'idle',
  };
}

function singleTaskPlan(): PlanContent {
  return {
    summary: 'Ship the recovery controls.',
    designMarkdown: '# Design',
    integrationPolicy: 'auto-merge',
    assumptions: [],
    blockingQuestions: [],
    requirements: [
      { id: 'R-1', title: 'Recovery controls', source: 'PRD §1', disposition: 'planned' },
    ],
    tasks: [
      {
        id: 'T-1',
        title: 'Implement recovery controls',
        description: 'Do the work.',
        role: 'worker',
        requirementIds: ['R-1'],
        dependsOn: [],
        acceptanceCriteria: ['Recovery controls work'],
        fileScopes: ['src'],
      },
    ],
  };
}

class FakeWorktrees implements RunWorktreeProvisioner {
  readonly cleanupCalls: { runId: string; taskId: string; confirmationId: string }[] = [];
  failNext: Error | null = null;
  cleanupGate: Promise<void> | null = null;
  onCleanup: ((runId: string, taskId: string) => void) | null = null;

  async ensureIntegrationWorktree(runId: string): Promise<RunWorktree> {
    throw new Error(`Unexpected integration worktree creation for ${runId}`);
  }

  async cleanupPreservedTaskWorktree(
    runId: string,
    taskId: string,
    confirmationId: string,
  ): Promise<{ branch: string; path: string; removed: boolean; alreadyRemoved: boolean }> {
    this.cleanupCalls.push({ runId, taskId, confirmationId });
    this.onCleanup?.(runId, taskId);
    if (this.cleanupGate) await this.cleanupGate;
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    const task = this.store.getTask(taskId)!;
    const branch = taskBranchName(runId, task);
    const existing = this.store.getRunWorktree(runId, branch)!;
    this.store.markRunWorktreeRemoved(runId, branch);
    return { branch, path: existing.path, removed: true, alreadyRemoved: false };
  }

  constructor(private readonly store: Store) {}
}

class FakeFinalizer implements RunFinalizer {
  readonly calls: string[] = [];
  result: RunIntegrationResult = MERGED_RESULT;
  error: Error | null = null;
  gate: Promise<void> | null = null;
  onFinalize: ((runId: string) => void) | null = null;

  constructor(private readonly store: Store) {}

  async finalizeRun(runId: string): Promise<RunIntegrationResult> {
    this.calls.push(runId);
    this.onFinalize?.(runId);
    if (this.gate) await this.gate;
    if (this.error) throw this.error;
    this.store.appendEvent({
      runId,
      type:
        this.result.status === 'blocked'
          ? 'run.integration.blocked'
          : this.result.status === 'remediating'
            ? 'run.integration.remediating'
            : 'run.integration.completed',
      payload: this.result,
    });
    return this.result;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

describe('recovery controls', () => {
  let db: DatabaseConnection;
  let store: Store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
  });

  afterEach(() => {
    db.close();
  });

  function createFixture(options: { taskStatus?: 'queued' | 'failed' | 'succeeded' } = {}) {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Recovery project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: null,
        },
      },
      roster: [agent('worker')],
    });
    const plan = materializePlan(singleTaskPlan(), 1);
    store.savePlan(run.id, plan);
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, plan);
    const task = store.listRunTasks(run.id)[0]!;
    const workspace = store.upsertRunWorkspace({
      runId: run.id,
      vmInstanceId: null,
      repoUrl: project.repoUrl!,
      baseBranch: project.baseBranch,
      baseCommit: 'a'.repeat(40),
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${run.id}/repo`,
      cloneStatus: 'ready',
    });
    const worktree = store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch: taskBranchName(run.id, task),
      path: taskWorktreePath(WORKSPACE_ROOT, run.id, task),
      baseCommit: 'a'.repeat(40),
      status: 'ready',
    });
    const taskStatus = options.taskStatus ?? 'failed';
    if (taskStatus === 'failed') {
      store.setTaskStatus(task.id, 'failed', 'Agent failed before integration');
    } else if (taskStatus === 'succeeded') {
      store.setTaskStatus(task.id, 'succeeded');
    }
    store.setRunStatus(run.id, 'waiting_for_user', {
      fromStatus: 'executing',
      error: taskStatus === 'failed' ? 'Execution paused with a failed task' : null,
    });
    return { project, run, task, workspace, worktree };
  }

  function createService(
    options: {
      worktrees?: FakeWorktrees;
      finalizer?: FakeFinalizer;
      execution?: ExecutionStarter;
    } = {},
  ) {
    return new RunService(
      store,
      '/unused-agents-dir',
      8,
      undefined,
      options.worktrees,
      options.execution,
      options.finalizer,
    );
  }

  function markIntegrationBlocked(runId: string, result: RunIntegrationResult = BLOCKED_RESULT) {
    store.setRunStatus(runId, 'waiting_for_user', {
      fromStatus: 'waiting_for_user',
      error: result.error ?? 'Integration is blocked',
    });
    return store.appendEvent({ runId, type: 'run.integration.blocked', payload: result });
  }

  it('creates an idempotent pending confirmation before cleanup and rejects active worktrees', () => {
    const { run, task, worktree } = createFixture();
    const service = createService();

    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);
    expect(confirmation).toMatchObject({
      runId: run.id,
      kind: 'worktree_cleanup',
      status: 'pending',
      resolvedAt: null,
      payload: {
        worktreeId: worktree.id,
        taskId: task.id,
        planTaskId: 'T-1',
        branch: worktree.branch,
        path: worktree.path,
      },
    });
    expect(service.requestWorktreeCleanup(run.id, worktree.id).id).toBe(confirmation.id);
    expect(
      store.listEvents(run.id).filter((event) => event.type === 'run.worktree.cleanup_requested'),
    ).toHaveLength(1);

    store.stopRun(run.id);
    const active = createFixture({ taskStatus: 'queued' });
    expect(() => service.requestWorktreeCleanup(active.run.id, active.worktree.id)).toThrow(
      expect.objectContaining({ code: 'TASK_WORKTREE_ACTIVE' }),
    );
  });

  it('confirms cleanup once and records the resolved confirmation', async () => {
    const { run, task, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);

    const result = await service.confirmRunConfirmation(run.id, confirmation.id);

    expect(worktrees.cleanupCalls).toEqual([
      { runId: run.id, taskId: task.id, confirmationId: confirmation.id },
    ]);
    expect(result.confirmation).toMatchObject({
      id: confirmation.id,
      status: 'confirmed',
      payload: {
        result: { branch: worktree.branch, path: worktree.path, removed: true },
      },
    });
    expect(result.confirmation.resolvedAt).toBeTruthy();
    expect(result.worktree?.status).toBe('removed');
    await expect(service.confirmRunConfirmation(run.id, confirmation.id)).rejects.toMatchObject({
      code: 'CONFIRMATION_NOT_PENDING',
    });
  });

  it('cancels a pending confirmation without calling the cleaner', async () => {
    const { run, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);

    const cancelled = service.cancelRunConfirmation(run.id, confirmation.id);

    expect(cancelled).toMatchObject({ id: confirmation.id, status: 'cancelled' });
    expect(cancelled.resolvedAt).toBeTruthy();
    expect(worktrees.cleanupCalls).toEqual([]);
    expect(
      store.listEvents(run.id).some((event) => event.type === 'run.worktree.cleanup_cancelled'),
    ).toBe(true);
    await expect(service.confirmRunConfirmation(run.id, confirmation.id)).rejects.toMatchObject({
      code: 'CONFIRMATION_NOT_PENDING',
    });
  });

  it('marks a failed cleanup confirmation and records the error while preserving the worktree', async () => {
    const { run, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    worktrees.failNext = new AppError(502, 'PRESERVED_WORKTREE_CLEANUP_FAILED', 'VM failure');
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);

    await expect(service.confirmRunConfirmation(run.id, confirmation.id)).rejects.toMatchObject({
      code: 'PRESERVED_WORKTREE_CLEANUP_FAILED',
    });

    const failed = store.getRunConfirmation(confirmation.id);
    expect(failed).toMatchObject({
      status: 'failed',
      payload: { error: 'VM failure' },
    });
    expect(failed?.resolvedAt).toBeTruthy();
    expect(store.getRunWorktree(run.id, worktree.branch)?.status).toBe('ready');
    expect(
      store.listEvents(run.id).some((event) => event.type === 'run.worktree.cleanup_failed'),
    ).toBe(true);

    const retried = service.requestWorktreeCleanup(run.id, worktree.id);
    expect(retried.id).not.toBe(confirmation.id);
  });

  it('reports cleanup unavailability without resolving the pending confirmation', async () => {
    const { run, worktree } = createFixture();
    const service = createService();
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);

    await expect(service.confirmRunConfirmation(run.id, confirmation.id)).rejects.toMatchObject({
      code: 'WORKTREE_CLEANUP_UNAVAILABLE',
    });
    expect(store.getRunConfirmation(confirmation.id)?.status).toBe('pending');
  });

  it('retries finalization for a blocked integration and clears the run error', async () => {
    const { run } = createFixture({ taskStatus: 'succeeded' });
    markIntegrationBlocked(run.id);
    const finalizer = new FakeFinalizer(store);
    const service = createService({ finalizer });

    const retried = await service.retryFinalization(run.id);

    expect(finalizer.calls).toEqual([run.id]);
    expect(retried.run.status).toBe('waiting_for_user');
    expect(retried.run.error).toBeNull();
    expect(retried.integrationResult).toMatchObject({
      status: 'merged',
      prNumber: 12,
      mergeCommit: 'c'.repeat(40),
    });
    const event = store
      .listEvents(run.id)
      .findLast((entry) => entry.type === 'run.integration.retried');
    expect(event?.payload).toMatchObject({ status: 'merged', error: null });
    expect(service.getRunDetail(run.id).integrationResult).toMatchObject({ status: 'merged' });
  });

  it('restarts execution when integration retry queues PR-feedback remediation tasks', async () => {
    const { run } = createFixture({ taskStatus: 'succeeded' });
    markIntegrationBlocked(run.id);
    const finalizer = new FakeFinalizer(store);
    finalizer.onFinalize = (runId) => {
      const task = store.createSyntheticTasks([
        {
          runId,
          planVersion: 1,
          planTaskId: 'PR-FEEDBACK-R1',
          taskKind: 'pr_remediation',
          remediationRound: 1,
          supersedesTaskId: null,
          title: 'Address PR feedback round 1',
          description: 'Fix the failing check.',
          role: 'worker',
          dependsOn: [],
          requirementIds: [],
          acceptanceCriteria: ['Resolve failing PR check ci'],
          fileScopes: [],
        },
      ])[0]!;
      finalizer.result = {
        ...BLOCKED_RESULT,
        status: 'remediating',
        error: null,
        remediation: {
          round: 1,
          maxRounds: 4,
          taskId: task.id,
          planTaskId: task.planTaskId,
          issueCount: 1,
        },
      };
    };
    const started: string[] = [];
    const execution: ExecutionStarter = {
      start(runId: string) {
        started.push(runId);
      },
    };
    const service = createService({ finalizer, execution });

    const retried = await service.retryFinalization(run.id);

    expect(retried.run).toMatchObject({ status: 'executing', error: null });
    expect(retried.integrationResult).toMatchObject({
      status: 'remediating',
      remediation: { round: 1, maxRounds: 4, planTaskId: 'PR-FEEDBACK-R1' },
    });
    expect(store.getRun(run.id)?.status).toBe('executing');
    expect(store.getRunExecutionGeneration(run.id)).toBe(2);
    expect(started).toEqual([run.id]);
    const retriedEvent = store
      .listEvents(run.id)
      .findLast((event) => event.type === 'run.integration.retried');
    expect(retriedEvent?.payload).toMatchObject({
      status: 'remediating',
      runStatus: 'executing',
      error: null,
    });
    expect(service.getRunDetail(run.id).integrationResult).toMatchObject({
      status: 'remediating',
    });
  });

  it('keeps the run blocked when finalization still fails and allows another explicit retry', async () => {
    const { run } = createFixture({ taskStatus: 'succeeded' });
    markIntegrationBlocked(run.id);
    const finalizer = new FakeFinalizer(store);
    finalizer.result = {
      ...BLOCKED_RESULT,
      error: 'Pull request #12 could not be merged: branch protection still enabled',
    };
    const service = createService({ finalizer });

    const blocked = await service.retryFinalization(run.id);

    expect(blocked.run.status).toBe('waiting_for_user');
    expect(blocked.run.error).toBe(
      'Pull request #12 could not be merged: branch protection still enabled',
    );
    expect(blocked.integrationResult.status).toBe('blocked');

    finalizer.result = MERGED_RESULT;
    const merged = await service.retryFinalization(run.id);
    expect(merged.run.error).toBeNull();
    expect(merged.integrationResult.status).toBe('merged');
    expect(finalizer.calls).toHaveLength(2);
  });

  it('records a thrown finalizer failure as blocked and requires another retry', async () => {
    const { run } = createFixture({ taskStatus: 'succeeded' });
    markIntegrationBlocked(run.id);
    const finalizer = new FakeFinalizer(store);
    finalizer.error = new Error('VM command crashed');
    const service = createService({ finalizer });

    const result = await service.retryFinalization(run.id);

    expect(result.run.error).toBe('VM command crashed');
    expect(result.integrationResult).toMatchObject({
      status: 'blocked',
      error: 'VM command crashed',
    });
    const failed = store
      .listEvents(run.id)
      .findLast((entry) => entry.type === 'run.integration.failed');
    expect(failed?.payload).toMatchObject({ error: 'VM command crashed', retry: true });
  });

  it('rejects finalization retries that are not ready or not blocked', async () => {
    const notBlocked = createFixture({ taskStatus: 'succeeded' });
    const waitingService = createService({ finalizer: new FakeFinalizer(store) });
    await expect(waitingService.retryFinalization(notBlocked.run.id)).rejects.toMatchObject({
      code: 'INTEGRATION_NOT_BLOCKED',
    });
    store.stopRun(notBlocked.run.id);

    const failedTaskFixture = createFixture({ taskStatus: 'failed' });
    markIntegrationBlocked(failedTaskFixture.run.id);
    await expect(waitingService.retryFinalization(failedTaskFixture.run.id)).rejects.toMatchObject({
      code: 'INTEGRATION_RETRY_NOT_READY',
    });
    store.stopRun(failedTaskFixture.run.id);

    const blocked = createFixture({ taskStatus: 'succeeded' });
    markIntegrationBlocked(blocked.run.id);
    const serviceWithoutFinalizer = createService();
    await expect(serviceWithoutFinalizer.retryFinalization(blocked.run.id)).rejects.toMatchObject({
      code: 'FINALIZATION_UNAVAILABLE',
    });

    store.stopRun(blocked.run.id);
    await expect(
      createService({ finalizer: new FakeFinalizer(store) }).retryFinalization(blocked.run.id),
    ).rejects.toMatchObject({ code: 'RUN_NOT_WAITING_FOR_INTEGRATION_RETRY' });
  });

  it('rejects forced cleanup of a succeeded task worktree that may still be recoverable', () => {
    const { run, worktree } = createFixture({ taskStatus: 'succeeded' });
    const service = createService({ worktrees: new FakeWorktrees(store) });

    expect(() => service.requestWorktreeCleanup(run.id, worktree.id)).toThrow(
      expect.objectContaining({ code: 'TASK_WORKTREE_NOT_ELIGIBLE' }),
    );
    expect(service.getRunDetail(run.id).confirmations).toEqual([]);
    expect(store.getRunWorktree(run.id, worktree.branch)?.status).toBe('ready');
  });

  it('invalidates a pending cleanup confirmation when the task is retried', async () => {
    const { run, task, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);
    expect(confirmation.payload).toMatchObject({
      taskAttemptCount: 0,
      taskStatus: 'failed',
      worktreeUpdatedAt: worktree.updatedAt,
    });
    const agent = store.listRunAgents(run.id)[0]!;

    store.createTaskAttempt({ taskId: task.id, agentId: agent.id });

    expect(store.getRunConfirmation(confirmation.id)).toMatchObject({
      status: 'cancelled',
      payload: {
        invalidatedReason: 'Task was retried after the cleanup confirmation was requested',
      },
    });
    await expect(service.confirmRunConfirmation(run.id, confirmation.id)).rejects.toMatchObject({
      code: 'CONFIRMATION_NOT_PENDING',
    });
    expect(worktrees.cleanupCalls).toEqual([]);
    expect(store.getRunWorktree(run.id, worktree.branch)?.status).toBe('ready');
  });

  it('rejects a stale confirmation when task or worktree state changes after request', async () => {
    const { run, task, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);
    store.setTaskStatus(task.id, 'blocked', 'Blocked by dependency');

    await expect(service.confirmRunConfirmation(run.id, confirmation.id)).rejects.toMatchObject({
      code: 'CONFIRMATION_STALE',
    });
    expect(worktrees.cleanupCalls).toEqual([]);
    expect(store.getRunWorktree(run.id, worktree.branch)?.status).toBe('ready');
    expect(store.getRunConfirmation(confirmation.id)).toMatchObject({
      status: 'failed',
      payload: { error: expect.stringContaining('status changed') },
    });
  });

  it('reconciles a pending confirmation when cleanup finished before confirmation resolution', async () => {
    const { run, task, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);
    store.markRunWorktreeRemoved(run.id, worktree.branch);
    store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: null,
      kind: 'worktree_cleanup',
      summary: 'Removed before crash',
      payload: { confirmationId: confirmation.id },
    });

    const result = await service.confirmRunConfirmation(run.id, confirmation.id);

    expect(result.confirmation).toMatchObject({
      status: 'confirmed',
      payload: {
        result: { branch: worktree.branch, path: worktree.path, removed: true },
      },
    });
    expect(result.confirmation.resolvedAt).toBeTruthy();
    expect(worktrees.cleanupCalls).toEqual([]);
  });

  it('reconciles a crash-window confirmation on run detail read and startup', () => {
    const { run, task, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);
    store.markRunWorktreeRemoved(run.id, worktree.branch);
    store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: null,
      kind: 'worktree_cleanup',
      summary: 'Removed before crash',
      payload: { confirmationId: confirmation.id },
    });

    const detail = service.getRunDetail(run.id);

    expect(detail.confirmations).toEqual([
      expect.objectContaining({
        id: confirmation.id,
        status: 'confirmed',
        payload: expect.objectContaining({
          result: expect.objectContaining({ branch: worktree.branch, path: worktree.path }),
        }),
      }),
    ]);
    expect(store.reconcilePendingWorktreeCleanupConfirmations()).toBe(0);
  });

  it('rejects lifecycle transitions while cleanup confirmation is in flight', async () => {
    const { run, worktree } = createFixture();
    store.stopRun(run.id);
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);
    const gate = deferred();
    worktrees.cleanupGate = gate.promise;

    const pending = service.confirmRunConfirmation(run.id, confirmation.id);
    expect(worktrees.cleanupCalls).toHaveLength(1);
    await expect(service.resumeRun(run.id)).rejects.toMatchObject({
      code: 'RUN_ACTION_IN_PROGRESS',
    });
    expect(() => service.stopRun(run.id)).toThrow(
      expect.objectContaining({ code: 'RUN_ACTION_IN_PROGRESS' }),
    );
    await expect(service.startExecution(run.id)).rejects.toMatchObject({
      code: 'RUN_ACTION_IN_PROGRESS',
    });

    gate.resolve();
    const result = await pending;
    expect(result.confirmation.status).toBe('confirmed');
    expect(store.getRun(run.id)?.status).toBe('stopped');
  });

  it('records successful cleanup as confirmed with stale metadata if run state changes during cleanup', async () => {
    const { run, worktree } = createFixture();
    store.stopRun(run.id);
    const worktrees = new FakeWorktrees(store);
    worktrees.onCleanup = () => {
      store.setRunStatus(run.id, 'executing', { fromStatus: 'stopped' });
    };
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);

    const result = await service.confirmRunConfirmation(run.id, confirmation.id);

    expect(result.confirmation).toMatchObject({
      status: 'confirmed',
      payload: {
        stale: true,
        staleReason: 'Run or task state changed while worktree cleanup was running',
        runStatus: 'executing',
        result: { branch: worktree.branch, path: worktree.path, removed: true },
      },
    });
    expect(result.confirmation.resolvedAt).toBeTruthy();
    expect(result.worktree?.status).toBe('removed');
    expect(store.getRunWorktree(run.id, worktree.branch)?.status).toBe('removed');
    const events = store.listEvents(run.id);
    expect(events.some((event) => event.type === 'run.worktree.cleanup_completed_stale')).toBe(
      true,
    );
    expect(events.some((event) => event.type === 'run.worktree.cleanup_failed')).toBe(false);
  });

  it('synthesizes missing cleanup evidence and removal event when reconciling a removed worktree', async () => {
    const { run, task, worktree } = createFixture();
    const worktrees = new FakeWorktrees(store);
    const service = createService({ worktrees });
    const confirmation = service.requestWorktreeCleanup(run.id, worktree.id);
    // Simulate a crash immediately after the worktree status transition but
    // before evidence/event bookkeeping existed.
    store.markRunWorktreeRemoved(run.id, worktree.branch);

    const detail = service.getRunDetail(run.id);

    expect(detail.confirmations).toEqual([
      expect.objectContaining({
        id: confirmation.id,
        status: 'confirmed',
        payload: expect.objectContaining({
          result: {
            branch: worktree.branch,
            path: worktree.path,
            removed: true,
            alreadyRemoved: false,
          },
        }),
      }),
    ]);
    const evidence = store
      .listTaskEvidence(task.id)
      .filter(
        (entry) =>
          entry.kind === 'worktree_cleanup' &&
          (entry.payload as { confirmationId?: unknown }).confirmationId === confirmation.id,
      );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.payload).toMatchObject({
      branch: worktree.branch,
      path: worktree.path,
      manual: true,
      confirmationId: confirmation.id,
      reconciled: true,
    });
    const removalEvents = store
      .listEvents(run.id)
      .filter(
        (event) =>
          event.type === 'run.task.worktree_removed' &&
          (event.payload as { confirmationId?: unknown }).confirmationId === confirmation.id,
      );
    expect(removalEvents).toHaveLength(1);
    expect(removalEvents[0]?.payload).toMatchObject({
      branch: worktree.branch,
      path: worktree.path,
      manual: true,
      confirmationId: confirmation.id,
      reconciled: true,
    });
    expect(store.reconcilePendingWorktreeCleanupConfirmations()).toBe(0);
    expect(
      store.listTaskEvidence(task.id).filter((entry) => entry.kind === 'worktree_cleanup'),
    ).toHaveLength(1);
  });

  it('rejects stopping or completing while integration retry is in flight', async () => {
    const { run } = createFixture({ taskStatus: 'succeeded' });
    markIntegrationBlocked(run.id);
    const finalizer = new FakeFinalizer(store);
    const gate = deferred();
    finalizer.gate = gate.promise;
    const service = createService({ finalizer });

    const pending = service.retryFinalization(run.id);
    expect(finalizer.calls).toHaveLength(1);
    expect(() => service.stopRun(run.id)).toThrow(
      expect.objectContaining({ code: 'RUN_ACTION_IN_PROGRESS' }),
    );
    expect(() => service.completeRun(run.id)).toThrow(
      expect.objectContaining({ code: 'RUN_ACTION_IN_PROGRESS' }),
    );

    gate.resolve();
    const result = await pending;
    expect(result.run.status).toBe('waiting_for_user');
    expect(result.run.error).toBeNull();
    expect(result.integrationResult.status).toBe('merged');
  });

  it('does not overwrite a concurrent external stop after finalization awaits', async () => {
    const { run } = createFixture({ taskStatus: 'succeeded' });
    markIntegrationBlocked(run.id);
    const finalizer = new FakeFinalizer(store);
    finalizer.onFinalize = (runId) => {
      store.stopRun(runId);
    };
    const service = createService({ finalizer });

    const result = await service.retryFinalization(run.id);

    expect(result.run.status).toBe('stopped');
    expect(result.integrationResult.status).toBe('merged');
    const retried = store
      .listEvents(run.id)
      .findLast((event) => event.type === 'run.integration.retried');
    expect(retried?.payload).toMatchObject({
      status: 'merged',
      runStatus: 'stopped',
      stateChanged: true,
    });
  });
});
