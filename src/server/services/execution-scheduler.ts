import type { RunTask } from '../../shared/types';
import { AppError } from '../errors';
import type { Store } from '../persistence/store';
import { errorMessage } from '../vm/errors';
import { CompletionGate } from './completion-gate';
import type { TaskIntegrator } from './integration-service';

export interface SchedulerRuntime {
  runTask(runId: string, taskId: string): Promise<unknown>;
}

export interface ExecutionSchedulerOptions {
  store: Store;
  runtime: SchedulerRuntime;
  integrator?: TaskIntegrator;
  completionGate?: CompletionGate;
  maxConcurrent?: number;
  retryDelayMs?: number;
  maxIntegrationAttempts?: number;
}

const BLOCKING_CODES = new Set(['PLANNER_TASK_FORBIDDEN', 'AGENT_ROLE_MISMATCH']);
const STOP_CODES = new Set(['RUN_STOPPED']);
const INTEGRATION_CODES = new Set([
  'TASK_MERGE_CONFLICT',
  'TASK_MERGE_FAILED',
  'TASK_WORKTREE_DIRTY',
  'WORKTREE_NOT_READY',
]);
const TERMINAL_INTEGRATION_CODES = new Set([
  'TASK_MERGE_CONFLICT',
  'TASK_WORKTREE_DIRTY',
  'TASK_NOT_SUCCEEDED',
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
  private readonly activeRuns = new Map<string, Promise<void>>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly retryNotBefore = new Map<string, number>();

  constructor(private readonly options: ExecutionSchedulerOptions) {
    this.maxConcurrent = Math.min(Math.max(options.maxConcurrent ?? 8, 1), 8);
    this.retryDelayMs = Math.max(options.retryDelayMs ?? 1_000, 0);
    this.maxIntegrationAttempts = Math.max(options.maxIntegrationAttempts ?? 3, 1);
    this.completionGate = options.completionGate ?? new CompletionGate(options.store);
  }

  start(runId: string): void {
    if (this.activeRuns.has(runId)) return;
    const promise = this.run(runId)
      .catch((error) => {
        const message = errorMessage(error);
        this.options.store.appendEvent({
          runId,
          type: 'run.scheduler.failed',
          payload: { error: message },
        });
        const run = this.options.store.getRun(runId);
        if (run?.status === 'executing') {
          this.options.store.setRunStatus(runId, 'waiting_for_user', {
            error: message,
            fromStatus: 'executing',
          });
        }
      })
      .finally(() => {
        this.activeRuns.delete(runId);
      });
    this.activeRuns.set(runId, promise);
  }

  async run(runId: string): Promise<void> {
    while (true) {
      const run = this.options.store.getRun(runId);
      if (!run || run.status !== 'executing') return;

      this.blockUnrunnableTasks(runId);
      this.dispatch(runId);

      if (this.inflight.size === 0) {
        const wait = this.retryWaitMs(runId);
        if (wait > 0) {
          await sleep(wait);
          continue;
        }
        this.finishRun(runId);
        return;
      }

      await Promise.race([...this.inflight.values()].map((promise) => promise.catch(() => {})));
    }
  }

  private dispatch(runId: string): number {
    const tasks = this.options.store.listRunTasks(runId);
    const agents = this.options.store.listRunAgents(runId);
    const occupiedScopes = tasks
      .filter((task) => task.status === 'running')
      .map((task) => task.fileScopes);
    const selectedScopes: string[][] = [];
    const availableByRole = new Map<string, number>();
    for (const agent of agents) {
      if (agent.role === 'planner' || agent.status !== 'idle') continue;
      availableByRole.set(agent.role, (availableByRole.get(agent.role) ?? 0) + 1);
    }

    let capacity = this.maxConcurrent - this.inflight.size;
    let launched = 0;
    const now = Date.now();

    for (const task of tasks) {
      if (capacity <= 0) break;
      if (!this.isRunnable(task)) continue;
      const retryAt = this.retryNotBefore.get(task.id);
      if (retryAt !== undefined) {
        if (retryAt > now) continue;
        this.retryNotBefore.delete(task.id);
      }
      if (!this.dependenciesSucceeded(tasks, task)) continue;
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
      this.launch(runId, task);
    }

    return launched;
  }

  private launch(runId: string, task: RunTask): void {
    const promise = this.options.runtime
      .runTask(runId, task.id)
      .then(async () => {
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
        this.inflight.delete(task.id);
      });
    this.inflight.set(task.id, promise);
  }

  private isRunnable(task: RunTask): boolean {
    if (task.role === 'planner') return false;
    if (task.status !== 'queued' && task.status !== 'failed') return false;
    return this.failedAttempts(task.id) < task.maxAttempts;
  }

  private failedAttempts(taskId: string): number {
    return this.options.store.countFailedTaskAttempts(taskId);
  }

  private dependenciesSucceeded(tasks: RunTask[], task: RunTask): boolean {
    const byPlanId = new Map(tasks.map((candidate) => [candidate.planTaskId, candidate]));
    return task.dependsOn.every((dependency) => {
      const candidate = byPlanId.get(dependency);
      return candidate?.status === 'succeeded' && !this.inflight.has(candidate.id);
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

  private finishRun(runId: string): void {
    const run = this.options.store.getRun(runId);
    if (!run || run.status !== 'executing') return;
    const tasks = this.options.store.listRunTasks(runId);
    const failed = tasks.filter((task) => task.status === 'failed');
    const blocked = tasks.filter((task) => task.status === 'blocked');
    const allSucceeded = tasks.every((task) => task.status === 'succeeded');

    if (allSucceeded) {
      const gate = this.completionGate.evaluate(runId);
      if (gate.passed) {
        const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
          fromStatus: 'executing',
        });
        if (!updated) return;
        this.options.store.appendEvent({
          runId,
          type: 'run.execution_completed',
          payload: { taskCount: tasks.length },
        });
        return;
      }
      const error = `Completion blocked: ${gate.issues.join('; ')}`;
      const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
        error,
        fromStatus: 'executing',
      });
      if (!updated) return;
      this.options.store.appendEvent({
        runId,
        type: 'run.completion_blocked',
        payload: {
          issues: gate.issues,
          requiredChanges: gate.requiredChanges,
        },
      });
      return;
    }

    const error =
      failed.length > 0 || blocked.length > 0
        ? `Execution paused with ${failed.length} failed and ${blocked.length} blocked task(s)`
        : 'Execution paused because no runnable tasks remain';
    const updated = this.options.store.setRunStatus(runId, 'waiting_for_user', {
      error,
      fromStatus: 'executing',
    });
    if (!updated) return;
    this.options.store.appendEvent({
      runId,
      type: 'run.execution_paused',
      payload: {
        failed: failed.map((task) => task.planTaskId),
        blocked: blocked.map((task) => task.planTaskId),
        error,
      },
    });
  }
}
