import type { RunTask } from '../../shared/types';
import type { Store } from '../persistence/store';

export const MAX_REVIEW_REMEDIATION_ROUNDS = 4;

export interface FailedReview {
  taskId: string;
  planTaskId: string;
  remediationRound: number;
  findings: string[];
  requiredChanges: string[];
}

export interface CompletionGateResult {
  passed: boolean;
  issues: string[];
  /** Issues caused specifically by a failed review verdict; these are the only issues a post-exhaustion no-auto-merge decision may waive. */
  reviewFailureIssues: string[];
  requiredChanges: string[];
  failedReviews: FailedReview[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Returns the review tasks that still count for completion. A failed review
 * that has been superseded by a later re-review task stays in task history but
 * no longer gates the run.
 */
export function activeReviewerTasks(tasks: RunTask[]): RunTask[] {
  const supersededIds = new Set(
    tasks
      .map((task) => task.supersedesTaskId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  return tasks.filter((task) => task.role === 'reviewer' && !supersededIds.has(task.id));
}

/**
 * Decides whether an all-succeeded run is ready to leave executing. Reviewers
 * must return a structured pass verdict, and tester tasks must carry passing
 * test evidence from their latest attempt.
 */
export class CompletionGate {
  constructor(private readonly store: Store) {}

  evaluate(runId: string): CompletionGateResult {
    const tasks = this.store.listRunTasks(runId);
    const issues: string[] = [];
    const reviewFailureIssues: string[] = [];
    const requiredChanges: string[] = [];
    const failedReviews: FailedReview[] = [];
    // Reviewer sign-off is mandatory for every run; plan validation requires
    // at least one reviewer task. Tester evidence is required only when the
    // plan includes tester tasks — testing is an optional plan capability.
    const reviewers = activeReviewerTasks(tasks);

    if (reviewers.length === 0) {
      issues.push('Run has no reviewer task');
    }

    for (const reviewer of reviewers) {
      if (reviewer.status !== 'succeeded') {
        issues.push(`Reviewer task ${reviewer.planTaskId} did not succeed`);
        continue;
      }
      const review = this.latestAttemptEvidence(reviewer)
        .filter((entry) => entry.kind === 'review')
        .at(-1);
      const payload = asRecord(review?.payload);
      const verdict = typeof payload?.verdict === 'string' ? payload.verdict : null;
      if (!verdict) {
        issues.push(`Reviewer task ${reviewer.planTaskId} has no structured review verdict`);
        continue;
      }
      if (verdict !== 'pass') {
        const issue = `Reviewer task ${reviewer.planTaskId} returned verdict ${verdict}`;
        issues.push(issue);
        reviewFailureIssues.push(issue);
        const findings = stringArray(payload?.findings);
        const changes = stringArray(payload?.requiredChanges);
        requiredChanges.push(...changes);
        failedReviews.push({
          taskId: reviewer.id,
          planTaskId: reviewer.planTaskId,
          remediationRound: reviewer.remediationRound,
          findings,
          requiredChanges: changes,
        });
      }
    }

    for (const tester of tasks.filter((task) => task.role === 'tester')) {
      if (tester.status !== 'succeeded') {
        issues.push(`Tester task ${tester.planTaskId} did not succeed`);
        continue;
      }
      const tests = this.latestAttemptEvidence(tester).filter((entry) => entry.kind === 'test');
      if (tests.length === 0) {
        issues.push(`Tester task ${tester.planTaskId} recorded no test evidence`);
        continue;
      }
      const latestByCommand = new Map<string, number>();
      for (const entry of tests) {
        const payload = asRecord(entry.payload);
        const command = typeof payload?.command === 'string' ? payload.command : null;
        const exitCode = typeof payload?.exitCode === 'number' ? payload.exitCode : null;
        if (!command || exitCode === null) {
          issues.push(`Tester task ${tester.planTaskId} has malformed test evidence`);
          continue;
        }
        latestByCommand.set(command, exitCode);
      }
      const failing = [...latestByCommand.entries()].filter(([, exitCode]) => exitCode !== 0);
      if (failing.length > 0) {
        issues.push(`Tester task ${tester.planTaskId} recorded failing test evidence`);
      }
    }

    return {
      passed: issues.length === 0,
      issues,
      reviewFailureIssues,
      requiredChanges,
      failedReviews,
    };
  }

  private latestAttemptEvidence(task: RunTask) {
    const attempt = this.store.listTaskAttempts(task.id).at(-1);
    if (!attempt) return [];
    return this.store
      .listTaskEvidence(task.id)
      .filter((entry) => entry.taskAttemptId === attempt.id);
  }
}
