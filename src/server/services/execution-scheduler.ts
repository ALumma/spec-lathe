import { effectiveIntegrationPolicy, isAutoMergeAllowed } from '../../shared/remediation';
import type { RunIntegrationResult, RunTask } from '../../shared/types';
import { AppError } from '../errors';
import type { Store, SyntheticTaskInput } from '../persistence/store';
import { errorMessage } from '../vm/errors';
import {
  CompletionGate,
  MAX_REVIEW_REMEDIATION_ROUNDS,
  type CompletionGateResult,
  type FailedReview,
} from './completion-gate';
import type { TaskIntegrator } from './integration-service';
import type { RunFinalizer } from './run-finalization-service';

export interface SchedulerRuntime {
  runTask(runId: string, taskId: string): Promise<unknown>;
}

export interface ExecutionSchedulerOptions {
  store: Store;
  runtime: SchedulerRuntime;
  integrator?: TaskIntegrator;
  finalizer?: RunFinalizer;
  completionGate?: CompletionGate;
  maxConcurrent?: number;
  retryDelayMs?: number;
  maxIntegrationAttempts?: number;
}

const BLOCKING_CODES = new Set(['PLANNER_TASK_FORBIDDEN', 'AGENT_ROLE_MISMATCH']);
const CONFIGURATION_CODES = new Set(['ENVIRONMENT_SECRET_HYDRATION_FAILED']);
const STOP_CODES = new Set(['RUN_STOPPED']);
const INTEGRATION_CODES = new Set([
  'TASK_MERGE_CONFLICT',
  'TASK_MERGE_FAILED',
  'TASK_WORKTREE_DIRTY',
  'WORKTREE_NOT_READY',
  'TASK_WORKTREE_CLEANUP_FAILED',
  'TASK_BRANCH_NOT_MERGED',
]);
const TERMINAL_INTEGRATION_CODES = new Set([
  'TASK_MERGE_CONFLICT',
  'TASK_WORKTREE_DIRTY',
  'TASK_NOT_SUCCEEDED',
  'TASK_BRANCH_NOT_MERGED',
]);

function normalizeScope(scope: string): string {
  return scope.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function scopesOverlap(left: string[], right: string[]): boolean {
  const leftScopes = left.map(normalizeScope).filter(Boolean);
  const rightScopes = right.map(normalizeScope).filter(Boolean);
  for (const a of leftScopes) {
    for (const b of rightScopes) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
    }
  }
  return false;
}

function taskScopesConflict(left: string[], right: string[]): boolean {
  // An unscoped task may touch any file, so it conflicts with every other
  // running task; scoped tasks conflict only on overlapping paths.
  if (left.length === 0 || right.length === 0) return true;
  return scopesOverlap(left, right);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bulletList(values: string[], fallback: string): string {
  const entries = values.length > 0 ? values : [fallback];
  return entries.map((entry) => `- ${entry}`).join('\n');
}

function reviewChainRootPlanTaskId(tasks: RunTask[], reviewer: RunTask): string {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  let current = reviewer;
  const seen = new Set<string>();
  while (current.supersedesTaskId && !seen.has(current.id)) {
    seen.add(current.id);
    const previous = byId.get(current.supersedesTaskId);
    if (!previous) break;
    current = previous;
  }
  return current.planTaskId;
}

function buildRemediationDescription(
  reviewer: RunTask,
  failedReview: FailedReview,
  round: number,
): string {
  const lines = [
    `Remediation round ${round} of ${MAX_REVIEW_REMEDIATION_ROUNDS} for failed review task ${reviewer.planTaskId} (${reviewer.title}).`,
    '',
    'Reviewer-required changes:',
    bulletList(failedReview.requiredChanges, 'Address the reviewer findings'),
  ];
  if (failedReview.findings.length > 0) {
    lines.push(
      '',
      'Reviewer findings:',
      failedReview.findings.map((finding) => `- ${finding}`).join('\n'),
    );
  }
  lines.push(
    '',
    'Reviewer task description:',
    reviewer.description,
    '',
    'Inspect the integrated repository changes, implement every required change, run relevant tests, and commit the fix. Keep changes focused on the remediation.',
  );
  return lines.join('\n');
}

function buildReReviewDescription(
  reviewer: RunTask,
  failedReview: FailedReview,
  round: number,
  remediationPlanTaskId: string,
): string {
  const lines = [
    `Re-review round ${round} of ${MAX_REVIEW_REMEDIATION_ROUNDS} after remediation task ${remediationPlanTaskId} addressed the failed review of ${reviewer.planTaskId}.`,
    '',
    'Previously required changes:',
    bulletList(failedReview.requiredChanges, 'Review the remediation for the prior findings'),
  ];
  if (failedReview.findings.length > 0) {
    lines.push(
      '',
      'Previous review findings:',
      failedReview.findings.map((finding) => `- ${finding}`).join('\n'),
    );
  }
  lines.push(
    '',
    'Verify that the remediation addressed every required change and that the implementation and evidence still satisfy the acceptance criteria. Return a new structured pass or fail verdict.',
    '',
    'Original reviewer task description:',
    reviewer.description,
  );
  return lines.join('\n');
}

interface InflightLaunch {
  runId: string;
  generation: number;
  promise: Promise<void>;
}

/**
 * Persisted task dispatcher. Task and agent state live in SQLite; this class
 * only tracks in-flight promises for the current server process. A restart
 * reconciles persisted running rows before execution can be restarted.
 */
export class ExecutionScheduler {
  private readonly maxConcurrent: number;
  private readonly retryDelayMs: number;
  private readonly maxIntegrationAttempts: number;
  private readonly completionGate: CompletionGate;
  private readonly activeRuns = new Map<string, { generation: number; promise: Promise<void> }>();
  private readonly inflight = new Map<string, InflightLaunch>();
  private readonly retryNotBefore = new Map<string, number>();

  constructor(private readonly options: ExecutionSchedulerOptions) {
    this.maxConcurrent = Math.min(Math.max(options.maxConcurrent ?? 8, 1), 8);
    this.retryDelayMs = Math.max(options.retryDelayMs ?? 1_000, 0);
    this.maxIntegrationAttempts = Math.max(options.maxIntegrationAttempts ?? 3, 1);
    this.completionGate = options.completionGate ?? new CompletionGate(options.store);
  }

  start(runId: string): void {
    const generation = this.options.store.getRunExecutionGeneration(runId);
    const existing = this.activeRuns.get(runId);
    if (existing && existing.generation === generation) return;
    let promise!: Promise<void>;
    promise = this.run(runId, generation)
      .catch((error) => {
        const run = this.options.store.getRun(runId);
        if (
          run?.status !== 'executing' ||
          this.options.store.getRunExecutionGeneration(runId) !== generation
        ) {
          return;
        }
        const message = errorMessage(error);
        this.options.store.appendEvent({
          runId,
          type: 'run.scheduler.failed',
          payload: { error: message },
        });
        this.options.store.setRunStatus(runId, 'waiting_for_user', {
          error: message,
          fromStatus: 'executing',
        });
      })
      .finally(() => {
        if (this.activeRuns.get(runId)?.promise === promise) {
          this.activeRuns.delete(runId);
        }
      });
    this.activeRuns.set(runId, { generation, promise });
  }

  async run(
    runId: string,
    generation = this.options.store.getRunExecutionGeneration(runId),
  ): Promise<void> {
    const initial = this.options.store.getRun(runId);
    if (
      !initial ||
      initial.status !== 'executing' ||
      this.options.store.getRunExecutionGeneration(runId) !== generation
    ) {
      return;
    }
    // A new execution generation supersedes stale in-flight launches from the
    // previous generation. Their promises still resolve, but identity-safe
    // cleanup will not disturb the new generation's entries.
    for (const [taskId, entry] of this.inflight) {
      if (entry.runId === runId && entry.generation !== generation) {
        this.inflight.delete(taskId);
      }
    }
    await this.reconcileSucceededTaskIntegrations(runId);
    if (
      this.options.store.getRunExecutionGeneration(runId) !== generation ||
      this.options.store.getRun(runId)?.status !== 'executing'
    ) {
      return;
    }

    while (true) {
      const run = this.options.store.getRun(runId);
      if (
        !run ||
        run.status !== 'executing' ||
        this.options.store.getRunExecutionGeneration(runId) !== generation
      ) {
        return;
      }

      this.blockUnrunnableTasks(runId);
      this.dispatch(runId, generation);
      const activeInflight = this.inflightForRun(runId, generation);

      if (activeInflight.length === 0) {
        const wait = this.retryWaitMs(runId);
        if (wait > 0) {
          await sleep(wait);
          continue;
        }
        const continues = await this.finishRun(runId);
        if (continues) continue;
        return;
      }

      await Promise.race(activeInflight.map(([, entry]) => entry.promise.catch(() => undefined)));
    }
  }

  private inflightForRun(runId: string, generation: number): [string, InflightLaunch][] {
    return [...this.inflight.entries()].filter(
      ([, entry]) => entry.runId === runId && entry.generation === generation,
    );
  }

  private isInflightTask(taskId: string, runId: string, generation: number): boolean {
    const entry = this.inflight.get(taskId);
    return entry?.runId === runId && entry.generation === generation;
  }

  private dispatch(runId: string, generation: number): number {
    const tasks = this.options.store.listRunTasks(runId);
    const agents = this.options.store.listRunAgents(runId);
    const inflight = this.inflightForRun(runId, generation);
    const inflightIds = new Set(inflight.map(([taskId]) => taskId));
    const occupiedScopes = tasks
      .filter((task) => task.status === 'running' || inflightIds.has(task.id))
      .map((task) => task.fileScopes);
    const selectedScopes: string[][] = [];
    const availableByRole = new Map<string, number>();
    for (const agent of agents) {
      if (agent.role === 'planner' || agent.status !== 'idle') continue;
      availableByRole.set(agent.role, (availableByRole.get(agent.role) ?? 0) + 1);
    }
    // In-flight launches that have not yet claimed an agent still reserve one
    // idle agent slot for their role while async hydration is running.
    for (const [taskId] of inflight) {
      const pending = tasks.find((candidate) => candidate.id === taskId);
      if (!pending) continue;
      if (pending.status !== 'queued' && pending.status !== 'failed') continue;
      availableByRole.set(pending.role, Math.max((availableByRole.get(pending.role) ?? 0) - 1, 0));
    }

    let capacity = this.maxConcurrent - inflight.length;
    let launched = 0;
    const now = Date.now();

    for (const task of tasks) {
      if (capacity <= 0) break;
      if (inflightIds.has(task.id)) continue;
      if (!this.isRunnable(task)) continue;
      const retryAt = this.retryNotBefore.get(task.id);
      if (retryAt !== undefined) {
        if (retryAt > now) continue;
        this.retryNotBefore.delete(task.id);
      }
      if (!this.dependenciesSucceeded(tasks, task, runId, generation)) continue;
      const available = availableByRole.get(task.role) ?? 0;
      if (available <= 0) continue;
      if (
        [...occupiedScopes, ...selectedScopes].some((scopes) =>
          taskScopesConflict(task.fileScopes, scopes),
        )
      ) {
        continue;
      }

      availableByRole.set(task.role, available - 1);
      selectedScopes.push(task.fileScopes);
      capacity -= 1;
      launched += 1;
      this.launch(runId, task, generation);
    }

    return launched;
  }

  /**
   * On resume/restart, a task may already be marked succeeded with a ready
   * worktree whose branch was never integrated (server stopped between those
   * steps). Re-run the idempotent integration before dispatching dependents.
   */
  private async reconcileSucceededTaskIntegrations(runId: string): Promise<void> {
    const integrator = this.options.integrator;
    if (!integrator) return;
    const readyTaskIds = new Set(
      this.options.store
        .listRunWorktrees(runId)
        .filter((worktree) => worktree.status === 'ready' && worktree.taskId)
        .map((worktree) => worktree.taskId!),
    );
    if (readyTaskIds.size === 0) return;

    for (const task of this.options.store.listRunTasks(runId)) {
      if (task.status !== 'succeeded' || !readyTaskIds.has(task.id)) continue;
      if (this.options.store.getRun(runId)?.status !== 'executing') return;
      for (let attempt = 1; attempt <= this.maxIntegrationAttempts; attempt += 1) {
        try {
          await integrator.integrateTask(runId, task.id);
          break;
        } catch (error) {
          const code = error instanceof AppError ? error.code : null;
          const terminal = code !== null && TERMINAL_INTEGRATION_CODES.has(code);
          if (!code || !INTEGRATION_CODES.has(code)) {
            this.options.store.appendEvent({
              runId,
              taskId: task.id,
              type: 'run.task.integration_failed',
              payload: { error: errorMessage(error), conflict: false, attempt, recovery: true },
            });
          }
          if (terminal || attempt >= this.maxIntegrationAttempts) {
            const latest = this.options.store.getTask(task.id);
            if (latest && latest.status !== 'blocked') {
              this.options.store.setTaskStatus(task.id, 'blocked', errorMessage(error));
            }
            break;
          }
          if (this.retryDelayMs > 0) await sleep(this.retryDelayMs);
        }
      }
    }
  }

  private launch(runId: string, task: RunTask, generation: number): void {
    let promise!: Promise<void>;
    promise = this.options.runtime
      .runTask(runId, task.id)
      .then(async () => {
        if (this.options.store.getRunExecutionGeneration(runId) !== generation) return;
        if (!this.options.integrator) return;
        const current = this.options.store.getTask(task.id);
        if (current?.status !== 'succeeded') return;
        for (let attempt = 1; attempt <= this.maxIntegrationAttempts; attempt += 1) {
          try {
            await this.options.integrator.integrateTask(runId, task.id);
            return;
          } catch (error) {
            const code = error instanceof AppError ? error.code : null;
            const terminal = code !== null && TERMINAL_INTEGRATION_CODES.has(code);
            if (!code || !INTEGRATION_CODES.has(code)) {
              this.options.store.appendEvent({
                runId,
                taskId: task.id,
                type: 'run.task.integration_failed',
                payload: { error: errorMessage(error), conflict: false, attempt },
              });
            }
            if (terminal || attempt >= this.maxIntegrationAttempts) {
              const latest = this.options.store.getTask(task.id);
              if (latest && latest.status !== 'blocked') {
                this.options.store.setTaskStatus(task.id, 'blocked', errorMessage(error));
              }
              return;
            }
            if (this.retryDelayMs > 0) await sleep(this.retryDelayMs);
          }
        }
      })
      .catch((error) => {
        if (error instanceof AppError && STOP_CODES.has(error.code)) return;
        if (this.options.store.getRunExecutionGeneration(runId) !== generation) return;
        if (error instanceof AppError && CONFIGURATION_CODES.has(error.code)) {
          const run = this.options.store.getRun(runId);
          if (run?.status !== 'executing') return;
          this.options.store.appendEvent({
            runId,
            taskId: task.id,
            type: 'run.task.dispatch_failed',
            payload: { error: error.message, code: error.code, configuration: true },
          });
          const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
            fromStatus: 'executing',
            error: error.message,
          });
          if (updated) {
            this.options.store.appendEvent({
              runId,
              type: 'run.execution_paused',
              payload: {
                failed: [],
                blocked: [],
                error: error.message,
                reason: 'configuration',
                code: error.code,
                taskId: task.id,
                planTaskId: task.planTaskId,
              },
            });
          }
          return;
        }
        this.options.store.appendEvent({
          runId,
          taskId: task.id,
          type: 'run.task.dispatch_failed',
          payload: { error: errorMessage(error) },
        });
        if (error instanceof AppError && BLOCKING_CODES.has(error.code)) {
          const current = this.options.store.getTask(task.id);
          if (current?.status === 'queued') {
            this.options.store.setTaskStatus(task.id, 'blocked', error.message);
          }
          return;
        }
        if (this.retryDelayMs > 0) {
          this.retryNotBefore.set(task.id, Date.now() + this.retryDelayMs);
        }
      })
      .finally(() => {
        if (this.inflight.get(task.id)?.promise === promise) {
          this.inflight.delete(task.id);
        }
      });
    this.inflight.set(task.id, { runId, generation, promise });
  }

  private isRunnable(task: RunTask): boolean {
    if (task.role === 'planner') return false;
    if (task.status !== 'queued' && task.status !== 'failed') return false;
    return this.failedAttempts(task.id) < task.maxAttempts;
  }

  private failedAttempts(taskId: string): number {
    return this.options.store.countFailedTaskAttempts(taskId);
  }

  private dependenciesSucceeded(
    tasks: RunTask[],
    task: RunTask,
    runId: string,
    generation: number,
  ): boolean {
    const byPlanId = new Map(tasks.map((candidate) => [candidate.planTaskId, candidate]));
    return task.dependsOn.every((dependency) => {
      const candidate = byPlanId.get(dependency);
      return (
        candidate?.status === 'succeeded' && !this.isInflightTask(candidate.id, runId, generation)
      );
    });
  }

  private blockUnrunnableTasks(runId: string): void {
    let changed = true;
    while (changed) {
      changed = false;
      const tasks = this.options.store.listRunTasks(runId);
      const byPlanId = new Map(tasks.map((task) => [task.planTaskId, task]));
      for (const task of tasks) {
        if (task.status !== 'queued' && task.status !== 'failed') continue;
        const blocked = task.dependsOn.some((dependencyId) => {
          const dependency = byPlanId.get(dependencyId);
          return (
            dependency?.status === 'blocked' ||
            (dependency?.status === 'failed' &&
              this.failedAttempts(dependency.id) >= dependency.maxAttempts)
          );
        });
        if (blocked) {
          this.options.store.setTaskStatus(
            task.id,
            'blocked',
            'Blocked because an upstream task exhausted its attempts',
          );
          changed = true;
        }
      }
    }
  }

  private retryWaitMs(runId: string): number {
    const now = Date.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const task of this.options.store.listRunTasks(runId)) {
      const retryable =
        task.status === 'queued' ||
        (task.status === 'failed' && this.failedAttempts(task.id) < task.maxAttempts);
      if (!retryable) continue;
      const retryAt = this.retryNotBefore.get(task.id);
      if (retryAt !== undefined && retryAt > now) {
        earliest = Math.min(earliest, retryAt);
      }
    }
    return Number.isFinite(earliest) ? Math.max(earliest - now, 0) : 0;
  }

  private async finishRun(runId: string): Promise<boolean> {
    const run = this.options.store.getRun(runId);
    if (!run || run.status !== 'executing') return false;
    const tasks = this.options.store.listRunTasks(runId);
    const failed = tasks.filter((task) => task.status === 'failed');
    const blocked = tasks.filter((task) => task.status === 'blocked');
    const allSucceeded = tasks.every((task) => task.status === 'succeeded');

    if (allSucceeded) {
      const gate = this.completionGate.evaluate(runId);
      const plan = this.options.store.getPlan(runId);
      const decision = run.remediationDecision;
      const integrationPolicy = effectiveIntegrationPolicy(
        plan?.integrationPolicy ?? 'review',
        decision,
      );
      if (gate.passed) {
        const finalized = await this.finalizeIntegration(runId);
        if (finalized.result?.status === 'remediating') {
          if (
            this.options.store
              .listRunTasks(runId)
              .some((task) => task.status === 'queued' || task.status === 'failed')
          ) {
            return true;
          }
        }
        const completionError =
          finalized.result?.status === 'blocked'
            ? (finalized.result.error ?? 'PR integration is blocked')
            : finalized.error;
        const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
          fromStatus: 'executing',
          ...(completionError ? { error: completionError } : {}),
        });
        if (!updated) return false;
        this.options.store.appendEvent({
          runId,
          type: 'run.execution_completed',
          payload: {
            taskCount: tasks.length,
            integrationPolicy,
            autoMergeAllowed: isAutoMergeAllowed(plan?.integrationPolicy ?? 'review', decision),
            ...(finalized.result
              ? {
                  integrationResult: finalized.result,
                  reviewRequired: finalized.result.status === 'pr_open',
                }
              : {}),
            ...(completionError ? { error: completionError } : {}),
          },
        });
        return false;
      }
      if (decision?.kind === 'proceed_without_auto_merge' && gate.failedReviews.length > 0) {
        const finalized = await this.finalizeIntegration(runId);
        if (finalized.result?.status === 'remediating') {
          if (
            this.options.store
              .listRunTasks(runId)
              .some((task) => task.status === 'queued' || task.status === 'failed')
          ) {
            return true;
          }
        }
        const completionError =
          finalized.result?.status === 'blocked'
            ? (finalized.result.error ?? 'PR integration is blocked')
            : finalized.error;
        const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
          fromStatus: 'executing',
          ...(completionError ? { error: completionError } : {}),
        });
        if (!updated) return false;
        this.options.store.appendEvent({
          runId,
          type: 'run.execution_completed',
          payload: {
            taskCount: tasks.length,
            integrationPolicy,
            autoMergeAllowed: false,
            reviewRequired: true,
            remediationDecision: decision,
            outstandingIssues: gate.issues,
            requiredChanges: gate.requiredChanges,
            failedReviews: gate.failedReviews,
            ...(finalized.result ? { integrationResult: finalized.result } : {}),
            ...(completionError ? { error: completionError } : {}),
          },
        });
        return false;
      }
      if (gate.failedReviews.length > 0) {
        return this.remediateFailedReviews(runId, tasks, gate);
      }
      const error = `Completion blocked: ${gate.issues.join('; ')}`;
      const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
        error,
        fromStatus: 'executing',
      });
      if (!updated) return false;
      this.options.store.appendEvent({
        runId,
        type: 'run.completion_blocked',
        payload: {
          issues: gate.issues,
          requiredChanges: gate.requiredChanges,
          humanConsultationRequired: false,
          autoMergeAllowed: false,
        },
      });
      return false;
    }

    const error =
      failed.length > 0 || blocked.length > 0
        ? `Execution paused with ${failed.length} failed and ${blocked.length} blocked task(s)`
        : 'Execution paused because no runnable tasks remain';
    const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
      error,
      fromStatus: 'executing',
    });
    if (!updated) return false;
    this.options.store.appendEvent({
      runId,
      type: 'run.execution_paused',
      payload: {
        failed: failed.map((task) => task.planTaskId),
        blocked: blocked.map((task) => task.planTaskId),
        error,
      },
    });
    return false;
  }

  private async finalizeIntegration(
    runId: string,
  ): Promise<{ result: RunIntegrationResult | null; error: string | null }> {
    if (!this.options.finalizer) return { result: null, error: null };
    try {
      return { result: await this.options.finalizer.finalizeRun(runId), error: null };
    } catch (error) {
      const message = errorMessage(error);
      this.options.store.appendEvent({
        runId,
        type: 'run.integration.failed',
        payload: { error: message },
      });
      return { result: null, error: message };
    }
  }

  private remediateFailedReviews(
    runId: string,
    tasks: RunTask[],
    gate: CompletionGateResult,
  ): boolean {
    const failedReviews = gate.failedReviews;
    if (failedReviews.some((review) => review.remediationRound >= MAX_REVIEW_REMEDIATION_ROUNDS)) {
      this.escalateReviewFailure(
        runId,
        gate,
        `Review remediation reached its ${MAX_REVIEW_REMEDIATION_ROUNDS}-round limit`,
      );
      return false;
    }

    const byId = new Map(tasks.map((task) => [task.id, task]));
    const planned: {
      reviewer: RunTask;
      failedReview: FailedReview;
      round: number;
      role: string;
      remediationInput: SyntheticTaskInput;
      reReviewInput: SyntheticTaskInput;
    }[] = [];

    for (const failedReview of failedReviews) {
      const reviewer = byId.get(failedReview.taskId);
      if (!reviewer) {
        this.escalateReviewFailure(
          runId,
          gate,
          `Failed review task ${failedReview.taskId} was not found`,
        );
        return false;
      }
      const role = this.selectRemediationRole(runId, tasks, reviewer);
      if (!role) {
        this.escalateReviewFailure(
          runId,
          gate,
          `No available remediation role can address review task ${reviewer.planTaskId}`,
        );
        return false;
      }

      const round = failedReview.remediationRound + 1;
      const rootPlanTaskId = reviewChainRootPlanTaskId(tasks, reviewer);
      const remediationPlanTaskId = `REMEDIATION-R${round}-${rootPlanTaskId}`;
      const reReviewPlanTaskId = `REVIEW-R${round}-${rootPlanTaskId}`;
      const acceptanceCriteria =
        failedReview.requiredChanges.length > 0
          ? failedReview.requiredChanges.map((change) => `Required change addressed: ${change}`)
          : ['All reviewer-required changes are addressed'];

      const remediationInput: SyntheticTaskInput = {
        runId,
        planVersion: reviewer.planVersion,
        planTaskId: remediationPlanTaskId,
        taskKind: 'remediation',
        remediationRound: round,
        supersedesTaskId: null,
        title: `Remediate review round ${round}: ${reviewer.title}`,
        description: buildRemediationDescription(reviewer, failedReview, round),
        role,
        dependsOn: [reviewer.planTaskId],
        requirementIds: reviewer.requirementIds,
        acceptanceCriteria,
        fileScopes: reviewer.fileScopes,
      };
      const reReviewInput: SyntheticTaskInput = {
        runId,
        planVersion: reviewer.planVersion,
        planTaskId: reReviewPlanTaskId,
        taskKind: 're_review',
        remediationRound: round,
        supersedesTaskId: reviewer.id,
        title: `Re-review round ${round}: ${reviewer.title}`,
        description: buildReReviewDescription(reviewer, failedReview, round, remediationPlanTaskId),
        role: 'reviewer',
        dependsOn: [remediationPlanTaskId],
        requirementIds: reviewer.requirementIds,
        acceptanceCriteria:
          reviewer.acceptanceCriteria.length > 0
            ? reviewer.acceptanceCriteria
            : ['Review sign-off evidence is recorded'],
        fileScopes: reviewer.fileScopes,
      };
      planned.push({
        reviewer,
        failedReview,
        round,
        role,
        remediationInput,
        reReviewInput,
      });
    }

    const inputs: SyntheticTaskInput[] = [];
    for (const entry of planned) {
      inputs.push(entry.remediationInput, entry.reReviewInput);
    }
    const created = this.options.store.createSyntheticTasks(inputs);

    for (let index = 0; index < planned.length; index += 1) {
      const entry = planned[index]!;
      const remediationTask = created[index * 2]!;
      const reReviewTask = created[index * 2 + 1]!;
      this.options.store.appendEvent({
        runId,
        taskId: remediationTask.id,
        type: 'run.remediation.started',
        payload: {
          round: entry.round,
          maxRounds: MAX_REVIEW_REMEDIATION_ROUNDS,
          role: entry.role,
          reviewerTaskId: entry.reviewer.id,
          reviewerPlanTaskId: entry.reviewer.planTaskId,
          remediationTaskId: remediationTask.id,
          remediationPlanTaskId: remediationTask.planTaskId,
          reReviewTaskId: reReviewTask.id,
          reReviewPlanTaskId: reReviewTask.planTaskId,
          requiredChanges: entry.failedReview.requiredChanges,
          findings: entry.failedReview.findings,
        },
      });
    }
    return true;
  }

  private selectRemediationRole(runId: string, tasks: RunTask[], reviewer: RunTask): string | null {
    const agents = this.options.store
      .listRunAgents(runId)
      .filter(
        (agent) =>
          agent.role !== 'planner' && agent.role !== 'reviewer' && agent.status !== 'retired',
      );
    const writableRoles = new Set<string>();
    for (const agent of agents) {
      const config = this.options.store.getRunAgentConfig(runId, agent.id);
      if (config?.tools.some((tool) => tool.replaceAll('.', '_') === 'repo_write')) {
        writableRoles.add(agent.role);
      }
    }
    if (writableRoles.size === 0) return null;

    // Prefer implementation-capable owners, then upstream roles. Testers can
    // write tests, so they remain a last-resort remediation role only when no
    // other writable role is available.
    const preferred: string[] = [];
    if (writableRoles.has('worker')) preferred.push('worker');
    for (const dependencyId of reviewer.dependsOn) {
      const dependency = tasks.find((task) => task.planTaskId === dependencyId);
      if (dependency && dependency.role !== 'tester' && writableRoles.has(dependency.role)) {
        preferred.push(dependency.role);
      }
    }
    for (const role of writableRoles) {
      if (role !== 'tester' && !preferred.includes(role)) preferred.push(role);
    }
    for (const role of preferred) {
      if (writableRoles.has(role)) return role;
    }
    return writableRoles.has('tester') ? 'tester' : null;
  }

  private escalateReviewFailure(runId: string, gate: CompletionGateResult, reason: string): void {
    const failedReviews = gate.failedReviews;
    const roundsAttempted = Math.max(...failedReviews.map((review) => review.remediationRound), 0);
    const error = `Human consultation required: ${reason}; ${gate.issues.join('; ')}`;
    const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
      error,
      fromStatus: 'executing',
    });
    if (!updated) return;
    const payload = {
      planVersion: this.options.store.getPlan(runId)?.version ?? null,
      reason,
      issues: gate.issues,
      requiredChanges: gate.requiredChanges,
      failedReviews,
      remediationRounds: roundsAttempted,
      maxRemediationRounds: MAX_REVIEW_REMEDIATION_ROUNDS,
      humanConsultationRequired: true,
      autoMergeAllowed: false,
    };
    if (roundsAttempted >= MAX_REVIEW_REMEDIATION_ROUNDS) {
      this.options.store.appendEvent({ runId, type: 'run.remediation.exhausted', payload });
    } else {
      this.options.store.appendEvent({
        runId,
        type: 'run.human_consultation_required',
        payload,
      });
    }
    this.options.store.appendEvent({ runId, type: 'run.completion_blocked', payload });
  }
}
