import {
  isWorktreeCleanupAllowedForRunStatus,
  isWorktreeCleanupEligibleTaskStatus,
  type RunStatus,
  type TaskStatus,
} from '../../shared/status';
import type { RunConfirmation, RunTask, RunWorktree } from '../../shared/types';
import { StatusBadge } from './StatusBadge';

interface PreservedWorktreesPanelProps {
  runStatus: RunStatus;
  worktrees: RunWorktree[];
  tasks: RunTask[];
  confirmations: RunConfirmation[];
  busy: string | null;
  onRequestCleanup: (worktreeId: string) => Promise<void> | void;
  onConfirmCleanup: (confirmationId: string) => Promise<void> | void;
  onCancelCleanup: (confirmationId: string) => Promise<void> | void;
}

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  blocked: 'Blocked',
};

export function PreservedWorktreesPanel({
  runStatus,
  worktrees,
  tasks,
  confirmations,
  busy,
  onRequestCleanup,
  onConfirmCleanup,
  onCancelCleanup,
}: PreservedWorktreesPanelProps) {
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const cleanupAllowed = isWorktreeCleanupAllowedForRunStatus(runStatus);
  const preserved = worktrees.filter((worktree) => {
    if (!worktree.taskId || worktree.status === 'removed') return false;
    const task = tasksById.get(worktree.taskId);
    return Boolean(task && isWorktreeCleanupEligibleTaskStatus(task.status));
  });
  if (preserved.length === 0) return null;

  return (
    <section className="panel preserved-worktrees" aria-labelledby="preserved-worktrees-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Recovery</p>
          <h2 id="preserved-worktrees-title">Preserved worktrees</h2>
        </div>
        <span className="count">{preserved.length}</span>
      </div>
      <p className="fine-print">
        Failed or blocked task worktrees are kept for inspection. Confirmed cleanup removes the task
        worktree and local task branch, including uncommitted changes. Remote branches,
        integration/base branches, and unintegrated succeeded worktrees are never removed.
      </p>
      {!cleanupAllowed ? (
        <p className="notice notice--info" role="status">
          Cleanup is blocked while the run is {runStatus}. Stop execution first; cleanup is
          available when the run is waiting for user action, stopped, completed, or failed.
        </p>
      ) : null}
      <ul className="observability-list preserved-worktrees__list">
        {preserved.map((worktree) => {
          const task = worktree.taskId ? tasksById.get(worktree.taskId) : undefined;
          const relatedConfirmations = confirmations.filter(
            (confirmation) =>
              confirmation.kind === 'worktree_cleanup' &&
              confirmation.payload.worktreeId === worktree.id,
          );
          const pending = relatedConfirmations.find((entry) => entry.status === 'pending') ?? null;
          const latest = relatedConfirmations.at(-1) ?? null;
          const failed = !pending && latest?.status === 'failed' ? latest : null;
          return (
            <li key={worktree.id}>
              <div className="task-board__title">
                <strong>
                  {task ? `${task.planTaskId}: ${task.title}` : `Task worktree ${worktree.branch}`}
                </strong>
                {task ? (
                  <StatusBadge status={task.status} label={TASK_STATUS_LABELS[task.status]} />
                ) : null}
              </div>
              <p className="muted">
                {worktree.branch} · {worktree.path} · worktree {worktree.status}
              </p>
              {failed ? (
                <p className="form-message form-message--error" role="alert">
                  Previous cleanup failed
                  {typeof failed.payload.error === 'string' ? `: ${failed.payload.error}` : '.'}
                </p>
              ) : null}
              {pending ? (
                <div className="preserved-worktrees__confirm">
                  <p className="notice notice--info">
                    Confirm destructive cleanup of `{worktree.branch}` at `{worktree.path}`. This
                    permanently discards uncommitted changes and the local task branch.
                  </p>
                  <div className="preserved-worktrees__actions">
                    <button
                      className="button button--danger"
                      type="button"
                      onClick={() => void onConfirmCleanup(pending.id)}
                      disabled={busy !== null || !cleanupAllowed}
                    >
                      {busy === 'confirm-cleanup' ? 'Removing…' : 'Confirm cleanup'}
                    </button>
                    <button
                      className="button"
                      type="button"
                      onClick={() => void onCancelCleanup(pending.id)}
                      disabled={busy !== null}
                    >
                      {busy === 'cancel-cleanup' ? 'Cancelling…' : 'Cancel'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="preserved-worktrees__actions">
                  <button
                    className="button"
                    type="button"
                    onClick={() => void onRequestCleanup(worktree.id)}
                    disabled={busy !== null || !cleanupAllowed}
                  >
                    {busy === 'request-cleanup' ? 'Requesting…' : 'Request cleanup'}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
