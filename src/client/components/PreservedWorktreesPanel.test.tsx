import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { RunConfirmation, RunTask, RunWorktree } from '../../shared/types';
import { PreservedWorktreesPanel } from './PreservedWorktreesPanel';

const task: RunTask = {
  id: 'task-1',
  runId: 'run-1',
  planVersion: 1,
  planTaskId: 'T-1',
  taskKind: 'plan',
  remediationRound: 0,
  supersedesTaskId: null,
  title: 'Implement recovery controls',
  description: 'Do the work.',
  role: 'worker',
  status: 'failed',
  assignedAgentId: 'agent-1',
  dependsOn: [],
  requirementIds: ['R-1'],
  acceptanceCriteria: ['Works'],
  fileScopes: ['src'],
  attemptCount: 1,
  maxAttempts: 3,
  branch: 'spec-lathe/run-1/task-t-1',
  worktreePath: '/vm/runs/run-1/tasks/t-1',
  baseCommit: 'a'.repeat(40),
  error: 'Failed',
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

const worktree: RunWorktree = {
  id: 'worktree-1',
  runId: 'run-1',
  runWorkspaceId: 'workspace-1',
  taskId: 'task-1',
  branch: 'spec-lathe/run-1/task-t-1',
  path: '/vm/runs/run-1/tasks/t-1',
  baseCommit: 'a'.repeat(40),
  status: 'ready',
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

function confirmation(overrides: Partial<RunConfirmation> = {}): RunConfirmation {
  return {
    id: 'confirmation-1',
    runId: 'run-1',
    kind: 'worktree_cleanup',
    status: 'pending',
    payload: {
      worktreeId: worktree.id,
      taskId: task.id,
      branch: worktree.branch,
      path: worktree.path,
    },
    createdAt: '2026-12-21T00:00:00.000Z',
    resolvedAt: null,
    ...overrides,
  };
}

describe('PreservedWorktreesPanel', () => {
  it('requests cleanup for a preserved failed worktree', async () => {
    const onRequestCleanup = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <PreservedWorktreesPanel
        runStatus="waiting_for_user"
        worktrees={[worktree]}
        tasks={[task]}
        confirmations={[]}
        busy={null}
        onRequestCleanup={onRequestCleanup}
        onConfirmCleanup={vi.fn()}
        onCancelCleanup={vi.fn()}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Preserved worktrees' })).toBeInTheDocument();
    expect(screen.getByText(/T-1: Implement recovery controls/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Request cleanup' }));

    expect(onRequestCleanup).toHaveBeenCalledWith(worktree.id);
  });

  it('shows the destructive confirmation and supports confirm and cancel', async () => {
    const onConfirmCleanup = vi.fn().mockResolvedValue(undefined);
    const onCancelCleanup = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <PreservedWorktreesPanel
        runStatus="waiting_for_user"
        worktrees={[worktree]}
        tasks={[task]}
        confirmations={[confirmation()]}
        busy={null}
        onRequestCleanup={vi.fn()}
        onConfirmCleanup={onConfirmCleanup}
        onCancelCleanup={onCancelCleanup}
      />,
    );

    expect(screen.getByText(/Confirm destructive cleanup/)).toHaveTextContent(worktree.branch);
    expect(screen.queryByRole('button', { name: 'Request cleanup' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm cleanup' }));
    expect(onConfirmCleanup).toHaveBeenCalledWith('confirmation-1');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancelCleanup).toHaveBeenCalledWith('confirmation-1');
  });

  it('shows a previous cleanup failure and allows a new request', async () => {
    render(
      <PreservedWorktreesPanel
        runStatus="waiting_for_user"
        worktrees={[worktree]}
        tasks={[task]}
        confirmations={[
          confirmation({
            id: 'confirmation-failed',
            status: 'failed',
            payload: {
              worktreeId: worktree.id,
              taskId: task.id,
              error: 'VM command failed',
            },
            resolvedAt: '2026-12-21T00:05:00.000Z',
          }),
        ]}
        busy={null}
        onRequestCleanup={vi.fn()}
        onConfirmCleanup={vi.fn()}
        onCancelCleanup={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('VM command failed');
    expect(screen.getByRole('button', { name: 'Request cleanup' })).toBeEnabled();
  });

  it('hides active, succeeded, and already removed worktrees', () => {
    const { container } = render(
      <PreservedWorktreesPanel
        runStatus="waiting_for_user"
        worktrees={[
          worktree,
          { ...worktree, id: 'worktree-2', taskId: 'task-2', status: 'removed' },
          { ...worktree, id: 'worktree-3', taskId: 'task-3' },
        ]}
        tasks={[
          { ...task, status: 'running' },
          { ...task, id: 'task-2', status: 'failed' },
          { ...task, id: 'task-3', planTaskId: 'T-3', status: 'succeeded' },
        ]}
        confirmations={[]}
        busy={null}
        onRequestCleanup={vi.fn()}
        onConfirmCleanup={vi.fn()}
        onCancelCleanup={vi.fn()}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('disables confirm cleanup and explains why while the run is executing', () => {
    render(
      <PreservedWorktreesPanel
        runStatus="executing"
        worktrees={[worktree]}
        tasks={[task]}
        confirmations={[confirmation()]}
        busy={null}
        onRequestCleanup={vi.fn()}
        onConfirmCleanup={vi.fn()}
        onCancelCleanup={vi.fn()}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(
      /Cleanup is blocked while the run is executing/,
    );
    expect(screen.getByRole('button', { name: 'Confirm cleanup' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });

  it('disables requesting cleanup while the run is executing', () => {
    render(
      <PreservedWorktreesPanel
        runStatus="executing"
        worktrees={[worktree]}
        tasks={[task]}
        confirmations={[]}
        busy={null}
        onRequestCleanup={vi.fn()}
        onConfirmCleanup={vi.fn()}
        onCancelCleanup={vi.fn()}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(/Cleanup is blocked/);
    expect(screen.getByRole('button', { name: 'Request cleanup' })).toBeDisabled();
  });
});
