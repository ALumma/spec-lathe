import { describe, expect, it } from 'vitest';
import {
  buildTraceability,
  materializePlan,
  validatePlanContent,
  type PlanContent,
} from '../../shared/plan';

function validPlan(): PlanContent {
  return {
    summary: 'Add a small but complete project intake flow.',
    designMarkdown: '# Design\n\nStore the PRD, validate it, and expose a traceable plan.',
    integrationPolicy: 'auto-merge',
    assumptions: [],
    blockingQuestions: [],
    requirements: [
      {
        id: 'R-1',
        title: 'The user can save a Markdown PRD',
        source: 'PRD §1',
        disposition: 'planned',
      },
      {
        id: 'R-2',
        title: 'The plan maps every requirement to work',
        source: 'PRD §2',
        disposition: 'planned',
      },
    ],
    tasks: [
      {
        id: 'T-1',
        title: 'Implement project intake',
        description: 'Add the project persistence and intake endpoint.',
        role: 'worker',
        requirementIds: ['R-1'],
        dependsOn: [],
        acceptanceCriteria: ['A saved project can be fetched by id'],
        fileScopes: ['src/server'],
      },
      {
        id: 'T-2',
        title: 'Review traceability',
        description: 'Inspect the plan matrix and verify every requirement is mapped.',
        role: 'reviewer',
        requirementIds: ['R-1', 'R-2'],
        dependsOn: ['T-1'],
        acceptanceCriteria: ['The traceability matrix has no unmapped planned requirement'],
        fileScopes: [],
      },
    ],
  };
}

describe('plan validation', () => {
  it('accepts a traceable, acyclic plan', () => {
    const result = validatePlanContent(validPlan());

    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.plan?.tasks).toHaveLength(2);
  });

  it('defaults the integration policy to auto-merge for older plan payloads', () => {
    const { integrationPolicy: _ignored, ...planWithoutPolicy } = validPlan();

    const result = validatePlanContent(planWithoutPolicy);

    expect(result.valid).toBe(true);
    expect(result.plan?.integrationPolicy).toBe('auto-merge');
  });

  it('defaults assumptions and blocking questions for older plan payloads', () => {
    const { assumptions: _assumptions, blockingQuestions: _questions, ...legacyPlan } = validPlan();

    const result = validatePlanContent(legacyPlan);

    expect(result.valid).toBe(true);
    expect(result.plan?.assumptions).toEqual([]);
    expect(result.plan?.blockingQuestions).toEqual([]);
  });

  it('rejects duplicate blocking question identifiers', () => {
    const plan = {
      ...validPlan(),
      blockingQuestions: [
        { id: 'Q-1', question: 'First question?', options: [] },
        { id: 'Q-1', question: 'Duplicate question?', options: [] },
      ],
    };

    const result = validatePlanContent(plan);

    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('DUPLICATE_QUESTION_ID');
  });

  it('accepts a review integration policy', () => {
    const plan = { ...validPlan(), integrationPolicy: 'review' as const };

    const result = validatePlanContent(plan);

    expect(result.valid).toBe(true);
    expect(result.plan?.integrationPolicy).toBe('review');
  });

  it('rejects an unknown integration policy', () => {
    const result = validatePlanContent({ ...validPlan(), integrationPolicy: 'force-merge' });

    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('SCHEMA_INVALID');
  });

  it('rejects a planned requirement with no task', () => {
    const plan = validPlan();
    plan.requirements.push({
      id: 'R-3',
      title: 'Something unplanned',
      source: 'PRD §3',
      disposition: 'planned',
    });

    const result = validatePlanContent(plan);

    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('REQUIREMENT_UNMAPPED');
  });

  it('rejects a task that references an unknown requirement', () => {
    const plan = validPlan();
    plan.tasks[0]!.requirementIds = ['R-404'];

    const result = validatePlanContent(plan);

    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('UNKNOWN_REQUIREMENT_REFERENCE');
  });

  it('rejects dependency cycles', () => {
    const plan = validPlan();
    plan.tasks[0]!.dependsOn = ['T-2'];

    const result = validatePlanContent(plan);

    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('DEPENDENCY_CYCLE');
  });

  it('rejects self dependencies', () => {
    const plan = validPlan();
    plan.tasks[0]!.dependsOn = ['T-1'];

    const result = validatePlanContent(plan);

    expect(result.issues.map((issue) => issue.code)).toContain('SELF_DEPENDENCY');
  });

  it('rejects duplicate identifiers', () => {
    const plan = validPlan();
    plan.tasks[1]!.id = 'T-1';

    const result = validatePlanContent(plan);

    expect(result.issues.map((issue) => issue.code)).toContain('DUPLICATE_TASK_ID');
  });

  it('requires a note when a requirement is deferred', () => {
    const plan = validPlan();
    plan.requirements.push({
      id: 'R-3',
      title: 'Future work',
      source: 'PRD §3',
      disposition: 'deferred',
    });

    const result = validatePlanContent(plan);

    expect(result.issues.map((issue) => issue.code)).toContain('DEFERRED_REQUIREMENT_NEEDS_NOTE');
  });

  it('allows a deferred requirement with an explicit reason', () => {
    const plan = validPlan();
    plan.requirements.push({
      id: 'R-3',
      title: 'Future work',
      source: 'PRD §3',
      disposition: 'deferred',
      note: 'Explicitly out of scope until the next phase',
    });

    const result = validatePlanContent(plan);

    expect(result.valid).toBe(true);
  });

  it('reports schema issues for malformed planner output', () => {
    const result = validatePlanContent({ summary: '', requirements: [], tasks: [] });

    expect(result.valid).toBe(false);
    expect(result.issues.every((issue) => issue.code === 'SCHEMA_INVALID')).toBe(true);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('materializes a versioned plan and builds traceability', () => {
    const result = validatePlanContent(validPlan());
    expect(result.plan).toBeDefined();

    const plan = materializePlan(result.plan!, 3);
    const traceability = buildTraceability(plan);

    expect(plan.version).toBe(3);
    expect(traceability).toHaveLength(2);
    expect(traceability[0]?.tasks.map((task) => task.id)).toEqual(['T-1', 'T-2']);
    expect(traceability[1]?.mapped).toBe(true);
  });
});
