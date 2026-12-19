import { z } from 'zod';

export const idSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9._-]*$/, 'Use a stable identifier beginning with a letter');

export const requirementDispositionSchema = z.enum(['planned', 'existing', 'deferred']);
export const integrationPolicySchema = z.enum(['auto-merge', 'review']).default('auto-merge');

export const requirementSchema = z.object({
  id: idSchema,
  title: z.string().trim().min(1),
  source: z.string().trim().min(1),
  disposition: requirementDispositionSchema.default('planned'),
  note: z.string().trim().min(1).optional(),
});

export const planTaskSchema = z.object({
  id: idSchema,
  title: z.string().trim().min(1),
  description: z.string().trim().min(1),
  role: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/, 'Use a lowercase role identifier'),
  requirementIds: z.array(idSchema).min(1),
  dependsOn: z.array(idSchema).default([]),
  acceptanceCriteria: z.array(z.string().trim().min(1)).min(1),
  fileScopes: z.array(z.string().trim().min(1)).default([]),
});

export const blockingQuestionSchema = z.object({
  id: idSchema,
  question: z.string().trim().min(1),
  reason: z.string().trim().min(1).optional(),
  options: z.array(z.string().trim().min(1)).default([]),
});

export const planContentSchema = z.object({
  summary: z.string().trim().min(1),
  designMarkdown: z.string().trim().min(1),
  integrationPolicy: integrationPolicySchema,
  requirements: z.array(requirementSchema).min(1),
  tasks: z.array(planTaskSchema).min(1),
  assumptions: z.array(z.string().trim().min(1)).default([]),
  blockingQuestions: z.array(blockingQuestionSchema).default([]),
});

export const planSchema = planContentSchema.extend({
  version: z.number().int().positive(),
});

export type RequirementDisposition = z.infer<typeof requirementDispositionSchema>;
export type IntegrationPolicy = z.infer<typeof integrationPolicySchema>;
export type PlanRequirement = z.infer<typeof requirementSchema>;
export type PlanTask = z.infer<typeof planTaskSchema>;
export type PlanQuestion = z.infer<typeof blockingQuestionSchema>;
export type PlanContent = z.infer<typeof planContentSchema>;
export type Plan = z.infer<typeof planSchema>;

export interface PlanIssue {
  code: string;
  message: string;
  path?: string;
}

export interface PlanValidationResult {
  valid: boolean;
  plan?: PlanContent;
  issues: PlanIssue[];
}

export interface TraceabilityRow {
  requirement: PlanRequirement;
  tasks: PlanTask[];
  acceptanceCriteria: string[];
  mapped: boolean;
}

function issue(code: string, message: string, path?: string): PlanIssue {
  return path ? { code, message, path } : { code, message };
}

function duplicateIds<T extends { id: string }>(items: T[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) duplicates.add(item.id);
    seen.add(item.id);
  }
  return [...duplicates];
}

function findDependencyCycle(tasks: PlanTask[]): string[] | null {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    const current = state.get(id);
    if (current === 'visiting') {
      const cycleStart = stack.lastIndexOf(id);
      return [...stack.slice(cycleStart), id];
    }
    if (current === 'visited') return null;

    state.set(id, 'visiting');
    stack.push(id);

    const task = byId.get(id);
    if (task) {
      for (const dependency of task.dependsOn) {
        const cycle = visit(dependency);
        if (cycle) return cycle;
      }
    }

    stack.pop();
    state.set(id, 'visited');
    return null;
  };

  for (const task of tasks) {
    const cycle = visit(task.id);
    if (cycle) return cycle;
  }

  return null;
}

/**
 * Parses and semantically validates planner output.
 *
 * The plan is intentionally validated before it is stored. The planner is
 * allowed to ask for revisions, but it does not get to bypass traceability,
 * dependency, or role constraints.
 */
export function validatePlanContent(raw: unknown): PlanValidationResult {
  const parsed = planContentSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      valid: false,
      issues: parsed.error.issues.map((error) =>
        issue('SCHEMA_INVALID', error.message, error.path.map(String).join('.')),
      ),
    };
  }

  const plan = parsed.data;
  const issues: PlanIssue[] = [];

  for (const duplicate of duplicateIds(plan.requirements)) {
    issues.push(issue('DUPLICATE_REQUIREMENT_ID', `Duplicate requirement id: ${duplicate}`));
  }
  for (const duplicate of duplicateIds(plan.tasks)) {
    issues.push(issue('DUPLICATE_TASK_ID', `Duplicate task id: ${duplicate}`));
  }
  for (const duplicate of duplicateIds(plan.blockingQuestions)) {
    issues.push(issue('DUPLICATE_QUESTION_ID', `Duplicate blocking question id: ${duplicate}`));
  }

  const requirementIds = new Set(plan.requirements.map((requirement) => requirement.id));
  const taskIds = new Set(plan.tasks.map((task) => task.id));

  for (const requirement of plan.requirements) {
    if (requirement.disposition === 'deferred' && !requirement.note) {
      issues.push(
        issue(
          'DEFERRED_REQUIREMENT_NEEDS_NOTE',
          `Deferred requirement ${requirement.id} needs an explicit reason`,
          requirement.id,
        ),
      );
    }
  }

  const tasksByRequirement = new Map<string, PlanTask[]>();
  for (const task of plan.tasks) {
    for (const requirementId of task.requirementIds) {
      if (!requirementIds.has(requirementId)) {
        issues.push(
          issue(
            'UNKNOWN_REQUIREMENT_REFERENCE',
            `Task ${task.id} references unknown requirement ${requirementId}`,
            task.id,
          ),
        );
      }
      const list = tasksByRequirement.get(requirementId) ?? [];
      list.push(task);
      tasksByRequirement.set(requirementId, list);
    }

    if (new Set(task.dependsOn).size !== task.dependsOn.length) {
      issues.push(
        issue('DUPLICATE_DEPENDENCY', `Task ${task.id} lists a dependency more than once`, task.id),
      );
    }

    for (const dependencyId of task.dependsOn) {
      if (dependencyId === task.id) {
        issues.push(issue('SELF_DEPENDENCY', `Task ${task.id} depends on itself`, task.id));
      } else if (!taskIds.has(dependencyId)) {
        issues.push(
          issue(
            'UNKNOWN_DEPENDENCY',
            `Task ${task.id} references unknown dependency ${dependencyId}`,
            task.id,
          ),
        );
      }
    }
  }

  for (const requirement of plan.requirements) {
    const mappedTasks = tasksByRequirement.get(requirement.id) ?? [];
    if (requirement.disposition !== 'deferred' && mappedTasks.length === 0) {
      issues.push(
        issue(
          'REQUIREMENT_UNMAPPED',
          `Requirement ${requirement.id} is not mapped to any task`,
          requirement.id,
        ),
      );
    }
  }

  const cycle = findDependencyCycle(plan.tasks);
  if (cycle) {
    issues.push(
      issue('DEPENDENCY_CYCLE', `Task dependency cycle: ${cycle.join(' -> ')}`, cycle[0]),
    );
  }

  return {
    valid: issues.length === 0,
    plan: issues.length === 0 ? plan : undefined,
    issues,
  };
}

export function materializePlan(content: PlanContent, version: number): Plan {
  return planSchema.parse({ ...content, version });
}

export function buildTraceability(plan: Plan): TraceabilityRow[] {
  return plan.requirements.map((requirement) => {
    const tasks = plan.tasks.filter((task) => task.requirementIds.includes(requirement.id));
    const acceptanceCriteria = [...new Set(tasks.flatMap((task) => task.acceptanceCriteria))];
    return {
      requirement,
      tasks,
      acceptanceCriteria,
      mapped: tasks.length > 0,
    };
  });
}

export function planTaskIdsForRequirement(plan: Plan, requirementId: string): string[] {
  return plan.tasks
    .filter((task) => task.requirementIds.includes(requirementId))
    .map((task) => task.id);
}
