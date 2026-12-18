import type { RunTask } from '../../shared/types';
import type { Store } from '../persistence/store';

export interface CompletionGateResult {
  passed: boolean;
  issues: string[];
  requiredChanges: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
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
    const requiredChanges: string[] = [];
    // Reviewer sign-off is mandatory for every run; plan validation requires
    // at least one reviewer task. Tester evidence is required only when the
    // plan includes tester tasks — testing is an optional plan capability.
    const reviewers = tasks.filter((task) => task.role === 'reviewer');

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
        issues.push(`Reviewer task ${reviewer.planTaskId} returned verdict ${verdict}`);
        const changes = Array.isArray(payload?.requiredChanges)
          ? payload.requiredChanges.filter((value): value is string => typeof value === 'string')
          : [];
        requiredChanges.push(...changes);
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

    return { passed: issues.length === 0, issues, requiredChanges };
  }

  private latestAttemptEvidence(task: RunTask) {
    const attempt = this.store.listTaskAttempts(task.id).at(-1);
    if (!attempt) return [];
    return this.store
      .listTaskEvidence(task.id)
      .filter((entry) => entry.taskAttemptId === attempt.id);
  }
}
