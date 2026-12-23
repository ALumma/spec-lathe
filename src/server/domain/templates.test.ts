import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../errors';
import {
  buildRoster,
  createAgentTemplate,
  loadAgentTemplates,
  parseAgentTemplate,
  updateAgentTemplate,
} from './templates';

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
  let editingDir: string;
  let missingPlannerDir: string;
  let unlockedPlannerDir: string;

  beforeAll(async () => {
    agentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-agents-'));
    editingDir = await mkdtemp(join(tmpdir(), 'spec-lathe-editing-'));
    missingPlannerDir = await mkdtemp(join(tmpdir(), 'spec-lathe-no-planner-'));
    unlockedPlannerDir = await mkdtemp(join(tmpdir(), 'spec-lathe-unlocked-planner-'));

    await Promise.all([
      writeFile(
        join(editingDir, 'planner.md'),
        templateMarkdown({ key: 'planner', name: 'Planner', role: 'planner', locked: true }),
      ),
      writeFile(
        join(editingDir, 'worker.md'),
        templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
      ),
    ]);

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
      rm(editingDir, { recursive: true, force: true }),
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

  it('creates and updates configurable templates atomically on disk', async () => {
    const created = await createAgentTemplate(editingDir, {
      key: 'builder',
      name: 'Builder',
      role: 'builder',
      description: 'Builds bounded changes.',
      tools: ['repo_read', 'repo_write', 'repo_read'],
      permissions: ['workspace.read'],
      maxTurns: 35,
      systemPrompt: 'You are a careful builder.',
    });

    expect(created).toMatchObject({
      key: 'builder',
      name: 'Builder',
      role: 'builder',
      locked: false,
      tools: ['repo_read', 'repo_write'],
      permissions: ['workspace.read'],
      maxTurns: 35,
      systemPrompt: 'You are a careful builder.',
    });
    const raw = await readFile(join(editingDir, 'builder.md'), 'utf8');
    expect(raw).toContain('key: builder');
    expect(raw).toContain('You are a careful builder.');
    expect((await loadAgentTemplates(editingDir)).map((entry) => entry.key)).toContain('builder');

    const updated = await updateAgentTemplate(editingDir, 'builder', {
      name: 'Senior Builder',
      role: 'builder',
      description: 'Builds careful changes.',
      tools: ['repo_read'],
      permissions: ['workspace.read', 'workspace.write'],
      maxTurns: 45,
      systemPrompt: 'You are a senior builder.',
    });

    expect(updated.hash).not.toBe(created.hash);
    expect(updated).toMatchObject({
      key: 'builder',
      name: 'Senior Builder',
      description: 'Builds careful changes.',
      tools: ['repo_read'],
      permissions: ['workspace.read', 'workspace.write'],
      maxTurns: 45,
      systemPrompt: 'You are a senior builder.',
    });
    expect(await readFile(join(editingDir, 'builder.md'), 'utf8')).toContain(
      'You are a senior builder.',
    );
  });

  it('refuses to overwrite an existing template file whose filename differs from its key', async () => {
    const existingPath = join(editingDir, 'legacy-file.md');
    await writeFile(
      existingPath,
      templateMarkdown({ key: 'legacy', name: 'Legacy', role: 'worker' }),
    );
    try {
      await expect(
        createAgentTemplate(editingDir, {
          key: 'legacy-file',
          name: 'New Legacy',
          role: 'worker',
          description: '',
          tools: [],
          permissions: [],
          maxTurns: 40,
          systemPrompt: 'Replacement.',
        }),
      ).rejects.toMatchObject({ code: 'AGENT_TEMPLATE_EXISTS' });
      expect(await readFile(existingPath, 'utf8')).toContain('key: legacy');
    } finally {
      await rm(existingPath, { force: true });
    }
  });

  it('serializes concurrent creates so only one succeeds', async () => {
    const input = {
      key: 'concurrent-worker',
      name: 'Concurrent Worker',
      role: 'worker',
      description: 'Concurrent create test.',
      tools: ['repo_read'],
      permissions: [],
      maxTurns: 40,
      systemPrompt: 'Work concurrently.',
    };
    try {
      const results = await Promise.allSettled([
        createAgentTemplate(editingDir, input),
        createAgentTemplate(editingDir, input),
      ]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ code: 'AGENT_TEMPLATE_EXISTS' });
      const templates = await loadAgentTemplates(editingDir);
      expect(templates.filter((template) => template.key === 'concurrent-worker')).toHaveLength(1);
    } finally {
      await rm(join(editingDir, 'concurrent-worker.md'), { force: true });
    }
  });

  it('rejects duplicate keys, planner-role writes, locked templates, and missing updates', async () => {
    await expect(
      createAgentTemplate(editingDir, {
        key: 'worker',
        name: 'Duplicate worker',
        role: 'worker',
        description: '',
        tools: [],
        permissions: [],
        maxTurns: 40,
        systemPrompt: 'Duplicate.',
      }),
    ).rejects.toMatchObject({ code: 'AGENT_TEMPLATE_EXISTS' });

    await expect(
      createAgentTemplate(editingDir, {
        key: 'planner-two',
        name: 'Planner two',
        role: 'planner',
        description: '',
        tools: [],
        permissions: [],
        maxTurns: 40,
        systemPrompt: 'Nope.',
      }),
    ).rejects.toMatchObject({ code: 'PLANNER_TEMPLATE_LOCKED' });

    await expect(
      updateAgentTemplate(editingDir, 'planner', {
        name: 'Changed planner',
        role: 'planner',
        description: '',
        tools: [],
        permissions: [],
        maxTurns: 40,
        systemPrompt: 'Nope.',
      }),
    ).rejects.toMatchObject({ code: 'AGENT_TEMPLATE_LOCKED' });

    await expect(
      updateAgentTemplate(editingDir, 'missing', {
        name: 'Missing',
        role: 'worker',
        description: '',
        tools: [],
        permissions: [],
        maxTurns: 40,
        systemPrompt: 'Nope.',
      }),
    ).rejects.toMatchObject({ code: 'AGENT_TEMPLATE_NOT_FOUND' });

    await expect(
      createAgentTemplate(editingDir, {
        key: 'Bad Key',
        name: 'Bad',
        role: 'worker',
        description: '',
        tools: [],
        permissions: [],
        maxTurns: 40,
        systemPrompt: 'Nope.',
      }),
    ).rejects.toMatchObject({ code: 'AGENT_TEMPLATE_INVALID' });
  });
});
