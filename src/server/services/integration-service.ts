import type { RunTask, RunWorktree } from '../../shared/types';
import { AppError, conflict, notFound } from '../errors';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';
import { integrationBranchName, taskBranchName } from './worktree-service';

export interface IntegrationServiceOptions {
  store: Store;
  vm: VmCommandExecutor;
}

export interface IntegrationResult {
  taskId: string;
  taskBranch: string;
  integrationBranch: string;
  mergeCommit: string;
  merged: boolean;
  alreadyIntegrated: boolean;
}

export interface TaskIntegrator {
  integrateTask(runId: string, taskId: string): Promise<IntegrationResult>;
}

const MERGE_TIMEOUT_MS = 2 * 60_000;
const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/i;

/**
 * Merges successful task branches into the run integration worktree.
 * Merges are serialized per run, never pushed, and are idempotent when a
 * task branch is already an ancestor of the integration head.
 */
export class IntegrationService implements TaskIntegrator {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly options: IntegrationServiceOptions) {}

  integrateTask(runId: string, taskId: string): Promise<IntegrationResult> {
    const previous = this.queues.get(runId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.integrateTaskNow(runId, taskId));
    this.queues.set(runId, next);
    return next.finally(() => {
      if (this.queues.get(runId) === next) this.queues.delete(runId);
    });
  }

  private async integrateTaskNow(runId: string, taskId: string): Promise<IntegrationResult> {
    const task = this.options.store.getTask(taskId);
    if (!task || task.runId !== runId) {
      throw notFound('TASK_NOT_FOUND', `Task ${taskId} was not found in run ${runId}`);
    }
    if (task.status !== 'succeeded') {
      throw conflict(
        'TASK_NOT_SUCCEEDED',
        `Task ${task.planTaskId} cannot be integrated from status ${task.status}`,
      );
    }

    const integrationBranch = integrationBranchName(runId);
    const taskBranch = taskBranchName(runId, task);
    const integration = this.options.store.getRunWorktree(runId, integrationBranch);
    const taskWorktree = this.options.store.getRunWorktree(runId, taskBranch);
    if (integration?.status !== 'ready' || taskWorktree?.status !== 'ready') {
      const message = `Task ${task.planTaskId} and the run integration worktree must both be ready before merging`;
      this.recordFailure(task, taskBranch, integrationBranch, message, false);
      throw new AppError(409, 'WORKTREE_NOT_READY', message);
    }

    try {
      await this.assertTaskWorktreeClean(taskWorktree);
    } catch (error) {
      if (error instanceof AppError) {
        this.recordFailure(task, taskBranch, integrationBranch, error.message, false);
      }
      throw error;
    }

    const message = `Merge task ${task.planTaskId}: ${task.title}`;
    const script = [
      'set -e',
      `cd ${shellQuote(integration.path)}`,
      `if git merge-base --is-ancestor ${shellQuote(taskBranch)} HEAD; then`,
      '  echo ALREADY_INTEGRATED',
      '  echo MERGE_HEAD=$(git rev-parse HEAD)',
      '  exit 0',
      'fi',
      `if git -c user.name=${shellQuote('Spec Lathe')} -c user.email=${shellQuote(
        'spec-lathe@localhost',
      )} merge --no-ff -m ${shellQuote(message)} ${shellQuote(taskBranch)}; then`,
      '  echo MERGE_HEAD=$(git rev-parse HEAD)',
      '  exit 0',
      'fi',
      'git merge --abort >/dev/null 2>&1 || true',
      'echo MERGE_FAILED',
      'exit 9',
    ].join('\n');

    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await this.options.vm.run(script, { timeoutMs: MERGE_TIMEOUT_MS });
    } catch (error) {
      const failure = errorMessage(error);
      this.recordFailure(task, taskBranch, integrationBranch, failure, false);
      throw new AppError(502, 'TASK_MERGE_FAILED', failure, {
        taskBranch,
        integrationBranch,
      });
    }

    if (result.exitCode === 9) {
      const conflictDetected = /CONFLICT/i.test(result.stderr) || /CONFLICT/i.test(result.stdout);
      const failure = result.stderr.trim() || result.stdout.trim() || 'git merge failed';
      this.recordFailure(task, taskBranch, integrationBranch, failure, conflictDetected);
      if (conflictDetected) {
        throw new AppError(
          409,
          'TASK_MERGE_CONFLICT',
          `Task ${task.planTaskId} could not be merged into the integration branch`,
          { taskBranch, integrationBranch, stderr: result.stderr },
        );
      }
      throw new AppError(502, 'TASK_MERGE_FAILED', failure, {
        taskBranch,
        integrationBranch,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    const mergeCommit = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('MERGE_HEAD='))
      .map((line) => line.slice('MERGE_HEAD='.length))
      .at(-1);

    if (result.exitCode !== 0 || !mergeCommit || !COMMIT_PATTERN.test(mergeCommit)) {
      const failure =
        result.stderr.trim() ||
        `git merge failed with exit code ${result.exitCode} or returned no merge commit`;
      this.recordFailure(task, taskBranch, integrationBranch, failure, false);
      throw new AppError(502, 'TASK_MERGE_FAILED', failure, {
        taskBranch,
        integrationBranch,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    const alreadyIntegrated = result.stdout.includes('ALREADY_INTEGRATED');
    const outcome: IntegrationResult = {
      taskId: task.id,
      taskBranch,
      integrationBranch,
      mergeCommit,
      merged: !alreadyIntegrated,
      alreadyIntegrated,
    };

    this.options.store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: this.latestAttemptId(task.id),
      kind: 'merge',
      summary: alreadyIntegrated
        ? `Branch ${taskBranch} was already merged at ${mergeCommit}`
        : `Merged ${taskBranch} into ${integrationBranch} at ${mergeCommit}`,
      payload: outcome,
    });
    this.options.store.appendEvent({
      runId,
      taskId: task.id,
      type: 'run.task.integrated',
      payload: outcome,
    });

    return outcome;
  }

  private async assertTaskWorktreeClean(taskWorktree: RunWorktree): Promise<void> {
    const result = await this.options.vm.run(
      `cd ${shellQuote(taskWorktree.path)} && git status --porcelain`,
      { timeoutMs: MERGE_TIMEOUT_MS },
    );
    if (result.exitCode !== 0) {
      throw new AppError(
        409,
        'WORKTREE_NOT_READY',
        `Task worktree ${taskWorktree.path} is not available`,
        { stderr: result.stderr },
      );
    }
    if (result.stdout.trim() !== '') {
      throw new AppError(
        409,
        'TASK_WORKTREE_DIRTY',
        `Task worktree ${taskWorktree.path} has uncommitted changes`,
        { status: result.stdout },
      );
    }
  }

  private latestAttemptId(taskId: string): number | null {
    const attempts = this.options.store.listTaskAttempts(taskId);
    return attempts.at(-1)?.id ?? null;
  }

  private recordFailure(
    task: RunTask,
    taskBranch: string,
    integrationBranch: string,
    error: string,
    conflictDetected: boolean,
  ): void {
    this.options.store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: this.latestAttemptId(task.id),
      kind: 'merge_error',
      summary: error,
      payload: { taskBranch, integrationBranch, error, conflict: conflictDetected },
    });
    this.options.store.appendEvent({
      runId: task.runId,
      taskId: task.id,
      type: 'run.task.integration_failed',
      payload: { taskBranch, integrationBranch, error, conflict: conflictDetected },
    });
  }
}
