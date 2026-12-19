import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan, type PlanContent } from '../../shared/plan';
import type { RunAgentSnapshot } from '../domain/templates';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { EMPTY_TASK_USAGE, Store } from '../persistence/store';
import { CompletionGate } from './completion-gate';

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

function task(id: string, role: string, dependsOn: string[] = []): PlanContent['tasks'][number] {
  return {
    id,
    title: `Task ${id}`,
    description: `Do ${id}`,
    role,
    requirementIds: ['R-1'],
    dependsOn,
    acceptanceCriteria: [`${id} complete`],
    fileScopes: [],
  };
}

describe('CompletionGate', () => {
  let db: DatabaseConnection;
  let store: Store;
  let gate: CompletionGate;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    gate = new CompletionGate(store);
  });

  afterEach(() => {
    db.close();
  });

  function createRun(tasks: PlanContent['tasks'], roles: string[]) {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Gate project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    const agents = roles.map(agent);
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
    const plan: Plan = materializePlan(
      {
        summary: 'Gate plan',
        designMarkdown: '# Design',
        integrationPolicy: 'auto-merge',
        assumptions: [],
        blockingQuestions: [],
        requirements: [
          { id: 'R-1', title: 'Requirement', source: 'PRD §1', disposition: 'planned' },
        ],
        tasks,
      },
      1,
    );
    store.savePlan(run.id, plan);
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, plan);
    const tasksById = new Map(store.listRunTasks(run.id).map((entry) => [entry.planTaskId, entry]));
    const agentsByRole = new Map(store.listRunAgents(run.id).map((entry) => [entry.role, entry]));
    return { run, tasksById, agentsByRole };
  }

  function succeedTask(
    taskId: string,
    agentId: string,
    evidence: { kind: string; payload: unknown }[] = [],
  ): number {
    const attempt = store.createTaskAttempt({ taskId, agentId });
    store.finishTaskAttempt(attempt.id, {
      status: 'succeeded',
      usage: EMPTY_TASK_USAGE,
      resultSummary: 'done',
      evidence: [],
      error: null,
    });
    for (const entry of evidence) {
      store.appendTaskEvidence({
        taskId,
        taskAttemptId: attempt.id,
        kind: entry.kind,
        summary: entry.kind,
        payload: entry.payload,
      });
    }
    store.setTaskStatus(taskId, 'succeeded');
    store.setRunAgentStatus(agentId, 'idle');
    return attempt.id;
  }

  it('passes with passing tester evidence and a passing review', () => {
    const { run, tasksById, agentsByRole } = createRun(
      [task('T-1', 'worker'), task('T-2', 'tester'), task('T-3', 'reviewer')],
      ['worker', 'tester', 'reviewer'],
    );
    succeedTask(tasksById.get('T-1')!.id, agentsByRole.get('worker')!.id);
    succeedTask(tasksById.get('T-2')!.id, agentsByRole.get('tester')!.id, [
      { kind: 'test', payload: { command: 'npm test', exitCode: 1 } },
      { kind: 'test', payload: { command: 'npm test', exitCode: 0 } },
    ]);
    succeedTask(tasksById.get('T-3')!.id, agentsByRole.get('reviewer')!.id, [
      { kind: 'review', payload: { verdict: 'pass', findings: [], requiredChanges: [] } },
    ]);

    expect(gate.evaluate(run.id)).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
      failedReviews: [],
    });
  });

  it('fails without a reviewer task', () => {
    const { run, tasksById, agentsByRole } = createRun([task('T-1', 'worker')], ['worker']);
    succeedTask(tasksById.get('T-1')!.id, agentsByRole.get('worker')!.id);

    const result = gate.evaluate(run.id);

    expect(result.passed).toBe(false);
    expect(result.issues).toContain('Run has no reviewer task');
  });

  it('collects required changes from a failed review', () => {
    const { run, tasksById, agentsByRole } = createRun(
      [task('T-1', 'worker'), task('T-2', 'reviewer')],
      ['worker', 'reviewer'],
    );
    succeedTask(tasksById.get('T-1')!.id, agentsByRole.get('worker')!.id);
    succeedTask(tasksById.get('T-2')!.id, agentsByRole.get('reviewer')!.id, [
      {
        kind: 'review',
        payload: {
          verdict: 'fail',
          findings: ['Missing edge case'],
          requiredChanges: ['Add the missing edge-case test'],
        },
      },
    ]);

    const result = gate.evaluate(run.id);

    expect(result.passed).toBe(false);
    expect(result.issues.join(' ')).toContain('verdict fail');
    expect(result.requiredChanges).toEqual(['Add the missing edge-case test']);
  });

  it('requires passing test evidence from tester tasks', () => {
    const { run, tasksById, agentsByRole } = createRun(
      [task('T-1', 'worker'), task('T-2', 'tester'), task('T-3', 'reviewer')],
      ['worker', 'tester', 'reviewer'],
    );
    succeedTask(tasksById.get('T-1')!.id, agentsByRole.get('worker')!.id);
    succeedTask(tasksById.get('T-2')!.id, agentsByRole.get('tester')!.id, []);
    succeedTask(tasksById.get('T-3')!.id, agentsByRole.get('reviewer')!.id, [
      { kind: 'review', payload: { verdict: 'pass' } },
    ]);

    expect(gate.evaluate(run.id).issues.join(' ')).toContain('recorded no test evidence');
  });

  it('uses evidence from the latest attempt only', () => {
    const { run, tasksById, agentsByRole } = createRun(
      [task('T-1', 'worker'), task('T-2', 'tester'), task('T-3', 'reviewer')],
      ['worker', 'tester', 'reviewer'],
    );
    succeedTask(tasksById.get('T-1')!.id, agentsByRole.get('worker')!.id);

    const testerId = tasksById.get('T-2')!.id;
    const testerAgentId = agentsByRole.get('tester')!.id;
    const failed = store.createTaskAttempt({ taskId: testerId, agentId: testerAgentId });
    store.finishTaskAttempt(failed.id, {
      status: 'failed',
      usage: EMPTY_TASK_USAGE,
      resultSummary: null,
      evidence: [],
      error: 'failed',
    });
    store.setTaskStatus(testerId, 'queued');
    store.setRunAgentStatus(testerAgentId, 'idle');
    store.appendTaskEvidence({
      taskId: testerId,
      taskAttemptId: failed.id,
      kind: 'test',
      summary: 'failed test',
      payload: { command: 'npm test', exitCode: 1 },
    });
    succeedTask(testerId, testerAgentId, [
      { kind: 'test', payload: { command: 'npm test', exitCode: 0 } },
    ]);
    succeedTask(tasksById.get('T-3')!.id, agentsByRole.get('reviewer')!.id, [
      { kind: 'review', payload: { verdict: 'pass' } },
    ]);

    expect(gate.evaluate(run.id)).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
      failedReviews: [],
    });
  });

  it('returns structured failed review details for remediation', () => {
    const { run, tasksById, agentsByRole } = createRun(
      [task('T-1', 'worker'), task('T-2', 'reviewer')],
      ['worker', 'reviewer'],
    );
    succeedTask(tasksById.get('T-1')!.id, agentsByRole.get('worker')!.id);
    const reviewer = tasksById.get('T-2')!;
    succeedTask(reviewer.id, agentsByRole.get('reviewer')!.id, [
      {
        kind: 'review',
        payload: {
          verdict: 'fail',
          findings: ['Edge case is missing'],
          requiredChanges: ['Add the missing edge-case test', 'Handle empty input'],
        },
      },
    ]);

    const result = gate.evaluate(run.id);

    expect(result.passed).toBe(false);
    expect(result.failedReviews).toEqual([
      {
        taskId: reviewer.id,
        planTaskId: 'T-2',
        remediationRound: 0,
        findings: ['Edge case is missing'],
        requiredChanges: ['Add the missing edge-case test', 'Handle empty input'],
      },
    ]);
  });

  it('ignores a failed review after a passing re-review supersedes it', () => {
    const { run, tasksById, agentsByRole } = createRun(
      [task('T-1', 'worker'), task('T-2', 'reviewer')],
      ['worker', 'reviewer'],
    );
    succeedTask(tasksById.get('T-1')!.id, agentsByRole.get('worker')!.id);
    const originalReviewer = tasksById.get('T-2')!;
    succeedTask(originalReviewer.id, agentsByRole.get('reviewer')!.id, [
      {
        kind: 'review',
        payload: { verdict: 'fail', findings: [], requiredChanges: ['Fix it'] },
      },
    ]);
    const [reReview] = store.createSyntheticTasks([
      {
        runId: run.id,
        planVersion: originalReviewer.planVersion,
        planTaskId: 'REVIEW-R1-T-2',
        taskKind: 're_review',
        remediationRound: 1,
        supersedesTaskId: originalReviewer.id,
        title: 'Re-review round 1',
        description: 'Re-review the fix.',
        role: 'reviewer',
        dependsOn: [],
        requirementIds: ['R-1'],
        acceptanceCriteria: ['T-2 complete'],
        fileScopes: [],
      },
    ]);
    succeedTask(reReview!.id, agentsByRole.get('reviewer')!.id, [
      { kind: 'review', payload: { verdict: 'pass', findings: [], requiredChanges: [] } },
    ]);

    expect(gate.evaluate(run.id)).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
      failedReviews: [],
    });
  });
});
