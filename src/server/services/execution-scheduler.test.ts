import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan, type PlanContent } from '../../shared/plan';
import type { RunAgentSnapshot } from '../domain/templates';
import { AppError } from '../errors';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { EMPTY_TASK_USAGE, Store } from '../persistence/store';
import { CompletionGate } from './completion-gate';
import { ExecutionScheduler, type SchedulerRuntime } from './execution-scheduler';
import type { IntegrationResult, TaskIntegrator } from './integration-service';

const PASS_THROUGH_GATE = {
  evaluate: () => ({ passed: true, issues: [], requiredChanges: [] }),
} as unknown as CompletionGate;

class FakeRuntime implements SchedulerRuntime {
  readonly calls: string[] = [];
  readonly failures = new Map<string, number>();
  readonly stopTaskIds = new Set<string>();
  readonly reviewVerdicts = new Map<string, 'pass' | 'fail'>();
  readonly reviewChanges = new Map<string, string[]>();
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
        const verdict = this.reviewVerdicts.get(taskId) ?? 'pass';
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

function planContent(options: { tasks: PlanContent['tasks'] }): PlanContent {
  return {
    summary: 'Scheduler test plan',
    designMarkdown: '# Design',
    integrationPolicy: 'auto-merge',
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
    tools: ['repo.read', 'repo.write', 'git.commit', 'tests.run', 'shell'],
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

  it('blocks completion when the reviewer returns a fail verdict', async () => {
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

    expect(store.getRun(runId)?.status).toBe('waiting_for_user');
    expect(store.getRun(runId)?.error).toContain('Completion blocked');
    expect(store.listEvents(runId).some((event) => event.type === 'run.execution_completed')).toBe(
      false,
    );
    const blocked = store
      .listEvents(runId)
      .find((event) => event.type === 'run.completion_blocked');
    expect(blocked?.payload).toMatchObject({
      requiredChanges: ['Fix the failing acceptance test'],
    });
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
