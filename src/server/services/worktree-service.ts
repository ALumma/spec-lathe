import { posix } from 'node:path';
import { isWorktreeCleanupEligibleTaskStatus } from '../../shared/status';
import type { RunTask, RunWorktree, RunWorkspace } from '../../shared/types';
import { AppError, notFound, unprocessable } from '../errors';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';

export interface WorktreeServiceOptions {
  store: Store;
  vm: VmCommandExecutor;
  workspaceRoot: string;
}

export interface TaskWorktreeCleanupResult {
  branch: string;
  path: string;
  removed: boolean;
  alreadyRemoved: boolean;
}

export interface TaskWorktreeCleaner {
  cleanupTaskWorktree(
    runId: string,
    taskId: string,
    mergeCommit?: string,
  ): Promise<TaskWorktreeCleanupResult>;
}

export interface PreservedTaskWorktreeCleaner {
  cleanupPreservedTaskWorktree(
    runId: string,
    taskId: string,
    confirmationId: string,
  ): Promise<TaskWorktreeCleanupResult>;
}

const WORKTREE_CREATE_TIMEOUT_MS = 2 * 60_000;
const WORKTREE_CLEANUP_TIMEOUT_MS = 60_000;
const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/i;

function runKey(runId: string): string {
  return runId.replaceAll('-', '').slice(0, 12);
}

function taskSlug(planTaskId: string): string {
  const slug = planTaskId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '');
  return slug || 'task';
}

function taskKey(task: Pick<RunTask, 'id' | 'planTaskId'>): string {
  return `${taskSlug(task.planTaskId)}-${task.id.slice(0, 8)}`;
}

export function integrationBranchName(runId: string): string {
  return `spec-lathe/run-${runKey(runId)}/integration`;
}

export function taskBranchName(runId: string, task: Pick<RunTask, 'id' | 'planTaskId'>): string {
  return `spec-lathe/run-${runKey(runId)}/task-${taskKey(task)}`;
}

export function integrationWorktreePath(workspaceRoot: string, runId: string): string {
  return posix.join(workspaceRoot, 'runs', runId, 'integration');
}

export function taskWorktreePath(
  workspaceRoot: string,
  runId: string,
  task: Pick<RunTask, 'id' | 'planTaskId'>,
): string {
  return posix.join(workspaceRoot, 'runs', runId, 'tasks', taskKey(task));
}

type ReadyRunWorkspace = RunWorkspace & { baseCommit: string };

interface MaterializeInput {
  runId: string;
  runWorkspaceId: string;
  taskId: string | null;
  planTaskId: string | null;
  kind: 'integration' | 'task';
  branch: string;
  path: string;
  baseCommit: string;
}

/**
 * Creates isolated Git worktrees for a run and its tasks. The deterministic
 * orchestrator owns these worktrees; this service deliberately exposes no
 * force-push, rebase, reset, or branch-deletion operations.
 */
export class WorktreeService implements TaskWorktreeCleaner, PreservedTaskWorktreeCleaner {
  constructor(private readonly options: WorktreeServiceOptions) {}

  async ensureIntegrationWorktree(runId: string): Promise<RunWorktree> {
    const workspace = this.requireWorkspace(runId);
    const branch = integrationBranchName(runId);
    const path = integrationWorktreePath(this.options.workspaceRoot, runId);
    const existing = this.options.store.getRunWorktree(runId, branch);
    if (existing?.status === 'ready') return existing;

    return this.materialize({
      runId,
      runWorkspaceId: workspace.id,
      taskId: null,
      planTaskId: null,
      kind: 'integration',
      branch,
      path,
      baseCommit: workspace.baseCommit,
    });
  }

  async createTaskWorktree(runId: string, taskId: string): Promise<RunWorktree> {
    const task = this.options.store.getTask(taskId);
    if (!task || task.runId !== runId) {
      throw notFound('TASK_NOT_FOUND', `Task ${taskId} was not found in run ${runId}`);
    }

    const branch = taskBranchName(runId, task);
    const path = taskWorktreePath(this.options.workspaceRoot, runId, task);
    const existing = this.options.store.getRunWorktree(runId, branch);
    // A ready task worktree is reused as-is. Its base commit is the
    // integration head at first creation, not a moving target; tasks are not
    // rebased when the integration branch advances.
    if (existing?.status === 'ready') return existing;

    const integration = await this.ensureIntegrationWorktree(runId);
    let baseCommit = task.baseCommit;
    if (!baseCommit) {
      try {
        baseCommit = await this.resolveHead(integration.path);
      } catch (error) {
        if (error instanceof AppError && error.code === 'WORKTREE_BASE_UNAVAILABLE') {
          // The integration row can be ready while its directory was removed
          // out of band. Invalidate it so the next attempt can recreate it.
          this.options.store.markRunWorktreeError(runId, integration.branch);
        }
        throw error;
      }
    }

    return this.materialize({
      runId,
      runWorkspaceId: integration.runWorkspaceId,
      taskId: task.id,
      planTaskId: task.planTaskId,
      kind: 'task',
      branch,
      path,
      baseCommit,
    });
  }

  /**
   * Removes a merged task worktree and deletes its local task branch after
   * evidence capture. It refuses dirty worktrees and branches that are not
   * ancestors of the integration branch, and never touches integration/base
   * branches or remote refs.
   */
  async cleanupTaskWorktree(
    runId: string,
    taskId: string,
    mergeCommit?: string,
  ): Promise<TaskWorktreeCleanupResult> {
    const task = this.options.store.getTask(taskId);
    if (!task || task.runId !== runId) {
      throw notFound('TASK_NOT_FOUND', `Task ${taskId} was not found in run ${runId}`);
    }
    const branch = taskBranchName(runId, task);
    const integrationBranch = integrationBranchName(runId);
    if (branch === integrationBranch) {
      throw unprocessable(
        'WORKTREE_CLEANUP_FORBIDDEN',
        'The integration branch cannot be removed by task cleanup',
      );
    }
    const existing = this.options.store.getRunWorktree(runId, branch);
    if (!existing || existing.status === 'removed') {
      return {
        branch,
        path: existing?.path ?? taskWorktreePath(this.options.workspaceRoot, runId, task),
        removed: false,
        alreadyRemoved: true,
      };
    }

    const workspace = this.requireWorkspace(runId);
    const integration = this.options.store.getRunWorktree(runId, integrationBranch);
    if (integration?.status !== 'ready') {
      throw new AppError(
        409,
        'WORKTREE_NOT_READY',
        `Run ${runId} needs a ready integration worktree before cleaning up a task worktree`,
      );
    }

    const script = [
      'set -e',
      `repo=${shellQuote(workspace.vmWorkspacePath)}`,
      `integration=${shellQuote(integration.path)}`,
      `worktree_path=${shellQuote(existing.path)}`,
      `branch=${shellQuote(branch)}`,
      'if [ -d "$worktree_path" ]; then',
      '  if [ -n "$(git -C "$worktree_path" status --porcelain)" ]; then',
      '    echo WORKTREE_DIRTY',
      '    exit 4',
      '  fi',
      'fi',
      'if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then',
      `  if ! git -C "$repo" merge-base --is-ancestor "refs/heads/$branch" ${shellQuote(
        `refs/heads/${integrationBranch}`,
      )}; then`,
      '    echo BRANCH_NOT_MERGED',
      '    exit 5',
      '  fi',
      'fi',
      'if [ -d "$worktree_path" ]; then',
      '  git -C "$repo" worktree remove "$worktree_path"',
      'fi',
      'if git -C "$integration" show-ref --verify --quiet "refs/heads/$branch"; then',
      '  git -C "$integration" branch -d "$branch"',
      'fi',
      'echo TASK_WORKTREE_REMOVED',
    ].join('\n');

    const result = await this.options.vm.run(script, {
      timeoutMs: WORKTREE_CLEANUP_TIMEOUT_MS,
    });
    if (result.exitCode === 4 || result.stdout.includes('WORKTREE_DIRTY')) {
      throw new AppError(
        409,
        'TASK_WORKTREE_DIRTY',
        `Task worktree ${existing.path} has uncommitted changes and was preserved`,
        { branch, path: existing.path },
      );
    }
    if (result.exitCode === 5 || result.stdout.includes('BRANCH_NOT_MERGED')) {
      throw new AppError(
        409,
        'TASK_BRANCH_NOT_MERGED',
        `Task branch ${branch} is not merged into ${integrationBranch} and was preserved`,
        { branch, path: existing.path },
      );
    }
    if (result.exitCode !== 0 || !result.stdout.includes('TASK_WORKTREE_REMOVED')) {
      const message =
        result.stderr.trim() || `Task worktree cleanup failed with exit code ${result.exitCode}`;
      throw new AppError(502, 'TASK_WORKTREE_CLEANUP_FAILED', message, {
        branch,
        path: existing.path,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    this.options.store.markRunWorktreeRemoved(runId, branch);
    this.options.store.appendEvent({
      runId,
      taskId: task.id,
      type: 'run.task.worktree_removed',
      payload: {
        branch,
        path: existing.path,
        mergeCommit: mergeCommit ?? null,
      },
    });
    return { branch, path: existing.path, removed: true, alreadyRemoved: false };
  }

  /**
   * Explicitly confirmed cleanup of a preserved failed/blocked task worktree.
   * Unlike merged-task cleanup this may discard uncommitted changes and delete
   * an unmerged local task branch, because the user has confirmed the
   * destructive action. Remote refs, the integration branch, and the base
   * branch are never touched.
   */
  async cleanupPreservedTaskWorktree(
    runId: string,
    taskId: string,
    confirmationId: string,
  ): Promise<TaskWorktreeCleanupResult> {
    const task = this.options.store.getTask(taskId);
    if (!task || task.runId !== runId) {
      throw notFound('TASK_NOT_FOUND', `Task ${taskId} was not found in run ${runId}`);
    }
    if (task.status === 'queued' || task.status === 'running') {
      throw new AppError(
        409,
        'TASK_WORKTREE_ACTIVE',
        `Task ${task.planTaskId} is still active and its worktree cannot be removed`,
      );
    }
    if (!isWorktreeCleanupEligibleTaskStatus(task.status)) {
      throw new AppError(
        409,
        'TASK_WORKTREE_NOT_ELIGIBLE',
        `Task ${task.planTaskId} is ${task.status}; only failed or blocked preserved worktrees can be force-cleaned`,
        { status: task.status },
      );
    }

    const branch = taskBranchName(runId, task);
    const integrationBranch = integrationBranchName(runId);
    if (branch === integrationBranch) {
      throw unprocessable(
        'WORKTREE_CLEANUP_FORBIDDEN',
        'The integration branch cannot be removed by task cleanup',
      );
    }
    const existing = this.options.store.getRunWorktree(runId, branch);
    if (!existing || existing.status === 'removed') {
      return {
        branch,
        path: existing?.path ?? taskWorktreePath(this.options.workspaceRoot, runId, task),
        removed: false,
        alreadyRemoved: true,
      };
    }

    const workspace = this.options.store.getRunWorkspace(runId);
    const baseBranch = workspace?.baseBranch ?? '';
    if (!workspace || workspace.cloneStatus !== 'ready') {
      throw new AppError(
        409,
        'RUN_WORKSPACE_NOT_READY',
        `Run ${runId} needs a ready repository workspace before a preserved worktree can be removed`,
      );
    }
    if (branch === baseBranch) {
      throw unprocessable(
        'WORKTREE_CLEANUP_FORBIDDEN',
        'The base branch cannot be removed by task cleanup',
      );
    }

    const script = [
      'set -e',
      `repo=${shellQuote(workspace.vmWorkspacePath)}`,
      `worktree_path=${shellQuote(existing.path)}`,
      `branch=${shellQuote(branch)}`,
      `integration_branch=${shellQuote(integrationBranch)}`,
      `base_branch=${shellQuote(baseBranch)}`,
      'if [ "$branch" = "$integration_branch" ] || [ "$branch" = "$base_branch" ]; then',
      '  echo WORKTREE_CLEANUP_FORBIDDEN',
      '  exit 6',
      'fi',
      'if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then',
      '  if [ -d "$worktree_path" ]; then',
      '    git -C "$repo" worktree remove --force "$worktree_path"',
      '  fi',
      '  git -C "$repo" branch -D "$branch"',
      'else',
      '  if [ -d "$worktree_path" ]; then',
      '    git -C "$repo" worktree remove --force "$worktree_path"',
      '  fi',
      'fi',
      'git -C "$repo" worktree prune',
      'echo PRESERVED_WORKTREE_REMOVED',
    ].join('\n');

    const result = await this.options.vm.run(script, {
      timeoutMs: WORKTREE_CLEANUP_TIMEOUT_MS,
    });
    if (result.exitCode === 6 || result.stdout.includes('WORKTREE_CLEANUP_FORBIDDEN')) {
      throw unprocessable(
        'WORKTREE_CLEANUP_FORBIDDEN',
        'Integration and base branches cannot be removed by preserved task cleanup',
      );
    }
    if (result.exitCode !== 0 || !result.stdout.includes('PRESERVED_WORKTREE_REMOVED')) {
      const message =
        result.stderr.trim() ||
        `Preserved worktree cleanup failed with exit code ${result.exitCode}`;
      throw new AppError(502, 'PRESERVED_WORKTREE_CLEANUP_FAILED', message, {
        branch,
        path: existing.path,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    this.options.store.markRunWorktreeRemoved(runId, branch);
    const attemptId = this.options.store.listTaskAttempts(task.id).at(-1)?.id ?? null;
    this.options.store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: attemptId,
      kind: 'worktree_cleanup',
      summary: `Removed preserved task worktree ${existing.path} and local branch ${branch}`,
      payload: {
        branch,
        path: existing.path,
        manual: true,
        confirmationId,
      },
    });
    this.options.store.appendEvent({
      runId,
      taskId: task.id,
      type: 'run.task.worktree_removed',
      payload: {
        branch,
        path: existing.path,
        mergeCommit: null,
        manual: true,
        confirmationId,
      },
    });
    return { branch, path: existing.path, removed: true, alreadyRemoved: false };
  }

  private requireWorkspace(runId: string): ReadyRunWorkspace {
    const workspace = this.options.store.getRunWorkspace(runId);
    if (!workspace || workspace.cloneStatus !== 'ready' || !workspace.baseCommit) {
      throw unprocessable(
        'RUN_WORKSPACE_NOT_READY',
        `Run ${runId} needs a ready repository workspace before a worktree can be created`,
      );
    }
    return workspace as ReadyRunWorkspace;
  }

  private async resolveHead(path: string): Promise<string> {
    const result = await this.options.vm.run(`git -C ${shellQuote(path)} rev-parse HEAD`, {
      timeoutMs: WORKTREE_CREATE_TIMEOUT_MS,
    });
    const head = result.stdout.trim();
    if (result.exitCode !== 0 || !COMMIT_PATTERN.test(head)) {
      throw new AppError(
        502,
        'WORKTREE_BASE_UNAVAILABLE',
        `Could not resolve the integration HEAD for task worktree creation`,
        {
          path,
          exitCode: result.exitCode,
          stderr: result.stderr,
        },
      );
    }
    return head;
  }

  private async materialize(input: MaterializeInput): Promise<RunWorktree> {
    const workspace = this.requireWorkspace(input.runId);
    this.options.store.upsertRunWorktree({
      runId: input.runId,
      runWorkspaceId: input.runWorkspaceId,
      taskId: input.taskId,
      branch: input.branch,
      path: input.path,
      baseCommit: input.baseCommit,
      status: 'creating',
    });
    this.appendEvent(input, 'run.worktree.started', { baseCommit: input.baseCommit });

    const script = [
      'set -e',
      `mkdir -p ${shellQuote(posix.dirname(input.path))}`,
      `if [ -d ${shellQuote(input.path)} ]; then`,
      `  if [ "$(git -C ${shellQuote(
        input.path,
      )} rev-parse --abbrev-ref HEAD 2>/dev/null)" = ${shellQuote(input.branch)} ] &&`,
      `     [ "$(cd ${shellQuote(input.path)} && pwd -P)" = "$(git -C ${shellQuote(
        input.path,
      )} rev-parse --show-toplevel 2>/dev/null)" ] &&`,
      `     [ "$(git -C ${shellQuote(
        input.path,
      )} rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$(git -C ${shellQuote(
        workspace.vmWorkspacePath,
      )} rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; then`,
      '    echo WORKTREE_ADOPTED',
      `    echo WORKTREE_HEAD=$(git -C ${shellQuote(input.path)} rev-parse HEAD)`,
      '    exit 0',
      '  fi',
      '  echo WORKTREE_EXISTS',
      '  exit 3',
      'fi',
      `if [ -e ${shellQuote(input.path)} ]; then echo WORKTREE_EXISTS; exit 3; fi`,
      `if git -C ${shellQuote(workspace.vmWorkspacePath)} show-ref --verify --quiet ${shellQuote(
        `refs/heads/${input.branch}`,
      )}; then`,
      `  git -C ${shellQuote(workspace.vmWorkspacePath)} worktree add ${shellQuote(
        input.path,
      )} ${shellQuote(input.branch)}`,
      'else',
      `  git -C ${shellQuote(workspace.vmWorkspacePath)} worktree add -b ${shellQuote(
        input.branch,
      )} ${shellQuote(input.path)} ${shellQuote(input.baseCommit)}`,
      'fi',
      `echo WORKTREE_HEAD=$(git -C ${shellQuote(input.path)} rev-parse HEAD)`,
    ].join('\n');

    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await this.options.vm.run(script, { timeoutMs: WORKTREE_CREATE_TIMEOUT_MS });
    } catch (error) {
      const message = errorMessage(error);
      this.recordFailure(input, message);
      throw error;
    }

    if (result.exitCode === 3 || result.stdout.includes('WORKTREE_EXISTS')) {
      const message = `Worktree path already exists at ${input.path}; inspect or remove it manually before retrying`;
      this.recordFailure(input, message, result);
      throw new AppError(409, 'WORKTREE_EXISTS', message, { path: input.path });
    }

    const head = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('WORKTREE_HEAD='))
      .map((line) => line.slice('WORKTREE_HEAD='.length))
      .at(-1);

    if (result.exitCode !== 0 || !head || !COMMIT_PATTERN.test(head)) {
      const message =
        result.stderr.trim() ||
        `git worktree add failed with exit code ${result.exitCode} or returned no commit`;
      this.recordFailure(input, message, result);
      throw new AppError(502, 'WORKTREE_CREATE_FAILED', message, {
        branch: input.branch,
        path: input.path,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    const adopted = result.stdout.includes('WORKTREE_ADOPTED');
    const worktree = this.options.store.upsertRunWorktree({
      runId: input.runId,
      runWorkspaceId: input.runWorkspaceId,
      taskId: input.taskId,
      branch: input.branch,
      path: input.path,
      baseCommit: input.baseCommit,
      status: 'ready',
    });
    this.appendEvent(input, 'run.worktree.ready', {
      baseCommit: input.baseCommit,
      head,
      adopted,
    });
    return worktree;
  }

  private recordFailure(
    input: MaterializeInput,
    message: string,
    result?: { stdout: string; stderr: string; exitCode: number },
  ): void {
    this.options.store.upsertRunWorktree({
      runId: input.runId,
      runWorkspaceId: input.runWorkspaceId,
      taskId: input.taskId,
      branch: input.branch,
      path: input.path,
      baseCommit: input.baseCommit,
      status: 'error',
    });
    this.appendEvent(input, 'run.worktree.failed', {
      error: message,
      exitCode: result?.exitCode ?? null,
      stderr: result?.stderr ?? null,
    });
  }

  private appendEvent(input: MaterializeInput, type: string, payload: Record<string, unknown>) {
    this.options.store.appendEvent({
      runId: input.runId,
      type,
      taskId: input.taskId,
      payload: {
        kind: input.kind,
        planTaskId: input.planTaskId,
        branch: input.branch,
        path: input.path,
        ...payload,
      },
    });
  }
}
