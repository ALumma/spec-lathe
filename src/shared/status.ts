export const RUN_STATUSES = [
  'draft',
  'planning',
  'awaiting_answers',
  'plan_review',
  'approved',
  'executing',
  'waiting_for_user',
  'stopped',
  'completed',
  'failed',
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'planning',
  'awaiting_answers',
  'plan_review',
  'approved',
  'executing',
  'waiting_for_user',
];

export const AGENT_STATUSES = [
  'idle',
  'running',
  'waiting',
  'blocked',
  'completed',
  'failed',
  'retired',
] as const;

export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const TASK_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'blocked'] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export function isActiveRunStatus(status: RunStatus): boolean {
  return ACTIVE_RUN_STATUSES.includes(status);
}

export const WORKTREE_CLEANUP_RUN_STATUSES: readonly RunStatus[] = [
  'waiting_for_user',
  'stopped',
  'completed',
  'failed',
];

export function isWorktreeCleanupAllowedForRunStatus(status: RunStatus): boolean {
  return WORKTREE_CLEANUP_RUN_STATUSES.includes(status);
}

export function isWorktreeCleanupEligibleTaskStatus(status: TaskStatus): boolean {
  return status === 'failed' || status === 'blocked';
}

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  draft: 'Draft',
  planning: 'Planning',
  awaiting_answers: 'Awaiting answers',
  plan_review: 'Plan review',
  approved: 'Approved',
  executing: 'Executing',
  waiting_for_user: 'Waiting for you',
  stopped: 'Stopped',
  completed: 'Completed',
  failed: 'Failed',
};

export const AGENT_STATUS_LABELS: Record<AgentStatus, string> = {
  idle: 'Idle',
  running: 'Working',
  waiting: 'Waiting',
  blocked: 'Blocked',
  completed: 'Done',
  failed: 'Failed',
  retired: 'Retired',
};
