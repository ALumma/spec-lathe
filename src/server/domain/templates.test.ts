import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../errors';
import { buildRoster, loadAgentTemplates, parseAgentTemplate } from './templates';

function templateMarkdown(options: {
  key: string;
  name: string;
  role: string;
  locked?: boolean;
  body?: string;
}): string {
  return `---
key: ${options.key}
name: ${options.name}
role: ${options.role}
description: Test template
locked: ${options.locked ?? false}
tools:
  - shell
permissions:
  - workspace.read
maxTurns: 30
---

${options.body ?? 'You are a test agent.'}
`;
}

describe('agent templates', () => {
  let agentsDir: string;
  let missingPlannerDir: string;
  let unlockedPlannerDir: string;

  beforeAll(async () => {
    agentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-agents-'));
    missingPlannerDir = await mkdtemp(join(tmpdir(), 'spec-lathe-no-planner-'));
    unlockedPlannerDir = await mkdtemp(join(tmpdir(), 'spec-lathe-unlocked-planner-'));

    await Promise.all([
      writeFile(
        join(agentsDir, 'planner.md'),
        templateMarkdown({ key: 'planner', name: 'Planner', role: 'planner', locked: true }),
      ),
      writeFile(
        join(agentsDir, 'worker.md'),
        templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
      ),
      writeFile(
        join(agentsDir, 'reviewer.md'),
        templateMarkdown({ key: 'reviewer', name: 'Reviewer', role: 'reviewer' }),
      ),
      writeFile(
        join(agentsDir, 'tester.md'),
        templateMarkdown({ key: 'tester', name: 'Tester', role: 'tester' }),
      ),
      writeFile(
        join(missingPlannerDir, 'worker.md'),
        templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
      ),
      writeFile(
        join(unlockedPlannerDir, 'planner.md'),
        templateMarkdown({
          key: 'planner',
          name: 'Planner',
          role: 'planner',
          locked: false,
        }),
      ),
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      rm(agentsDir, { recursive: true, force: true }),
      rm(missingPlannerDir, { recursive: true, force: true }),
      rm(unlockedPlannerDir, { recursive: true, force: true }),
    ]);
  });

  it('loads Markdown templates and validates the locked planner', async () => {
    const templates = await loadAgentTemplates(agentsDir);
    const planner = templates.find((template) => template.role === 'planner');

    expect(templates).toHaveLength(4);
    expect(planner?.locked).toBe(true);
    expect(planner?.hash).toHaveLength(64);
    expect(planner?.systemPrompt).toContain('test agent');
  });

  it('builds a deterministic roster with stable identity slots', async () => {
    const templates = await loadAgentTemplates(agentsDir);
    let next = 0;
    const roster = buildRoster(
      templates,
      { worker: 2, reviewer: 1, tester: 1 },
      { idFactory: () => `id-${++next}` },
    );

    expect(roster).toHaveLength(5);
    expect(roster.map((agent) => agent.displayName)).toEqual([
      'Planner',
      'Worker 1',
      'Worker 2',
      'Reviewer 1',
      'Tester 1',
    ]);
    expect(new Set(roster.map((agent) => agent.id)).size).toBe(5);
    expect(roster.every((agent) => agent.configHash.length === 64)).toBe(true);
  });

  it('enforces the eight-agent ceiling', async () => {
    const templates = await loadAgentTemplates(agentsDir);

    expect(() => buildRoster(templates, { worker: 8 })).toThrowError(/maximum is 8/);
  });

  it('keeps the planner count fixed at one', async () => {
    const templates = await loadAgentTemplates(agentsDir);

    expect(() => buildRoster(templates, { planner: 2, worker: 1 })).toThrowError(
      /exactly one instance/,
    );
  });

  it('rejects an unknown template key', async () => {
    const templates = await loadAgentTemplates(agentsDir);

    expect(() => buildRoster(templates, { wizard: 1 })).toThrowError(/Unknown agent template/);
  });

  it('requires exactly one locked planner template', async () => {
    await expect(loadAgentTemplates(missingPlannerDir)).rejects.toMatchObject({
      code: 'PLANNER_TEMPLATE_REQUIRED',
    });
    await expect(loadAgentTemplates(unlockedPlannerDir)).rejects.toMatchObject({
      code: 'PLANNER_MUST_BE_LOCKED',
    });
  });

  it('rejects a template without a prompt body', () => {
    expect(() =>
      parseAgentTemplate('---\nkey: empty\nname: Empty\nrole: worker\n---\n', '/tmp/empty.md'),
    ).toThrow(AppError);
  });
});
