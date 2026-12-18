import type { PlanContent, PlanIssue } from '../../shared/plan';
import type { RunAgentSnapshot } from './templates';

export function validatePlanAgainstRoster(
  plan: PlanContent,
  roster: Pick<RunAgentSnapshot, 'id' | 'role'>[],
): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const roles = new Set(roster.map((agent) => agent.role));

  if (!roles.has('reviewer')) {
    issues.push({
      code: 'NO_REVIEWER_AGENT',
      message: 'The configured roster has no reviewer; completion cannot be signed off',
    });
  }

  if (!plan.tasks.some((task) => task.role === 'reviewer')) {
    issues.push({
      code: 'NO_REVIEWER_TASK',
      message: 'The plan must include at least one reviewer task for completion sign-off',
    });
  }

  for (const task of plan.tasks) {
    if (!roles.has(task.role)) {
      issues.push({
        code: 'TASK_ROLE_UNAVAILABLE',
        message: `Task ${task.id} needs role "${task.role}", but no configured agent has that role`,
        path: task.id,
      });
    }
  }

  return issues;
}
