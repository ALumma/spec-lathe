import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan, type PlanContent } from '../../shared/plan';
import type { RunIntegrationResult } from '../../shared/types';
import type { RunAgentSnapshot } from '../domain/templates';
import { AppError } from '../errors';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { EMPTY_TASK_USAGE, Store } from '../persistence/store';
import { CompletionGate } from './completion-gate';
import { ExecutionScheduler, type SchedulerRuntime } from './execution-scheduler';
import type { IntegrationResult, TaskIntegrator } from './integration-service';
import type { RunFinalizer } from './run-finalization-service';

const PASS_THROUGH_GATE = {
  evaluate: () => ({ passed: true, issues: [], requiredChanges: [] }),
} as unknown as CompletionGate;

class FakeRuntime implements SchedulerRuntime {
  readonly calls: string[] = [];
  readonly failures = new Map<string, number>();
  readonly stopTaskIds = new Set<string>();
  readonly reviewVerdicts = new Map<string, 'pass' | 'fail'>();
  readonly reviewChanges = new Map<string, string[]>();
  defaultReviewVerdict: 'pass' | 'fail' = 'pass';
  readonly gates = new Map<string, Promise<void>>();
  readonly releases = new Map<string, () => void>();
  active = 0;
  maxActive = 0;

  constructor(private readonly store: Store) {}

  hold(taskId: string): void {
    let release!: () => void;
    this.gates.set(
      taskId,
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    this.releases.set(taskId, release);
  }

  release(taskId: string): void {
    this.releases.get(taskId)?.();
    this.releases.delete(taskId);
  }

  async runTask(runId: string, taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Missing task ${taskId}`);
    const agent = this.store
      .listRunAgents(runId)
      .find((candidate) => candidate.role === task.role && candidate.status === 'idle');
    if (!agent) throw new Error(`No idle agent for ${task.role}`);

    const attempt = this.store.createTaskAttempt({ taskId, agentId: agent.id });
    const session = this.store.startAgentSession({ agentId: agent.id, taskId });
    this.calls.push(taskId);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);

    try {
      const gate = this.gates.get(taskId);
      if (gate) await gate;

      if (this.stopTaskIds.has(taskId)) {
        this.store.finishTaskAttempt(attempt.id, {
          status: 'stopped',
          usage: EMPTY_TASK_USAGE,
          resultSummary: null,
          evidence: [],
          error: 'Execution stopped by user',
        });
        this.store.finishAgentSession(session.id, 'stopped');
        this.store.setTaskStatus(taskId, 'queued', null);
        this.store.setRunAgentStatus(agent.id, 'idle');
        this.store.stopRun(runId);
        throw new AppError(409, 'RUN_STOPPED', 'Execution was stopped before the next turn');
      }

      const remaining = this.failures.get(taskId) ?? 0;
      if (remaining > 0) {
        this.failures.set(taskId, remaining - 1);
        const message = `task failed ${remaining}`;
        this.store.finishTaskAttempt(attempt.id, {
          status: 'failed',
          usage: EMPTY_TASK_USAGE,
          resultSummary: null,
          evidence: [],
          error: message,
        });
        this.store.finishAgentSession(session.id, 'failed');
        this.store.setTaskStatus(taskId, 'failed', message);
        this.store.setRunAgentStatus(agent.id, 'idle');
        throw new Error(message);
      }

      this.store.finishTaskAttempt(attempt.id, {
        status: 'succeeded',
        usage: EMPTY_TASK_USAGE,
        resultSummary: `${task.planTaskId} done`,
        evidence: [],
        error: null,
      });
      if (task.role === 'tester') {
        this.store.appendTaskEvidence({
          taskId,
          taskAttemptId: attempt.id,
          kind: 'test',
          summary: 'test passed',
          payload: { command: 'test', exitCode: 0 },
        });
      }
      if (task.role === 'reviewer') {
        const verdict = this.reviewVerdicts.get(taskId) ?? this.defaultReviewVerdict;
        const requiredChanges =
          this.reviewChanges.get(taskId) ?? (verdict === 'fail' ? ['Fix the issue'] : []);
        this.store.appendTaskEvidence({
          taskId,
          taskAttemptId: attempt.id,
          kind: 'review',
          summary: `Review verdict: ${verdict}`,
          payload: { verdict, findings: [], requiredChanges },
        });
      }
      this.store.finishAgentSession(session.id, 'completed');
      this.store.setTaskStatus(taskId, 'succeeded');
      this.store.setRunAgentStatus(agent.id, 'idle');
    } finally {
      this.active -= 1;
    }
  }
}

class FakeIntegrator implements TaskIntegrator {
  readonly calls: string[] = [];
  readonly failures = new Set<string>();
  readonly transientFailures = new Map<string, number>();
  readonly gates = new Map<string, Promise<void>>();
  readonly releases = new Map<string, () => void>();

  hold(taskId: string): void {
    let release!: () => void;
    this.gates.set(
      taskId,
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    this.releases.set(taskId, release);
  }

  release(taskId: string): void {
    this.releases.get(taskId)?.();
    this.releases.delete(taskId);
  }

  async integrateTask(runId: string, taskId: string): Promise<IntegrationResult> {
    this.calls.push(taskId);
    const gate = this.gates.get(taskId);
    if (gate) await gate;
    const transientRemaining = this.transientFailures.get(taskId) ?? 0;
    if (transientRemaining > 0) {
      this.transientFailures.set(taskId, transientRemaining - 1);
      throw new AppError(502, 'TASK_MERGE_FAILED', `Transient merge failure for ${taskId}`);
    }
    if (this.failures.has(taskId)) {
      throw new AppError(409, 'TASK_MERGE_CONFLICT', `Conflict integrating ${taskId}`);
    }
    return {
      taskId,
      taskBranch: `task-${taskId}`,
      integrationBranch: `integration-${runId}`,
      mergeCommit: 'a'.repeat(40),
      merged: true,
      alreadyIntegrated: false,
    };
  }
}

class FakeFinalizer implements RunFinalizer {
  readonly calls: string[] = [];
  result: RunIntegrationResult | null = null;
  error: Error | null = null;

  async finalizeRun(runId: string): Promise<RunIntegrationResult> {
    this.calls.push(runId);
    if (this.error) throw this.error;
    return (
      this.result ?? {
        policy: 'auto-merge',
        autoMergeAllowed: true,
        status: 'merged',
        branch: `integration-${runId}`,
        baseBranch: 'main',
        headCommit: 'a'.repeat(40),
        prNumber: 1,
        prUrl: 'https://github.com/example/spec-lathe/pull/1',
        prState: 'merged',
        mergeCommit: 'b'.repeat(40),
        error: null,
        feedback: null,
      }
    );
  }
}

function planContent(options: { tasks: PlanContent['tasks'] }): PlanContent {
  return {
    summary: 'Scheduler test plan',
    designMarkdown: '# Design',
    integrationPolicy: 'auto-merge',
    assumptions: [],
    blockingQuestions: [],
    requirements: [
      { id: 'R-1', title: 'First requirement', source: 'PRD §1', disposition: 'planned' },
      { id: 'R-2', title: 'Second requirement', source: 'PRD §2', disposition: 'planned' },
      { id: 'R-3', title: 'Third requirement', source: 'PRD §3', disposition: 'planned' },
    ],
    tasks: options.tasks,
  };
}

function task(
  id: string,
  role: string,
  options: { dependsOn?: string[]; fileScopes?: string[]; requirementIds?: string[] } = {},
): PlanContent['tasks'][number] {
  return {
    id,
    title: `Task ${id}`,
    description: `Do ${id}`,
    role,
    requirementIds: options.requirementIds ?? ['R-1'],
    dependsOn: options.dependsOn ?? [],
    acceptanceCriteria: [`${id} is complete`],
    fileScopes: options.fileScopes ?? [],
  };
}

function agentSnapshot(role: string, ordinal: number): RunAgentSnapshot {
  return {
    id: randomUUID(),
    templateKey: role,
    templateName: role,
    displayName: `${role} ${ordinal}`,
    role,
    ordinal,
    systemPrompt: `You are a ${role}.`,
    tools: ['repo_read', 'repo_write', 'git_commit', 'tests_run', 'shell'],
    permissions: [],
    maxTurns: 10,
    configHash: 'hash',
    sourcePath: `agents/${role}.md`,
    status: 'idle',
  };
}

describe('ExecutionScheduler', () => {
  let db: DatabaseConnection;
  let store: Store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
  });

  afterEach(() => {
    db.close();
  });

  function createRun(
    tasks: PlanContent['tasks'],
    agents: RunAgentSnapshot[],
  ): {
    runId: string;
    taskIds: Map<string, string>;
  } {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Scheduler project',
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
      roster: agents,
    });
    const plan: Plan = materializePlan(planContent({ tasks }), 1);
    store.savePlan(run.id, plan);
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, plan);
    return {
      runId: run.id,
      taskIds: new Map(store.listRunTasks(run.id).map((entry) => [entry.planTaskId, entry.id])),
    };
  }

  async function tick(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('dispatches dependency-ready tasks in order and completes the run', async () => {
    const { runId, taskIds } = createRun(
      [task('T-1', 'worker'), task('T-2', 'worker', { dependsOn: ['T-1'] })],
      [agentSnapshot('worker', 1)],
    );
    const runtime = new FakeRuntime(store);
    runtime.hold(taskIds.get('T-1')!);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 2,
      retryDelayMs: 0,
    });

    const running = scheduler.run(runId);
    await tick();
    expect(runtime.calls).toEqual([taskIds.get('T-1')]);

    runtime.release(taskIds.get('T-1')!);
    await running;

    expect(runtime.calls).toEqual([taskIds.get('T-1'), taskIds.get('T-2')]);
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.listEvents(runId).some((event) => event.type === 'run.execution_completed')).toBe(
      true,
    );
  });

  it('pauses on secret hydration failure without consuming attempts and runs after resume', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const taskId = taskIds.get('T-1')!;
    let missingSecret = true;
    let calls = 0;
    const runtime: SchedulerRuntime = {
      async runTask(_runId, currentTaskId) {
        calls += 1;
        if (missingSecret) {
          throw new AppError(
            502,
            'ENVIRONMENT_SECRET_HYDRATION_FAILED',
            'Could not read secret MISSING_TOKEN from the VM for redaction',
          );
        }
        store.setTaskStatus(currentTaskId, 'succeeded');
      },
    };
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(calls).toBe(1);
    expect(store.getRun(runId)).toMatchObject({
      status: 'waiting_for_user',
      error: expect.stringContaining('MISSING_TOKEN'),
    });
    expect(store.getTask(taskId)?.status).toBe('queued');
    expect(store.countFailedTaskAttempts(taskId)).toBe(0);
    expect(
      store
        .listEvents(runId)
        .some(
          (event) =>
            event.type === 'run.execution_paused' &&
            (event.payload as { reason?: string }).reason === 'configuration',
        ),
    ).toBe(true);

    store.stopRun(runId);
    missingSecret = false;
    store.resumeRun(runId, 'approved');
    const plan = store.getPlan(runId)!;
    store.startExecution(runId, plan);
    await scheduler.run(runId);

    expect(calls).toBe(2);
    expect(store.getTask(taskId)?.status).toBe('succeeded');
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('does not redispatch a task or release its agent while hydration is in flight', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'worker', { fileScopes: ['src/one'] }),
        task('T-2', 'worker', { fileScopes: ['src/two'] }),
      ],
      [agentSnapshot('worker', 1), agentSnapshot('worker', 2)],
    );
    const first = taskIds.get('T-1')!;
    const second = taskIds.get('T-2')!;
    let releaseHydration!: () => void;
    let hydrationStarted!: () => void;
    const hydrationGate = new Promise<void>((resolve) => {
      releaseHydration = resolve;
    });
    const hydrationStartedPromise = new Promise<void>((resolve) => {
      hydrationStarted = resolve;
    });
    const calls: string[] = [];
    const runtime: SchedulerRuntime = {
      async runTask(currentRunId, taskId) {
        calls.push(taskId);
        if (taskId === first) {
          hydrationStarted();
          await hydrationGate;
        }
        const currentTask = store.getTask(taskId)!;
        const agent = store
          .listRunAgents(currentRunId)
          .find((candidate) => candidate.role === currentTask.role && candidate.status === 'idle');
        if (!agent) throw new AppError(409, 'AGENT_UNAVAILABLE', 'No idle agent');
        const attempt = store.createTaskAttempt({ taskId, agentId: agent.id });
        const session = store.startAgentSession({ agentId: agent.id, taskId });
        store.finishTaskAttempt(attempt.id, {
          status: 'succeeded',
          usage: EMPTY_TASK_USAGE,
          resultSummary: 'done',
          evidence: [],
          error: null,
        });
        store.finishAgentSession(session.id, 'completed');
        store.setTaskStatus(taskId, 'succeeded');
        store.setRunAgentStatus(agent.id, 'idle');
      },
    };
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 2,
      retryDelayMs: 0,
    });

    const running = scheduler.run(runId);
    await hydrationStartedPromise;
    await tick();
    await tick();

    expect(store.getTask(second)?.status).toBe('succeeded');
    expect(store.getTask(first)?.status).toBe('queued');
    expect(calls.filter((taskId) => taskId === first)).toHaveLength(1);
    expect(calls.filter((taskId) => taskId === second)).toHaveLength(1);
    expect(store.getRun(runId)?.status).toBe('executing');
    expect(store.getTask(first)?.assignedAgentId).toBeNull();

    releaseHydration();
    await running;

    expect(calls.filter((taskId) => taskId === first)).toHaveLength(1);
    expect(calls.filter((taskId) => taskId === second)).toHaveLength(1);
    expect(store.getTask(first)?.status).toBe('succeeded');
    expect(store.listTaskAttempts(first)).toHaveLength(1);
    expect(store.listTaskAttempts(second)).toHaveLength(1);
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('supersedes stale in-flight hydration when a new execution generation starts', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const taskId = taskIds.get('T-1')!;
    let releaseOldHydration!: () => void;
    let oldHydrationStarted!: () => void;
    const oldHydrationGate = new Promise<void>((resolve) => {
      releaseOldHydration = resolve;
    });
    const oldHydrationStartedPromise = new Promise<void>((resolve) => {
      oldHydrationStarted = resolve;
    });
    const calls: string[] = [];
    let generation = 1;
    const runtime: SchedulerRuntime = {
      async runTask(_runId, currentTaskId) {
        calls.push(currentTaskId);
        if (generation === 1) {
          oldHydrationStarted();
          await oldHydrationGate;
          return;
        }
        store.setTaskStatus(currentTaskId, 'succeeded');
      },
    };
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    scheduler.start(runId);
    await oldHydrationStartedPromise;
    store.stopRun(runId);
    store.resumeRun(runId, 'approved');
    const plan = store.getPlan(runId)!;
    store.startExecution(runId, plan);
    generation = store.getRunExecutionGeneration(runId);
    scheduler.start(runId);
    await tick();
    await tick();

    expect(generation).toBe(2);
    expect(store.getTask(taskId)?.status).toBe('succeeded');
    expect(calls).toEqual([taskId, taskId]);

    releaseOldHydration();
    await tick();
    await tick();
    expect(calls).toEqual([taskId, taskId]);
    expect(store.getTask(taskId)?.status).toBe('succeeded');
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('waits for task integration before dispatching dependents', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'worker', { fileScopes: ['src/one'] }),
        task('T-2', 'worker', { dependsOn: ['T-1'], fileScopes: ['src/two'] }),
        task('T-3', 'worker', { fileScopes: ['src/three'] }),
      ],
      [agentSnapshot('worker', 1), agentSnapshot('worker', 2)],
    );
    const runtime = new FakeRuntime(store);
    const integrator = new FakeIntegrator();
    integrator.hold(taskIds.get('T-1')!);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      integrator,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 2,
      retryDelayMs: 0,
    });

    const running = scheduler.run(runId);
    await tick();

    expect(runtime.calls).toEqual([taskIds.get('T-1'), taskIds.get('T-3')]);
    expect(integrator.calls).toEqual([taskIds.get('T-1'), taskIds.get('T-3')]);
    expect(runtime.calls).not.toContain(taskIds.get('T-2'));
    expect(store.getTask(taskIds.get('T-2')!)?.status).toBe('queued');

    integrator.release(taskIds.get('T-1')!);
    await running;

    expect(runtime.calls).toContain(taskIds.get('T-2'));
    expect(integrator.calls).toContain(taskIds.get('T-2'));
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('re-integrates a succeeded task with a ready worktree before dispatching dependents', async () => {
    const { runId, taskIds } = createRun(
      [task('T-1', 'worker'), task('T-2', 'worker', { dependsOn: ['T-1'] })],
      [agentSnapshot('worker', 1)],
    );
    const first = taskIds.get('T-1')!;
    const second = taskIds.get('T-2')!;
    const workspace = store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: 'a'.repeat(40),
      vmWorkspacePath: `/vm/runs/${runId}/repo`,
      cloneStatus: 'ready',
    });
    store.setTaskStatus(first, 'succeeded');
    store.upsertRunWorktree({
      runId,
      runWorkspaceId: workspace.id,
      taskId: first,
      branch: 'task-1',
      path: `/vm/runs/${runId}/tasks/task-1`,
      baseCommit: 'a'.repeat(40),
      status: 'ready',
    });
    const runtime = new FakeRuntime(store);
    const integrator = new FakeIntegrator();
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      integrator,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(integrator.calls[0]).toBe(first);
    expect(runtime.calls).toEqual([second]);
    expect(integrator.calls).toContain(second);
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('blocks a task and its dependents when integration conflicts', async () => {
    const { runId, taskIds } = createRun(
      [task('T-1', 'worker'), task('T-2', 'worker', { dependsOn: ['T-1'] })],
      [agentSnapshot('worker', 1)],
    );
    const taskId = taskIds.get('T-1')!;
    const runtime = new FakeRuntime(store);
    const integrator = new FakeIntegrator();
    integrator.failures.add(taskId);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      integrator,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(runtime.calls).toEqual([taskId]);
    expect(integrator.calls).toEqual([taskId]);
    expect(store.getTask(taskId)?.status).toBe('blocked');
    expect(store.getTask(taskIds.get('T-2')!)?.status).toBe('blocked');
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.listEvents(runId).some((event) => event.type === 'run.task.dispatch_failed')).toBe(
      false,
    );
  });

  it('retries transient integration failures without rerunning the task', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const taskId = taskIds.get('T-1')!;
    const runtime = new FakeRuntime(store);
    const integrator = new FakeIntegrator();
    integrator.transientFailures.set(taskId, 2);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      integrator,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
      maxIntegrationAttempts: 3,
    });

    await scheduler.run(runId);

    expect(runtime.calls).toEqual([taskId]);
    expect(integrator.calls).toEqual([taskId, taskId, taskId]);
    expect(store.getTask(taskId)?.status).toBe('succeeded');
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('blocks a task when transient integration failures exhaust attempts', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const taskId = taskIds.get('T-1')!;
    const runtime = new FakeRuntime(store);
    const integrator = new FakeIntegrator();
    integrator.transientFailures.set(taskId, 3);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      integrator,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
      maxIntegrationAttempts: 3,
    });

    await scheduler.run(runId);

    expect(runtime.calls).toEqual([taskId]);
    expect(integrator.calls).toEqual([taskId, taskId, taskId]);
    expect(store.getTask(taskId)?.status).toBe('blocked');
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.listEvents(runId).some((event) => event.type === 'run.task.dispatch_failed')).toBe(
      false,
    );
  });

  it('completes when tester evidence and a passing review exist', async () => {
    const { runId } = createRun(
      [
        task('T-1', 'worker', { fileScopes: ['src/a'] }),
        task('T-2', 'tester', { dependsOn: ['T-1'], fileScopes: ['src/tests'] }),
        task('T-3', 'reviewer', { dependsOn: ['T-2'] }),
      ],
      [agentSnapshot('worker', 1), agentSnapshot('tester', 1), agentSnapshot('reviewer', 1)],
    );
    const runtime = new FakeRuntime(store);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: new CompletionGate(store),
      maxConcurrent: 2,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.listEvents(runId).some((event) => event.type === 'run.execution_completed')).toBe(
      true,
    );
    expect(store.listEvents(runId).some((event) => event.type === 'run.completion_blocked')).toBe(
      false,
    );
  });

  it('runs the orchestrator finalizer before completing a passed run', async () => {
    const { runId } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const runtime = new FakeRuntime(store);
    const finalizer = new FakeFinalizer();
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      finalizer,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(finalizer.calls).toEqual([runId]);
    expect(store.getRun(runId)).toMatchObject({ status: 'waiting_for_user', error: null });
    const completed = store
      .listEvents(runId)
      .find((event) => event.type === 'run.execution_completed');
    expect(completed?.payload).toMatchObject({
      integrationPolicy: 'auto-merge',
      autoMergeAllowed: true,
      integrationResult: {
        status: 'merged',
        prNumber: 1,
        mergeCommit: 'b'.repeat(40),
      },
    });
  });

  it('continues executing when finalization requests PR-feedback remediation tasks', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const runtime = new FakeRuntime(store);
    let finalizeCalls = 0;
    let remediationTaskId = '';
    const finalizer: RunFinalizer = {
      async finalizeRun(currentRunId): Promise<RunIntegrationResult> {
        finalizeCalls += 1;
        if (finalizeCalls === 1) {
          const remediationTask = store.createSyntheticTasks([
            {
              runId: currentRunId,
              planVersion: 1,
              planTaskId: 'PR-FEEDBACK-R1',
              taskKind: 'pr_remediation',
              remediationRound: 1,
              supersedesTaskId: null,
              title: 'Address PR feedback round 1',
              description: 'Fix the failing PR check.',
              role: 'worker',
              dependsOn: [],
              requirementIds: [],
              acceptanceCriteria: ['Resolve failing PR check ci'],
              fileScopes: [],
            },
          ])[0]!;
          remediationTaskId = remediationTask.id;
          const result: RunIntegrationResult = {
            policy: 'auto-merge',
            autoMergeAllowed: true,
            status: 'remediating',
            branch: 'integration',
            baseBranch: 'main',
            headCommit: 'a'.repeat(40),
            prNumber: 1,
            prUrl: 'https://github.com/example/spec-lathe/pull/1',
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
              taskId: remediationTask.id,
              planTaskId: remediationTask.planTaskId,
              issueCount: 1,
            },
          };
          store.appendEvent({
            runId: currentRunId,
            type: 'run.integration.remediating',
            payload: result,
          });
          return result;
        }
        return {
          policy: 'auto-merge',
          autoMergeAllowed: true,
          status: 'merged',
          branch: 'integration',
          baseBranch: 'main',
          headCommit: 'b'.repeat(40),
          prNumber: 1,
          prUrl: 'https://github.com/example/spec-lathe/pull/1',
          prState: 'merged',
          mergeCommit: 'c'.repeat(40),
          error: null,
          feedback: null,
        };
      },
    };
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      finalizer,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(finalizeCalls).toBe(2);
    expect(runtime.calls).toContain(taskIds.get('T-1'));
    expect(runtime.calls).toContain(remediationTaskId);
    expect(store.listRunTasks(runId)).toHaveLength(2);
    expect(store.getTask(remediationTaskId)?.status).toBe('succeeded');
    expect(store.getRun(runId)).toMatchObject({ status: 'waiting_for_user', error: null });
    const completed = store
      .listEvents(runId)
      .findLast((event) => event.type === 'run.execution_completed');
    expect(completed?.payload).toMatchObject({
      integrationResult: { status: 'merged', mergeCommit: 'c'.repeat(40) },
    });
  });

  it('pauses with a visible error when finalization is blocked', async () => {
    const { runId } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const runtime = new FakeRuntime(store);
    const finalizer = new FakeFinalizer();
    finalizer.result = {
      policy: 'auto-merge',
      autoMergeAllowed: true,
      status: 'blocked',
      branch: 'integration',
      baseBranch: 'main',
      headCommit: 'a'.repeat(40),
      prNumber: 1,
      prUrl: 'https://github.com/example/spec-lathe/pull/1',
      prState: 'open',
      mergeCommit: null,
      error: 'Pull request #1 could not be merged: Required status check "ci" is expected.',
      feedback: null,
    };
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      finalizer,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(finalizer.calls).toEqual([runId]);
    expect(store.getRun(runId)).toMatchObject({
      status: 'waiting_for_user',
      error: expect.stringContaining('Required status check "ci" is expected.'),
    });
    const completed = store
      .listEvents(runId)
      .find((event) => event.type === 'run.execution_completed');
    expect(completed?.payload).toMatchObject({
      integrationResult: { status: 'blocked', prNumber: 1 },
      error: expect.stringContaining('Required status check'),
    });
  });

  it('creates remediation and re-review tasks after a failed review and completes on pass', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'worker', { fileScopes: ['src/a'] }),
        task('T-2', 'reviewer', { dependsOn: ['T-1'] }),
      ],
      [agentSnapshot('worker', 1), agentSnapshot('reviewer', 1)],
    );
    const reviewerTaskId = taskIds.get('T-2')!;
    const runtime = new FakeRuntime(store);
    runtime.reviewVerdicts.set(reviewerTaskId, 'fail');
    runtime.reviewChanges.set(reviewerTaskId, ['Fix the failing acceptance test']);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: new CompletionGate(store),
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    const tasks = store.listRunTasks(runId);
    const remediation = tasks.find((entry) => entry.planTaskId === 'REMEDIATION-R1-T-2');
    const reReview = tasks.find((entry) => entry.planTaskId === 'REVIEW-R1-T-2');
    expect(remediation).toMatchObject({
      taskKind: 'remediation',
      remediationRound: 1,
      role: 'worker',
      status: 'succeeded',
      dependsOn: ['T-2'],
    });
    expect(remediation?.description).toContain('Fix the failing acceptance test');
    expect(remediation?.acceptanceCriteria).toContain(
      'Required change addressed: Fix the failing acceptance test',
    );
    expect(reReview).toMatchObject({
      taskKind: 're_review',
      remediationRound: 1,
      role: 'reviewer',
      status: 'succeeded',
      supersedesTaskId: reviewerTaskId,
      dependsOn: ['REMEDIATION-R1-T-2'],
    });
    expect(runtime.calls).toEqual([
      taskIds.get('T-1'),
      reviewerTaskId,
      remediation?.id,
      reReview?.id,
    ]);

    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.getRun(runId)?.error).toBeNull();
    expect(store.listEvents(runId).some((event) => event.type === 'run.execution_completed')).toBe(
      true,
    );
    expect(store.listEvents(runId).some((event) => event.type === 'run.completion_blocked')).toBe(
      false,
    );
    const started = store
      .listEvents(runId)
      .find((event) => event.type === 'run.remediation.started');
    expect(started?.payload).toMatchObject({
      round: 1,
      reviewerPlanTaskId: 'T-2',
      remediationPlanTaskId: 'REMEDIATION-R1-T-2',
      reReviewPlanTaskId: 'REVIEW-R1-T-2',
      requiredChanges: ['Fix the failing acceptance test'],
    });
  });

  it('stops for human consultation after four failed-review remediation rounds', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'worker', { fileScopes: ['src/a'] }),
        task('T-2', 'reviewer', { dependsOn: ['T-1'] }),
      ],
      [agentSnapshot('worker', 1), agentSnapshot('reviewer', 1)],
    );
    const runtime = new FakeRuntime(store);
    runtime.defaultReviewVerdict = 'fail';
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: new CompletionGate(store),
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    const tasks = store.listRunTasks(runId);
    const remediationPlans = tasks
      .filter((entry) => entry.taskKind === 'remediation')
      .map((entry) => entry.planTaskId);
    const reReviewPlans = tasks
      .filter((entry) => entry.taskKind === 're_review')
      .map((entry) => entry.planTaskId);
    expect(remediationPlans).toEqual([
      'REMEDIATION-R1-T-2',
      'REMEDIATION-R2-T-2',
      'REMEDIATION-R3-T-2',
      'REMEDIATION-R4-T-2',
    ]);
    expect(reReviewPlans).toEqual([
      'REVIEW-R1-T-2',
      'REVIEW-R2-T-2',
      'REVIEW-R3-T-2',
      'REVIEW-R4-T-2',
    ]);
    expect(tasks.filter((entry) => entry.role === 'reviewer')).toHaveLength(5);
    expect(tasks.filter((entry) => entry.taskKind === 'remediation')).toHaveLength(4);
    expect(runtime.calls).toHaveLength(10);

    const run = store.getRun(runId);
    expect(run?.status).toBe('waiting_for_user');
    expect(run?.error).toContain('Human consultation required');
    expect(run?.error).toContain('4-round limit');
    expect(store.listEvents(runId).some((event) => event.type === 'run.execution_completed')).toBe(
      false,
    );
    const exhausted = store
      .listEvents(runId)
      .find((event) => event.type === 'run.remediation.exhausted');
    expect(exhausted?.payload).toMatchObject({
      remediationRounds: 4,
      maxRemediationRounds: 4,
      humanConsultationRequired: true,
      autoMergeAllowed: false,
      requiredChanges: ['Fix the issue'],
    });
    const blocked = store
      .listEvents(runId)
      .find((event) => event.type === 'run.completion_blocked');
    expect(blocked?.payload).toMatchObject({
      humanConsultationRequired: true,
      autoMergeAllowed: false,
    });
  });

  it('completes without auto-merge after an explicit post-exhaustion human decision', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'worker', { fileScopes: ['src/a'] }),
        task('T-2', 'reviewer', { dependsOn: ['T-1'] }),
      ],
      [agentSnapshot('worker', 1), agentSnapshot('reviewer', 1)],
    );
    const runtime = new FakeRuntime(store);
    runtime.defaultReviewVerdict = 'fail';
    const finalizer = new FakeFinalizer();
    finalizer.result = {
      policy: 'review',
      autoMergeAllowed: false,
      status: 'pr_open',
      branch: 'integration',
      baseBranch: 'main',
      headCommit: 'a'.repeat(40),
      prNumber: 7,
      prUrl: 'https://github.com/example/spec-lathe/pull/7',
      prState: 'open',
      mergeCommit: null,
      error: null,
      feedback: null,
    };
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      finalizer,
      completionGate: new CompletionGate(store),
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.getRun(runId)?.remediationDecision).toBeNull();
    expect(finalizer.calls).toEqual([]);
    const callCountAtExhaustion = runtime.calls.length;
    const taskCountAtExhaustion = store.listRunTasks(runId).length;

    const decision = {
      kind: 'proceed_without_auto_merge' as const,
      decidedBy: 'human' as const,
      reason: 'Review the branch manually',
      decidedAt: new Date().toISOString(),
    };
    const decided = store.recordRemediationDecision({
      runId,
      decision,
      event: {
        type: 'run.remediation.proceeded_without_auto_merge',
        payload: {
          decision: decision.kind,
          decidedBy: decision.decidedBy,
          reason: decision.reason,
        },
      },
    });
    expect(decided?.run.status).toBe('approved');
    expect(decided?.run.remediationDecision).toMatchObject({
      kind: 'proceed_without_auto_merge',
      decidedBy: 'human',
      reason: 'Review the branch manually',
    });
    expect(decided?.run.error).toBeNull();
    expect(decided?.event.type).toBe('run.remediation.proceeded_without_auto_merge');
    expect(decided?.event.payload).toMatchObject({
      previousStatus: 'waiting_for_user',
      nextStatus: 'approved',
    });

    // Simulate the run being restarted after the decision was recorded.
    store.setRunStatus(runId, 'executing', { fromStatus: 'approved' });
    await scheduler.run(runId);

    const run = store.getRun(runId);
    expect(run?.status).toBe('waiting_for_user');
    expect(run?.error).toBeNull();
    expect(finalizer.calls).toEqual([runId]);
    expect(runtime.calls).toHaveLength(callCountAtExhaustion);
    expect(store.listRunTasks(runId)).toHaveLength(taskCountAtExhaustion);
    expect(runtime.calls).toContain(taskIds.get('T-2'));

    const events = store.listEvents(runId);
    expect(events.filter((event) => event.type === 'run.remediation.exhausted')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'run.remediation.started')).toHaveLength(4);
    const completed = events.findLast((event) => event.type === 'run.execution_completed');
    expect(completed?.payload).toMatchObject({
      taskCount: taskCountAtExhaustion,
      integrationPolicy: 'review',
      autoMergeAllowed: false,
      reviewRequired: true,
      remediationDecision: {
        kind: 'proceed_without_auto_merge',
        decidedBy: 'human',
        reason: 'Review the branch manually',
      },
      requiredChanges: ['Fix the issue'],
      integrationResult: expect.objectContaining({
        policy: 'review',
        autoMergeAllowed: false,
        status: 'pr_open',
        prNumber: 7,
      }),
    });
    expect(completed?.payload).toMatchObject({
      failedReviews: [expect.objectContaining({ planTaskId: 'REVIEW-R4-T-2' })],
    });
  });

  it('escalates for human consultation when no remediation role can write', async () => {
    const researcher = {
      ...agentSnapshot('researcher', 1),
      tools: ['repo_read', 'shell'],
    };
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'researcher', { fileScopes: ['src/a'] }),
        task('T-2', 'reviewer', { dependsOn: ['T-1'] }),
      ],
      [researcher, agentSnapshot('reviewer', 1)],
    );
    const runtime = new FakeRuntime(store);
    runtime.reviewVerdicts.set(taskIds.get('T-2')!, 'fail');
    runtime.reviewChanges.set(taskIds.get('T-2')!, ['Implement the missing feature']);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: new CompletionGate(store),
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.getRun(runId)?.error).toContain('Human consultation required');
    expect(store.listRunTasks(runId)).toHaveLength(2);
    const required = store
      .listEvents(runId)
      .find((event) => event.type === 'run.human_consultation_required');
    expect(required?.payload).toMatchObject({
      humanConsultationRequired: true,
      autoMergeAllowed: false,
      requiredChanges: ['Implement the missing feature'],
    });
  });

  it('uses the tester only as a last-resort remediation role', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'tester', { fileScopes: ['src/a'] }),
        task('T-2', 'reviewer', { dependsOn: ['T-1'] }),
      ],
      [agentSnapshot('tester', 1), agentSnapshot('reviewer', 1)],
    );
    const runtime = new FakeRuntime(store);
    runtime.reviewVerdicts.set(taskIds.get('T-2')!, 'fail');
    runtime.reviewChanges.set(taskIds.get('T-2')!, ['Add the missing regression test']);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: new CompletionGate(store),
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    const remediation = store
      .listRunTasks(runId)
      .find((entry) => entry.planTaskId === 'REMEDIATION-R1-T-2');
    expect(remediation).toMatchObject({ role: 'tester', status: 'succeeded' });
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.getRun(runId)?.error).toBeNull();
  });

  it('honors max concurrency and file-scope conflicts', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'worker', { fileScopes: ['src/server'] }),
        task('T-2', 'worker', { fileScopes: ['src/server'] }),
        task('T-3', 'worker', { fileScopes: ['src/client'] }),
      ],
      [agentSnapshot('worker', 1), agentSnapshot('worker', 2)],
    );
    const runtime = new FakeRuntime(store);
    runtime.hold(taskIds.get('T-1')!);
    runtime.hold(taskIds.get('T-3')!);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 2,
      retryDelayMs: 0,
    });

    const running = scheduler.run(runId);
    await tick();
    // T-2 overlaps T-1 and must wait. T-1 and T-3 are the two allowed slots.
    expect(runtime.calls).toEqual([taskIds.get('T-1'), taskIds.get('T-3')]);
    expect(runtime.maxActive).toBe(2);

    runtime.release(taskIds.get('T-1')!);
    runtime.release(taskIds.get('T-3')!);
    await running;

    expect(runtime.calls).toContain(taskIds.get('T-2'));
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('serializes unscoped tasks with every other running task', async () => {
    const { runId, taskIds } = createRun(
      [task('T-1', 'worker', { fileScopes: ['src/server'] }), task('T-2', 'worker')],
      [agentSnapshot('worker', 1), agentSnapshot('worker', 2)],
    );
    const runtime = new FakeRuntime(store);
    runtime.hold(taskIds.get('T-1')!);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 2,
      retryDelayMs: 0,
    });

    const running = scheduler.run(runId);
    await tick();
    expect(runtime.calls).toEqual([taskIds.get('T-1')]);

    runtime.release(taskIds.get('T-1')!);
    await running;

    expect(runtime.calls).toEqual([taskIds.get('T-1'), taskIds.get('T-2')]);
  });

  it('does not log dispatch failures for user stops', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const taskId = taskIds.get('T-1')!;
    const runtime = new FakeRuntime(store);
    runtime.stopTaskIds.add(taskId);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(store.getRun(runId)?.status).toBe('stopped');
    expect(store.getTask(taskId)).toMatchObject({ status: 'queued', attemptCount: 1 });
    expect(store.countFailedTaskAttempts(taskId)).toBe(0);
    expect(store.listTaskAttempts(taskId)[0]?.status).toBe('stopped');
    expect(store.listEvents(runId).some((event) => event.type === 'run.task.dispatch_failed')).toBe(
      false,
    );
  });

  it('retries failed tasks until attempts are exhausted, then pauses the run', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const taskId = taskIds.get('T-1')!;
    const runtime = new FakeRuntime(store);
    runtime.failures.set(taskId, 3);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(runtime.calls).toEqual([taskId, taskId, taskId]);
    expect(store.getTask(taskId)).toMatchObject({ status: 'failed', attemptCount: 3 });
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.listEvents(runId).some((event) => event.type === 'run.execution_paused')).toBe(
      true,
    );
  });

  it('blocks downstream tasks transitively after attempts are exhausted', async () => {
    const { runId, taskIds } = createRun(
      [
        task('T-1', 'worker'),
        task('T-2', 'worker', { dependsOn: ['T-1'] }),
        task('T-3', 'worker', { dependsOn: ['T-2'] }),
      ],
      [agentSnapshot('worker', 1)],
    );
    const runtime = new FakeRuntime(store);
    runtime.failures.set(taskIds.get('T-1')!, 3);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(store.getTask(taskIds.get('T-1')!)?.status).toBe('failed');
    expect(store.getTask(taskIds.get('T-2')!)?.status).toBe('blocked');
    expect(store.getTask(taskIds.get('T-3')!)?.status).toBe('blocked');
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('retries a transient failure and then completes', async () => {
    const { runId, taskIds } = createRun([task('T-1', 'worker')], [agentSnapshot('worker', 1)]);
    const taskId = taskIds.get('T-1')!;
    const runtime = new FakeRuntime(store);
    runtime.failures.set(taskId, 1);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    await scheduler.run(runId);

    expect(runtime.calls).toEqual([taskId, taskId]);
    expect(store.getTask(taskId)?.status).toBe('succeeded');
    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
  });

  it('stops dispatching when the run leaves executing', async () => {
    const { runId, taskIds } = createRun(
      [task('T-1', 'worker'), task('T-2', 'worker')],
      [agentSnapshot('worker', 1)],
    );
    const runtime = new FakeRuntime(store);
    runtime.hold(taskIds.get('T-1')!);
    const scheduler = new ExecutionScheduler({
      store,
      runtime,
      completionGate: PASS_THROUGH_GATE,
      maxConcurrent: 1,
      retryDelayMs: 0,
    });

    const running = scheduler.run(runId);
    await tick();
    store.stopRun(runId);
    runtime.release(taskIds.get('T-1')!);
    await running;

    expect(runtime.calls).toEqual([taskIds.get('T-1')]);
    expect(store.getRun(runId)?.status).toBe('stopped');
    expect(store.getTask(taskIds.get('T-2')!)).toMatchObject({
      status: 'queued',
      attemptCount: 0,
    });
  });
});
