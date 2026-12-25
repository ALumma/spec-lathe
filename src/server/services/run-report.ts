import { effectiveIntegrationPolicy, isAutoMergeAllowed } from '../../shared/remediation';
import type { IntegrationPolicy, Plan } from '../../shared/plan';
import type {
  PullRequestFeedback,
  PullRequestRemediationInfo,
  Run,
  RunEvent,
  RunIntegrationResult,
  RunReport,
  RunReportReview,
  RunReportTask,
  RunReportTestResult,
  RunTask,
  TaskCompletionEvidence,
  TaskEvidence,
} from '../../shared/types';
import { notFound } from '../errors';
import type { Store } from '../persistence/store';
import {
  CompletionGate,
  activeReviewerTasks,
  MAX_REVIEW_REMEDIATION_ROUNDS,
} from './completion-gate';
import { integrationBranchName } from './worktree-service';

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function parseCompletion(value: unknown): TaskCompletionEvidence | null {
  const payload = asRecord(value);
  if (!payload || typeof payload.summary !== 'string') return null;
  const acceptanceCriteria = Array.isArray(payload.acceptanceCriteria)
    ? payload.acceptanceCriteria
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .filter(
          (entry) => typeof entry.criterion === 'string' && typeof entry.evidence === 'string',
        )
        .map((entry) => ({
          criterion: entry.criterion as string,
          evidence: entry.evidence as string,
        }))
    : [];
  const tests = Array.isArray(payload.tests)
    ? payload.tests
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .filter(
          (entry) =>
            typeof entry.command === 'string' &&
            typeof entry.exitCode === 'number' &&
            Number.isInteger(entry.exitCode),
        )
        .map((entry) => ({
          command: entry.command as string,
          exitCode: entry.exitCode as number,
          summary: typeof entry.summary === 'string' ? entry.summary : '',
        }))
    : [];
  const reviewPayload = asRecord(payload.review);
  const review =
    reviewPayload && typeof reviewPayload.verdict === 'string'
      ? {
          verdict: reviewPayload.verdict,
          findings: stringArray(reviewPayload.findings),
          requiredChanges: stringArray(reviewPayload.requiredChanges),
        }
      : null;
  return {
    summary: payload.summary,
    acceptanceCriteria,
    tests,
    unresolvedIssues: stringArray(payload.unresolvedIssues),
    review,
  };
}

function testEvidence(
  task: RunTask,
  evidence: TaskEvidence[],
  attemptsById: Map<number, { attemptNumber: number }>,
): RunReportTestResult[] {
  const results: RunReportTestResult[] = [];
  for (const entry of evidence) {
    if (entry.kind !== 'test') continue;
    const payload = asRecord(entry.payload);
    if (!payload) continue;
    if (typeof payload.command !== 'string' || typeof payload.exitCode !== 'number') continue;
    results.push({
      taskId: task.id,
      planTaskId: task.planTaskId,
      attemptId: entry.taskAttemptId,
      attemptNumber:
        entry.taskAttemptId !== null
          ? (attemptsById.get(entry.taskAttemptId)?.attemptNumber ?? null)
          : null,
      command: payload.command,
      exitCode: payload.exitCode,
      stdout: typeof payload.stdout === 'string' ? payload.stdout : null,
      stderr: typeof payload.stderr === 'string' ? payload.stderr : null,
      createdAt: entry.createdAt,
    });
  }
  return results;
}

function reviewEvidence(
  task: RunTask,
  evidence: TaskEvidence[],
  attemptsById: Map<number, { attemptNumber: number }>,
  activeReviewerIds: Set<string>,
): RunReportReview[] {
  const reviews: RunReportReview[] = [];
  for (const entry of evidence) {
    if (entry.kind !== 'review') continue;
    const payload = asRecord(entry.payload);
    if (!payload || typeof payload.verdict !== 'string') continue;
    reviews.push({
      taskId: task.id,
      planTaskId: task.planTaskId,
      attemptId: entry.taskAttemptId,
      attemptNumber:
        entry.taskAttemptId !== null
          ? (attemptsById.get(entry.taskAttemptId)?.attemptNumber ?? null)
          : null,
      remediationRound: task.remediationRound,
      verdict: payload.verdict,
      findings: stringArray(payload.findings),
      requiredChanges: stringArray(payload.requiredChanges),
      active: task.role === 'reviewer' && activeReviewerIds.has(task.id),
      createdAt: entry.createdAt,
    });
  }
  return reviews;
}

export function parseIntegrationResult(event: RunEvent | null): RunIntegrationResult | null {
  if (!event) return null;
  const payload = asRecord(event.payload) ?? {};
  const policy = payload.policy;
  const status = payload.status;
  if (
    (policy !== 'auto-merge' && policy !== 'review') ||
    (status !== 'merged' &&
      status !== 'pr_open' &&
      status !== 'blocked' &&
      status !== 'remediating')
  ) {
    return null;
  }
  const prState =
    payload.prState === 'open' || payload.prState === 'closed' || payload.prState === 'merged'
      ? payload.prState
      : null;
  const feedback =
    typeof payload.feedback === 'object' && payload.feedback !== null
      ? (payload.feedback as PullRequestFeedback)
      : null;
  const remediation = parseRemediationInfo(payload.remediation);
  return {
    policy: policy as IntegrationPolicy,
    autoMergeAllowed: payload.autoMergeAllowed === true,
    status,
    branch: typeof payload.branch === 'string' ? payload.branch : '',
    baseBranch: typeof payload.baseBranch === 'string' ? payload.baseBranch : '',
    headCommit: typeof payload.headCommit === 'string' ? payload.headCommit : null,
    prNumber: typeof payload.prNumber === 'number' ? payload.prNumber : null,
    prUrl: typeof payload.prUrl === 'string' ? payload.prUrl : null,
    prState,
    mergeCommit: typeof payload.mergeCommit === 'string' ? payload.mergeCommit : null,
    error: typeof payload.error === 'string' ? payload.error : null,
    feedback,
    remediation,
  };
}

function parseRemediationInfo(value: unknown): PullRequestRemediationInfo | null {
  const record = asRecord(value);
  if (!record) return null;
  if (
    typeof record.round !== 'number' ||
    typeof record.maxRounds !== 'number' ||
    typeof record.taskId !== 'string' ||
    typeof record.planTaskId !== 'string' ||
    typeof record.issueCount !== 'number'
  ) {
    return null;
  }
  return {
    round: record.round,
    maxRounds: record.maxRounds,
    taskId: record.taskId,
    planTaskId: record.planTaskId,
    issueCount: record.issueCount,
  };
}

function latestIntegrationEvent(store: Store, runId: string): RunEvent | null {
  const candidates = [
    store.findLatestRunEvent(runId, 'run.integration.completed'),
    store.findLatestRunEvent(runId, 'run.integration.remediating'),
    store.findLatestRunEvent(runId, 'run.integration.blocked'),
    store.findLatestRunEvent(runId, 'run.integration.failed'),
  ].filter((event): event is RunEvent => event !== null);
  return candidates.reduce<RunEvent | null>(
    (latest, event) => (latest === null || event.seq > latest.seq ? event : latest),
    null,
  );
}

function failedIntegrationResult(
  store: Store,
  run: Run,
  plan: Plan | null,
  error: string,
): RunIntegrationResult {
  const basePolicy = plan?.integrationPolicy ?? 'review';
  const workspace = store.getRunWorkspace(run.id);
  return {
    policy: effectiveIntegrationPolicy(basePolicy, run.remediationDecision),
    autoMergeAllowed: isAutoMergeAllowed(basePolicy, run.remediationDecision),
    status: 'blocked',
    branch: integrationBranchName(run.id),
    baseBranch: run.repository?.baseBranch ?? workspace?.baseBranch ?? '',
    headCommit: null,
    prNumber: null,
    prUrl: null,
    prState: null,
    mergeCommit: null,
    error,
    feedback: null,
  };
}

/**
 * Resolves the latest integration outcome, including a thrown finalization
 * failure (and a finalization error recorded on run.execution_completed when
 * no integration event was written). A thrown finalization failure is exposed
 * as a blocked integration outcome so it gates acceptance.
 */
export function resolveIntegrationResult(store: Store, runId: string): RunIntegrationResult | null {
  const run = store.getRun(runId);
  if (!run) return null;
  const plan = store.getPlan(runId);
  const event = latestIntegrationEvent(store, runId);
  if (event?.type === 'run.integration.failed') {
    const payload = asRecord(event.payload) ?? {};
    const error =
      typeof payload.error === 'string' && payload.error.trim()
        ? payload.error
        : 'Integration finalization failed';
    return failedIntegrationResult(store, run, plan, error);
  }
  const parsed = parseIntegrationResult(event);
  if (parsed || event) return parsed;
  const completed = store.findLatestRunEvent(runId, 'run.execution_completed');
  const completedPayload = completed ? asRecord(completed.payload) : null;
  const executionError =
    typeof completedPayload?.error === 'string' && completedPayload.error.trim()
      ? completedPayload.error
      : null;
  if (executionError) {
    return failedIntegrationResult(store, run, plan, executionError);
  }
  return null;
}

/**
 * Builds the deterministic final run report from persisted state. The report
 * is always reconstructable from SQLite and never starts inference or VM work.
 */
export function buildRunReport(store: Store, runId: string): RunReport {
  const run = store.getRun(runId);
  if (!run) throw notFound('RUN_NOT_FOUND', `Run not found: ${runId}`);
  const plan = store.getPlan(runId);
  const tasks = store.listRunTasks(runId);
  const toolCalls = store.listToolCalls(runId);
  const integration = resolveIntegrationResult(store, runId);
  const activeReviewerIds = new Set(activeReviewerTasks(tasks).map((task) => task.id));

  const reportTasks: RunReportTask[] = [];
  const tests: RunReportTestResult[] = [];
  const reviews: RunReportReview[] = [];
  const outstanding = new Set<string>();

  for (const task of tasks) {
    const attempts = store.listTaskAttempts(task.id);
    const evidence = store.listTaskEvidence(task.id);
    const attemptsById = new Map(attempts.map((attempt) => [attempt.id, attempt]));
    const completionEvidence = evidence.filter((entry) => entry.kind === 'summary').at(-1);
    const completion = completionEvidence ? parseCompletion(completionEvidence.payload) : null;
    const diffs = toolCalls
      .filter(
        (call) =>
          call.taskId === task.id &&
          call.toolName === 'git_diff' &&
          typeof call.output === 'string' &&
          call.output.trim() !== '',
      )
      .map((call) => ({
        toolCallId: call.toolCallId,
        capturedAt: call.completedAt ?? call.startedAt,
        diff: call.output as string,
      }));
    reportTasks.push({ task, attempts, evidence, completion, diffs });
    tests.push(...testEvidence(task, evidence, attemptsById));
    reviews.push(...reviewEvidence(task, evidence, attemptsById, activeReviewerIds));

    if (task.status === 'failed' || task.status === 'blocked') {
      outstanding.add(`${task.planTaskId}: ${task.error ?? `Task ${task.status}`}`);
    }
    if (completion) {
      for (const issue of completion.unresolvedIssues) {
        outstanding.add(`${task.planTaskId}: ${issue}`);
      }
    }
  }

  const gate = new CompletionGate(store).evaluate(runId);
  if (tasks.length > 0) {
    for (const issue of gate.issues) outstanding.add(issue);
    for (const review of gate.failedReviews) {
      for (const change of review.requiredChanges) {
        outstanding.add(`Required change for ${review.planTaskId}: ${change}`);
      }
    }
  }
  if (integration?.status === 'blocked') {
    outstanding.add(`Integration: ${integration.error ?? 'Integration is blocked'}`);
  } else if (integration?.status === 'remediating') {
    outstanding.add(
      integration.remediation
        ? `Integration: PR feedback remediation round ${integration.remediation.round} of ${integration.remediation.maxRounds} is in progress`
        : 'Integration: PR feedback remediation is in progress',
    );
  }

  const usageEntries = store.listUsageLedger(runId);
  const usage = usageEntries.reduce(
    (total, entry) => ({
      inputTokens: total.inputTokens + entry.inputTokens,
      outputTokens: total.outputTokens + entry.outputTokens,
      reasoningTokens: total.reasoningTokens + entry.reasoningTokens,
      cachedTokens: total.cachedTokens + entry.cachedTokens,
      totalTokens: total.totalTokens + entry.totalTokens,
      requestCount: total.requestCount + 1,
      requestDurationMs: total.requestDurationMs + (entry.requestDurationMs ?? 0),
      models:
        entry.model && !total.models.includes(entry.model)
          ? [...total.models, entry.model]
          : total.models,
    }),
    {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      requestCount: 0,
      requestDurationMs: 0,
      models: [] as string[],
    },
  );

  const completionEvent = store.findLatestRunEvent(runId, 'run.completed');
  const completionPayload = completionEvent ? asRecord(completionEvent.payload) : null;
  const note = typeof completionPayload?.note === 'string' ? completionPayload.note : null;

  const blockers: string[] = [];
  if (run.status !== 'waiting_for_user' && run.status !== 'completed') {
    blockers.push(
      `Run is ${run.status}; acceptance is available once execution waits for user completion`,
    );
  } else if (run.status === 'waiting_for_user') {
    const unfinished = tasks.filter((task) => task.status !== 'succeeded');
    if (unfinished.length > 0) {
      blockers.push(
        `${unfinished.length} task(s) have not succeeded: ${unfinished
          .map((task) => `${task.planTaskId} (${task.status})`)
          .join(', ')}`,
      );
    }
    const proceedWithoutAutoMerge = run.remediationDecision?.kind === 'proceed_without_auto_merge';
    const waivedIssues = new Set(proceedWithoutAutoMerge ? gate.reviewFailureIssues : []);
    const blockingGateIssues = gate.issues.filter((issue) => !waivedIssues.has(issue));
    if (blockingGateIssues.length > 0) {
      blockers.push(...blockingGateIssues);
    }
    if (integration?.status === 'blocked') {
      blockers.push(`Integration is blocked: ${integration.error ?? 'unknown integration error'}`);
    } else if (integration?.status === 'remediating') {
      blockers.push('Integration is still remediating pull request feedback');
    }
  }

  const succeededTasks = tasks.filter((task) => task.status === 'succeeded').length;
  return {
    runId,
    projectId: run.projectId,
    generatedAt: new Date().toISOString(),
    run,
    plan: plan
      ? {
          version: plan.version,
          summary: plan.summary,
          integrationPolicy: plan.integrationPolicy,
          effectiveIntegrationPolicy: effectiveIntegrationPolicy(
            plan.integrationPolicy,
            run.remediationDecision,
          ),
        }
      : null,
    completion: {
      canComplete: run.status === 'waiting_for_user' && blockers.length === 0,
      blockers,
      acceptedAt: run.completedAt,
      note,
    },
    implementation: {
      tasks: reportTasks,
      totalTasks: tasks.length,
      succeededTasks,
      failedTasks: tasks.filter((task) => task.status === 'failed').length,
      blockedTasks: tasks.filter((task) => task.status === 'blocked').length,
    },
    tests,
    reviews,
    outstandingIssues: [...outstanding],
    integration,
    usage,
    gitOperations: store.listGitOperations(runId),
  };
}

// Re-exported so route and service code can share remediation limit messaging.
export { MAX_REVIEW_REMEDIATION_ROUNDS };
