import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan } from '../../shared/plan';
import type { RunAgentSnapshot } from '../domain/templates';
import { openDatabase, type DatabaseConnection } from './database';
import { Store } from './store';

function plan(): Plan {
  return materializePlan(
    {
      summary: 'Recovery plan',
      designMarkdown: '# Design',
      integrationPolicy: 'auto-merge',
      assumptions: [],
      blockingQuestions: [],
      requirements: [{ id: 'R-1', title: 'Do the work', source: 'PRD §1', disposition: 'planned' }],
      tasks: [
        {
          id: 'T-1',
          title: 'Implement',
          description: 'Implement the task.',
          role: 'worker',
          requirementIds: ['R-1'],
          dependsOn: [],
          acceptanceCriteria: ['The task is complete'],
          fileScopes: ['src/server'],
        },
      ],
    },
    1,
  );
}

function worker(): RunAgentSnapshot {
  return {
    id: randomUUID(),
    templateKey: 'worker',
    templateName: 'Worker',
    displayName: 'Worker 1',
    role: 'worker',
    ordinal: 1,
    systemPrompt: 'You are a worker.',
    tools: ['repo_read', 'repo_write', 'git_commit'],
    permissions: [],
    maxTurns: 10,
    configHash: 'hash',
    sourcePath: 'agents/worker.md',
    status: 'idle',
  };
}

describe('Store.reconcileInterruptedRuns', () => {
  let db: DatabaseConnection;
  let store: Store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
  });

  afterEach(() => {
    db.close();
  });

  function createRunningAttempt() {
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
    const agent = worker();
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
      roster: [agent],
    });
    const content = plan();
    store.savePlan(run.id, content);
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, content);
    const task = store.listRunTasks(run.id)[0]!;
    const attempt = store.createTaskAttempt({ taskId: task.id, agentId: agent.id });
    const session = store.startAgentSession({ agentId: agent.id, taskId: task.id });
    return { run, agent, task, attempt, session };
  }

  it('resets interrupted runs, tasks, attempts, sessions, and agents', () => {
    const { run, agent, task, attempt, session } = createRunningAttempt();

    const reconciled = store.reconcileInterruptedRuns();

    expect(reconciled).toMatchObject({ runs: 1, tasks: 1, attempts: 1, sessions: 1, agents: 1 });
    expect(store.getRun(run.id)).toMatchObject({
      status: 'approved',
      error: expect.stringContaining('interrupted by server restart'),
    });
    expect(store.getTask(task.id)).toMatchObject({
      status: 'queued',
      error: 'Interrupted by server restart',
      attemptCount: 1,
    });
    expect(store.listTaskAttempts(task.id)[0]).toMatchObject({
      id: attempt.id,
      status: 'failed',
      error: 'Interrupted by server restart',
    });
    expect(store.getAgentSession(session.id)).toMatchObject({
      status: 'failed',
      stoppedAt: expect.any(String),
    });
    expect(store.getRunAgentConfig(run.id, agent.id)?.status).toBe('idle');
    expect(store.listEvents(run.id).some((event) => event.type === 'run.recovery.reconciled')).toBe(
      true,
    );
  });

  it('fails interrupted tasks that have exhausted their attempts', () => {
    const { run, task, agent, attempt } = createRunningAttempt();
    const timestamp = new Date().toISOString();
    for (const attemptNumber of [2, 3]) {
      db.prepare(
        `INSERT INTO task_attempts (
          task_id, attempt_number, agent_id, status, started_at, inference_usage_json, evidence_json
        ) VALUES (?, ?, ?, 'failed', ?, '{}', '[]')`,
      ).run(task.id, attemptNumber, agent.id, timestamp);
    }
    db.prepare('UPDATE tasks SET attempt_count = 3 WHERE id = ?').run(task.id);

    store.reconcileInterruptedRuns();

    expect(store.getRun(run.id)?.status).toBe('approved');
    expect(store.getTask(task.id)).toMatchObject({
      status: 'failed',
      error: 'Interrupted by server restart',
    });
    expect(store.getTaskAttempt(attempt.id)?.status).toBe('failed');
  });

  it('guards run status transitions with compare-and-set', () => {
    const { run } = createRunningAttempt();
    store.stopRun(run.id);

    const updated = store.setRunStatus(run.id, 'waiting_for_user', {
      fromStatus: 'executing',
    });

    expect(updated).toBeNull();
    expect(store.getRun(run.id)?.status).toBe('stopped');
  });

  it('leaves non-executing runs untouched', () => {
    const { run } = createRunningAttempt();
    store.stopRun(run.id);

    const reconciled = store.reconcileInterruptedRuns();

    expect(reconciled.runs).toBe(0);
    expect(store.getRun(run.id)?.status).toBe('stopped');
  });

  it('marks interrupted inference requests and tool calls failed during run reconciliation', () => {
    const { run } = createRunningAttempt();
    const inference = store.beginInferenceRequest({
      runId: run.id,
      purpose: 'task',
      request: { messages: [] },
    });
    const toolCall = store.beginToolCall({
      runId: run.id,
      toolCallId: 'call-1',
      toolName: 'shell',
      arguments: { command: 'npm test' },
    });

    const reconciled = store.reconcileInterruptedRuns();

    expect(reconciled).toMatchObject({
      runs: 1,
      inferenceRequests: 1,
      toolCalls: 1,
    });
    expect(store.listInferenceRequests(run.id)[0]).toMatchObject({
      id: inference.id,
      status: 'failed',
      error: 'Interrupted by server restart',
      completedAt: expect.any(String),
    });
    expect(store.listToolCalls(run.id)[0]).toMatchObject({
      id: toolCall.id,
      status: 'failed',
      ok: false,
      error: 'Interrupted by server restart',
      completedAt: expect.any(String),
    });
    const reconciledEvent = store
      .listEvents(run.id)
      .find((entry) => entry.type === 'run.recovery.reconciled');
    expect(reconciledEvent?.payload).toMatchObject({
      inferenceRequests: 1,
      toolCalls: 1,
    });
  });

  it('reconciles running observability records for non-executing runs', () => {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Planning project',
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
      config: { repository: null },
      roster: [worker()],
    });
    store.startRun(run.id);
    const inference = store.beginInferenceRequest({
      runId: run.id,
      purpose: 'planner_chat',
      request: { messages: [] },
    });
    const toolCall = store.beginToolCall({
      runId: run.id,
      toolCallId: 'planner-call-1',
      toolName: 'repo_read',
      arguments: { path: 'README.md' },
    });

    const reconciled = store.reconcileInterruptedRuns();

    expect(reconciled).toMatchObject({
      runs: 0,
      inferenceRequests: 1,
      toolCalls: 1,
    });
    expect(store.listInferenceRequests(run.id)[0]).toMatchObject({
      id: inference.id,
      status: 'failed',
      error: 'Interrupted by server restart',
      completedAt: expect.any(String),
    });
    expect(store.listToolCalls(run.id)[0]).toMatchObject({
      id: toolCall.id,
      status: 'failed',
      ok: false,
      error: 'Interrupted by server restart',
      completedAt: expect.any(String),
    });
    expect(
      store
        .listEvents(run.id)
        .some((event) => event.type === 'run.recovery.observability_reconciled'),
    ).toBe(true);
  });

  it('records Git operation intents idempotently and reconciles interrupted ones', () => {
    const { run } = createRunningAttempt();
    const first = store.beginGitOperation({
      runId: run.id,
      kind: 'push',
      sourceBranch: 'integration',
      targetBranch: 'integration',
      sourceCommit: 'a'.repeat(40),
      idempotencyKey: `push:${run.id}:integration:${'a'.repeat(40)}`,
      status: 'running',
      metadata: { remote: 'https://github.com/example/spec-lathe.git' },
    });
    const repeated = store.beginGitOperation({
      runId: run.id,
      kind: 'push',
      idempotencyKey: `push:${run.id}:integration:${'a'.repeat(40)}`,
      status: 'running',
    });
    expect(repeated.id).toBe(first.id);
    const pr = store.beginGitOperation({
      runId: run.id,
      kind: 'pr_create',
      sourceBranch: 'integration',
      targetBranch: 'main',
      idempotencyKey: `pr_create:${run.id}:integration:main`,
      status: 'running',
    });
    const succeeded = store.beginGitOperation({
      runId: run.id,
      kind: 'pr_merge',
      idempotencyKey: `pr_merge:${run.id}:1:${'a'.repeat(40)}`,
      status: 'succeeded',
      prNumber: 1,
      prUrl: 'https://github.com/example/spec-lathe/pull/1',
    });
    store.updateGitOperation(pr.id, {
      prNumber: 1,
      prUrl: 'https://github.com/example/spec-lathe/pull/1',
      status: 'succeeded',
    });

    const reconciled = store.reconcileInterruptedGitOperations();

    expect(reconciled).toEqual({ operations: 1, runs: [run.id] });
    expect(store.getGitOperation(first.id)).toMatchObject({
      status: 'pending',
      error: expect.stringContaining('Interrupted by server restart'),
    });
    expect(store.getGitOperation(pr.id)?.status).toBe('succeeded');
    expect(store.getGitOperation(succeeded.id)?.status).toBe('succeeded');
    expect(store.listGitOperations(run.id)).toHaveLength(3);
    const event = store
      .listEvents(run.id)
      .find((entry) => entry.type === 'run.git_operation.reconciled');
    expect(event?.payload).toMatchObject({
      operationIds: [first.id],
      kinds: ['push'],
      nextStatus: 'pending',
    });
  });
});
