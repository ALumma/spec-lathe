import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanContent } from '../shared/plan';
import type { RunWorktree } from '../shared/types';
import { buildApp } from './app';
import { openDatabase } from './persistence/database';
import { EMPTY_TASK_USAGE, Store } from './persistence/store';
import type { RepoCredentialService } from './services/repo-credential-service';
import { loadVmConfig } from './vm/config';
import type { VmService } from './vm/service';

function templateMarkdown(options: {
  key: string;
  name: string;
  role: string;
  locked?: boolean;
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

You are the ${options.name} in a test run.
`;
}

function plan(): PlanContent {
  return {
    summary: 'Build a project intake flow with an approval gate.',
    designMarkdown: '# Design\n\nUse SQLite for state and validate plans before approval.',
    integrationPolicy: 'auto-merge',
    assumptions: [],
    blockingQuestions: [],
    requirements: [
      {
        id: 'R-1',
        title: 'Save a PRD',
        source: 'PRD §1',
        disposition: 'planned',
      },
      {
        id: 'R-2',
        title: 'Require design approval',
        source: 'PRD §2',
        disposition: 'planned',
      },
    ],
    tasks: [
      {
        id: 'T-1',
        title: 'Implement intake',
        description: 'Persist the project and expose a run.',
        role: 'worker',
        requirementIds: ['R-1'],
        dependsOn: [],
        acceptanceCriteria: ['The project and run can be fetched'],
        fileScopes: ['src/server'],
      },
      {
        id: 'T-2',
        title: 'Verify approval gate',
        description: 'Review the requirement traceability and approval behavior.',
        role: 'reviewer',
        requirementIds: ['R-2'],
        dependsOn: ['T-1'],
        acceptanceCriteria: ['Execution cannot begin before approval'],
        fileScopes: [],
      },
    ],
  };
}

describe('control-plane API', () => {
  let app: FastifyInstance;
  let agentsDir: string;

  beforeAll(async () => {
    agentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-api-agents-'));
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
    ]);
  });

  afterAll(async () => {
    await rm(agentsDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    app = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function createProject(name = 'Test project', overrides: Record<string, unknown> = {}) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        name,
        prdMarkdown: '# PRD\n\nBuild a thing.',
        repoUrl: 'https://github.com/example/spec-lathe.git',
        ...overrides,
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json().project as {
      id: string;
      name: string;
      prdHash: string;
      repoUrl: string | null;
      baseBranch: string;
      repoAccess: string;
      credentialRef: string | null;
    };
  }

  async function createRun(projectId: string, agentCounts: Record<string, number> = {}) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/runs`,
      payload: { agentCounts },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as {
      run: {
        id: string;
        status: string;
        repository: {
          repoUrl: string;
          baseBranch: string;
          repoAccess: string;
          credentialRef: string | null;
        } | null;
      };
      roster: { id: string; role: string; name: string }[];
    };
  }

  async function createApprovedRun(target: FastifyInstance, name: string): Promise<string> {
    const projectResponse = await target.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        name,
        prdMarkdown: '# PRD\n\nBuild a thing.',
        repoUrl: 'https://github.com/example/spec-lathe.git',
      },
    });
    expect(projectResponse.statusCode).toBe(201);
    const projectId = projectResponse.json().project.id as string;

    const runResponse = await target.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/runs`,
      payload: { agentCounts: { worker: 1, reviewer: 1 } },
    });
    expect(runResponse.statusCode).toBe(201);
    const runId = runResponse.json().run.id as string;

    await target.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
    await target.inject({ method: 'PUT', url: `/api/runs/${runId}/plan`, payload: plan() });
    const approved = await target.inject({ method: 'POST', url: `/api/runs/${runId}/approve` });
    expect(approved.statusCode).toBe(200);
    return runId;
  }

  it('reports health and lists the locked planner template', async () => {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok', service: 'spec-lathe' });

    const templates = await app.inject({ method: 'GET', url: '/api/templates' });
    expect(templates.statusCode).toBe(200);
    const planner = templates
      .json()
      .templates.find((template: { role: string }) => template.role === 'planner');
    expect(planner).toMatchObject({ key: 'planner', locked: true });
  });

  it('stops the configured VM through the shutdown hook when the app closes', async () => {
    const instance = {
      vmName: 'spec-lathe-base',
      status: 'stopped',
      ipAddress: null,
    };
    const reconcile = vi.fn().mockResolvedValue(instance);
    const shutdown = vi.fn().mockResolvedValue(instance);
    const configuredApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      vmService: { reconcile, shutdown } as unknown as VmService,
    });

    await configuredApp.ready();
    await configuredApp.close();

    expect(reconcile).toHaveBeenCalledOnce();
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('reconciles the configured VM on startup', async () => {
    const reconcile = vi.fn().mockResolvedValue({
      vmName: 'spec-lathe-base',
      status: 'stopped',
      ipAddress: null,
    });
    const configuredApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      vmService: { reconcile } as unknown as VmService,
    });

    await configuredApp.ready();

    expect(reconcile).toHaveBeenCalledOnce();
    await configuredApp.close();
  });

  it('runs the full project, plan review, and approval flow', async () => {
    const project = await createProject();
    expect(project.prdHash).toHaveLength(64);
    expect(project).toMatchObject({
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });

    const created = await createRun(project.id, { worker: 1, reviewer: 1, tester: 1 });
    expect(created.run.status).toBe('draft');
    expect(created.run.repository).toEqual({
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    expect(created.roster).toHaveLength(4);
    expect(created.roster.map((agent) => agent.name)).toContain('Planner');

    const started = await app.inject({
      method: 'POST',
      url: `/api/runs/${created.run.id}/start`,
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().run.status).toBe('planning');

    const invalid = await app.inject({
      method: 'PUT',
      url: `/api/runs/${created.run.id}/plan`,
      payload: { ...plan(), requirements: [] },
    });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe('PLAN_INVALID');

    const submitted = await app.inject({
      method: 'PUT',
      url: `/api/runs/${created.run.id}/plan`,
      payload: plan(),
    });
    expect(submitted.statusCode).toBe(200);
    const submittedBody = submitted.json();
    expect(submittedBody.run.status).toBe('plan_review');
    expect(submittedBody.plan.version).toBe(1);
    expect(submittedBody.plan.tasks).toHaveLength(2);

    const approved = await app.inject({
      method: 'POST',
      url: `/api/runs/${created.run.id}/approve`,
    });
    expect(approved.statusCode).toBe(200);
    const approvedBody = approved.json();
    expect(approvedBody.run.status).toBe('approved');
    expect(approvedBody.run.approvedPlanVersion).toBe(1);
    expect(approvedBody.run.designApprovedAt).toBeTruthy();

    const events = await app.inject({
      method: 'GET',
      url: `/api/runs/${created.run.id}/events?after=0`,
    });
    const eventTypes = events.json().events.map((event: { type: string }) => event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining(['run.created', 'run.started', 'plan.submitted', 'plan.approved']),
    );
  });

  it('materializes approved plan tasks when execution starts', async () => {
    const runId = await createApprovedRun(app, 'Execution project');

    const started = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/execution/start`,
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().run.status).toBe('executing');

    const detail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(detail.statusCode).toBe(200);
    const tasks = detail.json().tasks as Array<Record<string, unknown>>;
    expect(tasks.map((task) => task.planTaskId)).toEqual(['T-1', 'T-2']);
    expect(tasks[0]).toMatchObject({
      runId,
      planVersion: 1,
      title: 'Implement intake',
      role: 'worker',
      status: 'queued',
      assignedAgentId: null,
      dependsOn: [],
      requirementIds: ['R-1'],
      acceptanceCriteria: ['The project and run can be fetched'],
      fileScopes: ['src/server'],
      attemptCount: 0,
      maxAttempts: 3,
    });
    expect(tasks[1]).toMatchObject({
      planTaskId: 'T-2',
      role: 'reviewer',
      status: 'queued',
      dependsOn: ['T-1'],
      requirementIds: ['R-2'],
    });

    const events = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/events?after=0`,
    });
    const eventTypes = events.json().events.map((event: { type: string }) => event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining(['tasks.materialized', 'run.execution_started']),
    );
  });

  it('exposes execution history endpoints and agent-filtered history', async () => {
    const project = await createProject('History project');
    const created = await createRun(project.id, { worker: 1, reviewer: 1 });
    await app.inject({ method: 'POST', url: `/api/runs/${created.run.id}/start` });

    const history = await app.inject({ method: 'GET', url: `/api/runs/${created.run.id}/history` });
    expect(history.statusCode).toBe(200);
    expect(history.json()).toEqual({
      runId: created.run.id,
      inferenceRequests: [],
      messages: [],
      agentMessages: [],
      toolCalls: [],
      terminalCommands: [],
      checkpoints: [],
      artifacts: [],
      compactions: [],
      workingNotes: [],
      usage: [],
    });

    for (const [path, key] of [
      ['inference-requests', 'inferenceRequests'],
      ['messages', 'messages'],
      ['tool-calls', 'toolCalls'],
      ['terminal', 'terminalCommands'],
      ['checkpoints', 'checkpoints'],
      ['artifacts', 'artifacts'],
      ['compactions', 'compactions'],
      ['working-notes', 'notes'],
      ['usage', 'usage'],
    ] as const) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/runs/${created.run.id}/${path}?agentId=${created.roster[0]!.id}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()[key]).toEqual([]);
    }

    const agentHistory = await app.inject({
      method: 'GET',
      url: `/api/runs/${created.run.id}/agents/${created.roster[0]!.id}/history`,
    });
    expect(agentHistory.statusCode).toBe(200);
    expect(agentHistory.json()).toMatchObject({
      agentId: created.roster[0]!.id,
      runId: created.run.id,
      messages: [],
      toolCalls: [],
    });

    const missing = await app.inject({
      method: 'GET',
      url: '/api/runs/00000000-0000-4000-8000-000000000999/history',
    });
    expect(missing.statusCode).toBe(404);
  });

  it('streams SSE events with replay, live events, and Last-Event-ID handling', async () => {
    const project = await createProject('SSE project');
    const created = await createRun(project.id);
    const runId = created.run.id;
    await app.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await fetch(`${baseUrl}/api/runs/${runId}/events/stream?after=0`, {
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const readUntil = async (needle: string) => {
        const deadline = Date.now() + 3_000;
        while (!buffer.includes(needle)) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error(`Timed out waiting for SSE data: ${needle}`);
          const result = await new Promise<ReadableStreamReadResult<Uint8Array>>(
            (resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('SSE read timeout')), remaining);
              reader!.read().then(
                (value) => {
                  clearTimeout(timer);
                  resolve(value);
                },
                (error) => {
                  clearTimeout(timer);
                  reject(error);
                },
              );
            },
          );
          if (result.done) throw new Error('SSE stream ended before expected event');
          buffer += decoder.decode(result.value, { stream: true });
        }
        return buffer;
      };

      await readUntil('run.started');
      expect(buffer).toContain('id:');
      expect(buffer).toContain('retry: 2000');

      const stopped = await app.inject({ method: 'POST', url: `/api/runs/${runId}/stop` });
      expect(stopped.statusCode).toBe(200);
      await readUntil('run.stopped');

      const stoppedEvent = stopped.json().run;
      expect(stoppedEvent.status).toBe('stopped');
    } finally {
      controller.abort();
      await reader?.cancel().catch(() => undefined);
    }

    const invalidStream = await app.inject({
      method: 'GET',
      url: '/api/runs/00000000-0000-4000-8000-000000000999/events/stream',
    });
    expect(invalidStream.statusCode).toBe(404);
  });

  it('replays SSE events strictly after the requested sequence', async () => {
    const project = await createProject('SSE replay project');
    const created = await createRun(project.id);
    const runId = created.run.id;
    await app.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
    const existing = await app.inject({ method: 'GET', url: `/api/runs/${runId}/events?after=0` });
    const lastSeq = Math.max(
      ...existing.json().events.map((event: { seq: number }) => event.seq),
      0,
    );
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const readerRef: { current: ReadableStreamDefaultReader<Uint8Array> | null } = {
      current: null,
    };
    try {
      const response = await fetch(`${baseUrl}/api/runs/${runId}/events/stream`, {
        headers: { 'Last-Event-ID': String(lastSeq) },
        signal: controller.signal,
      });
      readerRef.current = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const stopped = await app.inject({ method: 'POST', url: `/api/runs/${runId}/stop` });
      expect(stopped.statusCode).toBe(200);
      const deadline = Date.now() + 3_000;
      while (!buffer.includes('run.stopped')) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for filtered SSE event');
        const result = await readerRef.current.read();
        if (result.done) throw new Error('SSE stream ended before stop event');
        buffer += decoder.decode(result.value, { stream: true });
      }
      expect(buffer).toContain('run.stopped');
      expect(buffer).not.toContain('run.created');
      expect(buffer).not.toContain('run.started');
    } finally {
      controller.abort();
      await readerRef.current?.cancel().catch(() => undefined);
    }
  });

  it('closes active SSE streams during app shutdown', async () => {
    const shutdownApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
    });
    await shutdownApp.ready();
    const projectResponse = await shutdownApp.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        name: 'SSE shutdown project',
        prdMarkdown: '# PRD\n\nBuild a thing.',
        repoUrl: 'https://github.com/example/spec-lathe.git',
      },
    });
    const projectId = projectResponse.json().project.id as string;
    const runResponse = await shutdownApp.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/runs`,
      payload: { agentCounts: {} },
    });
    const runId = runResponse.json().run.id as string;
    await shutdownApp.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
    const baseUrl = await shutdownApp.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await fetch(`${baseUrl}/api/runs/${runId}/events/stream?after=0`, {
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);

      let timer: NodeJS.Timeout | undefined;
      const closed = await Promise.race([
        shutdownApp.close().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 2_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      expect(closed).toBe(true);
    } finally {
      controller.abort();
      await reader?.cancel().catch(() => undefined);
    }
  });

  it('keeps materialized tasks across stop, resume, and a second execution start', async () => {
    const runId = await createApprovedRun(app, 'Resumed execution project');
    await app.inject({ method: 'POST', url: `/api/runs/${runId}/execution/start` });

    const before = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    const beforeTaskIds = (before.json().tasks as Array<{ id: string }>).map((task) => task.id);

    const stopped = await app.inject({ method: 'POST', url: `/api/runs/${runId}/stop` });
    expect(stopped.json().run.status).toBe('stopped');
    const resumed = await app.inject({ method: 'POST', url: `/api/runs/${runId}/resume` });
    expect(resumed.json().run.status).toBe('approved');

    const restarted = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/execution/start`,
    });
    expect(restarted.statusCode).toBe(200);
    expect(restarted.json().run.status).toBe('executing');

    const after = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect((after.json().tasks as Array<{ id: string }>).map((task) => task.id)).toEqual(
      beforeTaskIds,
    );
  });

  it('reconstructs materialized tasks after a server restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spec-lathe-restart-'));
    const dbPath = join(dir, 'spec-lathe.db');
    let first: FastifyInstance | null = null;
    let second: FastifyInstance | null = null;

    try {
      first = await buildApp({ dbPath, agentsDir, logger: false });
      await first.ready();
      const runId = await createApprovedRun(first, 'Restart project');
      const started = await first.inject({
        method: 'POST',
        url: `/api/runs/${runId}/execution/start`,
      });
      expect(started.statusCode).toBe(200);
      await first.close();
      first = null;

      second = await buildApp({ dbPath, agentsDir, logger: false });
      await second.ready();
      const detail = await second.inject({ method: 'GET', url: `/api/runs/${runId}` });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().run.status).toBe('approved');
      expect(detail.json().tasks).toHaveLength(2);
      expect(
        detail
          .json()
          .events.some((event: { type: string }) => event.type === 'run.recovery.reconciled'),
      ).toBe(true);
    } finally {
      if (first) await first.close();
      if (second) await second.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('creates the integration worktree when execution starts', async () => {
    const worktrees = {
      calls: [] as string[],
      async ensureIntegrationWorktree(runId: string): Promise<RunWorktree> {
        this.calls.push(runId);
        return {
          id: 'worktree-1',
          runId,
          runWorkspaceId: 'workspace-1',
          taskId: null,
          branch: `spec-lathe/run-${runId.slice(0, 12)}/integration`,
          path: `/Users/admin/spec-lathe/runs/${runId}/integration`,
          baseCommit: 'a'.repeat(40),
          status: 'ready',
          createdAt: '2026-12-13T00:00:00.000Z',
          updatedAt: '2026-12-13T00:00:00.000Z',
        };
      },
    };
    const configured = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      worktreeService: worktrees,
    });
    await configured.ready();

    try {
      const runId = await createApprovedRun(configured, 'Worktree project');
      const started = await configured.inject({
        method: 'POST',
        url: `/api/runs/${runId}/execution/start`,
      });
      expect(started.statusCode).toBe(200);
      expect(started.json().run.status).toBe('executing');
      expect(worktrees.calls).toEqual([runId]);
    } finally {
      await configured.close();
    }
  });

  it('validates repository metadata when a project is created', async () => {
    const invalidUrl = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        name: 'Invalid URL',
        prdMarkdown: '# PRD',
        repoUrl: 'https://gitlab.com/example/spec-lathe.git',
      },
    });
    expect(invalidUrl.statusCode).toBe(400);
    expect(invalidUrl.json().error.code).toBe('INVALID_REQUEST');

    const invalidBranch = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        name: 'Invalid branch',
        prdMarkdown: '# PRD',
        repoUrl: 'https://github.com/example/spec-lathe.git',
        baseBranch: 'main..next',
      },
    });
    expect(invalidBranch.statusCode).toBe(400);

    const writeProject = await createProject('Write project', {
      baseBranch: 'release/v1',
      repoAccess: 'write',
    });
    expect(writeProject).toMatchObject({
      baseBranch: 'release/v1',
      repoAccess: 'write',
      credentialRef: null,
    });

    const blockedRun = await app.inject({
      method: 'POST',
      url: `/api/projects/${writeProject.id}/runs`,
      payload: { agentCounts: { worker: 1, reviewer: 1 } },
    });
    expect(blockedRun.statusCode).toBe(422);
    expect(blockedRun.json().error.code).toBe('REPOSITORY_CREDENTIAL_REQUIRED');
  });

  it('updates repository settings after project creation', async () => {
    const project = await createProject();

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${project.id}/repository`,
      payload: {
        repoUrl: 'https://github.com/example/other-repo.git',
        baseBranch: 'release/v1',
        repoAccess: 'read',
      },
    });

    expect(updated.statusCode).toBe(200);
    expect(updated.json().project).toMatchObject({
      repoUrl: 'https://github.com/example/other-repo.git',
      baseBranch: 'release/v1',
      repoAccess: 'read',
    });

    const detail = await app.inject({ method: 'GET', url: `/api/projects/${project.id}` });
    expect(detail.json().project.baseBranch).toBe('release/v1');
  });

  it('rejects an empty repository update', async () => {
    const project = await createProject();
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${project.id}/repository`,
      payload: {},
    });

    expect(response.statusCode).toBe(400);
  });

  it('returns 503 for repository credentials when the VM is not configured', async () => {
    const project = await createProject();
    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/repository/credential`,
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('VM_NOT_CONFIGURED');
  });

  it('delegates repository credential operations to the configured service', async () => {
    const projectId = '00000000-0000-4000-8000-000000000123';
    const generate = vi.fn().mockResolvedValue({
      id: 'credential-1',
      projectId,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/key/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'pending',
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    });
    const verify = vi.fn().mockResolvedValue({
      credential: null,
      verification: {
        ok: true,
        code: 'REPOSITORY_ACCESS_OK',
        message: 'Repository access verified for branch main.',
        branch: 'main',
        remote: 'https://github.com/example/spec-lathe.git',
      },
    });
    const credentialApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      repoCredentialService: { generate, verify } as unknown as RepoCredentialService,
    });
    await credentialApp.ready();

    const generated = await credentialApp.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/repository/credential`,
    });
    expect(generated.statusCode).toBe(200);
    expect(generated.json().credential.publicKey).toBe('ssh-ed25519 AAAATest');
    expect(generate).toHaveBeenCalledWith(projectId);

    const verified = await credentialApp.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/repository/verify`,
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().verification.ok).toBe(true);
    expect(verify).toHaveBeenCalledWith(projectId);

    await credentialApp.close();
  });

  it('delegates PAT configuration and verification without echoing the token', async () => {
    const projectId = '00000000-0000-4000-8000-000000000124';
    const token = 'github_pat_test_token_1234567890';
    const configured = {
      id: 'pat-credential-1',
      projectId,
      kind: 'pat',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/github_token',
      publicKey: '',
      status: 'pending',
      pullRequestAccess: 'unchecked',
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    };
    const configurePat = vi.fn().mockResolvedValue(configured);
    const verifyPat = vi.fn().mockResolvedValue({
      credential: { ...configured, status: 'verified', pullRequestAccess: 'verified' },
      verification: {
        ok: true,
        code: 'REPOSITORY_ACCESS_OK',
        message: 'Repository and pull request access verified for branch main.',
        branch: 'main',
        remote: 'https://github.com/example/spec-lathe.git',
        pullRequestAccess: 'verified',
      },
    });
    const patApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      repoCredentialService: {
        generate: vi.fn(),
        verify: vi.fn(),
        configurePat,
        verifyPat,
      } as unknown as RepoCredentialService,
    });
    await patApp.ready();

    const configuredResponse = await patApp.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/repository/credential/pat`,
      payload: { token },
    });
    expect(configuredResponse.statusCode).toBe(200);
    expect(configuredResponse.json().credential).toMatchObject({
      kind: 'pat',
      status: 'pending',
      pullRequestAccess: 'unchecked',
    });
    expect(configurePat).toHaveBeenCalledWith(projectId, token);
    expect(configuredResponse.body).not.toContain(token);

    const verifiedResponse = await patApp.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/repository/credential/pat/verify`,
    });
    expect(verifiedResponse.statusCode).toBe(200);
    expect(verifiedResponse.json()).toMatchObject({
      credential: { status: 'verified', pullRequestAccess: 'verified' },
      verification: { ok: true, pullRequestAccess: 'verified' },
    });
    expect(verifyPat).toHaveBeenCalledWith(projectId);

    const invalidToken = 'not-a-fine-grained-token';
    const invalidResponse = await patApp.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/repository/credential/pat`,
      payload: { token: invalidToken },
    });
    expect(invalidResponse.statusCode).toBe(400);
    expect(configurePat).toHaveBeenCalledTimes(1);
    expect(invalidResponse.body).not.toContain(invalidToken);

    await patApp.close();
  });

  it('returns 503 for PAT configuration when the VM is not configured', async () => {
    const project = await createProject();
    const response = await app.inject({
      method: 'PUT',
      url: `/api/projects/${project.id}/repository/credential/pat`,
      payload: { token: 'github_pat_test_token_1234567890' },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('VM_NOT_CONFIGURED');
  });

  it('allows only one active run across projects', async () => {
    const firstProject = await createProject('First');
    const firstRun = await createRun(firstProject.id, { reviewer: 1, worker: 1 });
    const firstStart = await app.inject({
      method: 'POST',
      url: `/api/runs/${firstRun.run.id}/start`,
    });
    expect(firstStart.statusCode).toBe(200);

    const secondProject = await createProject('Second');
    const secondRun = await createRun(secondProject.id, { reviewer: 1, worker: 1 });
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/runs/${secondRun.run.id}/start`,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('PROJECT_ALREADY_ACTIVE');

    const stopped = await app.inject({
      method: 'POST',
      url: `/api/runs/${firstRun.run.id}/stop`,
    });
    expect(stopped.statusCode).toBe(200);

    const secondStart = await app.inject({
      method: 'POST',
      url: `/api/runs/${secondRun.run.id}/start`,
    });
    expect(secondStart.statusCode).toBe(200);
  });

  it('resumes a stopped approved run at its approval gate', async () => {
    const project = await createProject();
    const created = await createRun(project.id, { worker: 1, reviewer: 1 });
    await app.inject({ method: 'POST', url: `/api/runs/${created.run.id}/start` });
    await app.inject({
      method: 'PUT',
      url: `/api/runs/${created.run.id}/plan`,
      payload: plan(),
    });
    await app.inject({ method: 'POST', url: `/api/runs/${created.run.id}/approve` });

    const stopped = await app.inject({
      method: 'POST',
      url: `/api/runs/${created.run.id}/stop`,
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().run.status).toBe('stopped');

    const resumed = await app.inject({
      method: 'POST',
      url: `/api/runs/${created.run.id}/resume`,
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().run.status).toBe('approved');

    const active = await app.inject({ method: 'GET', url: '/api/active-run' });
    expect(active.json().run.id).toBe(created.run.id);
  });

  it('rejects a plan with no reviewer task before approval', async () => {
    const project = await createProject();
    const created = await createRun(project.id, { worker: 1, reviewer: 1 });
    await app.inject({ method: 'POST', url: `/api/runs/${created.run.id}/start` });
    const reviewerless = plan();
    reviewerless.tasks = reviewerless.tasks.map((task) => ({ ...task, role: 'worker' }));

    const response = await app.inject({
      method: 'PUT',
      url: `/api/runs/${created.run.id}/plan`,
      payload: reviewerless,
    });

    expect(response.statusCode).toBe(422);
    const codes = response.json().error.details.issues.map((issue: { code: string }) => issue.code);
    expect(codes).toContain('NO_REVIEWER_TASK');
  });

  it('rejects a plan whose tasks need unconfigured roles', async () => {
    const project = await createProject();
    const created = await createRun(project.id, {});
    await app.inject({ method: 'POST', url: `/api/runs/${created.run.id}/start` });

    const response = await app.inject({
      method: 'PUT',
      url: `/api/runs/${created.run.id}/plan`,
      payload: plan(),
    });

    expect(response.statusCode).toBe(422);
    expect(
      response.json().error.details.issues.map((issue: { code: string }) => issue.code),
    ).toEqual(expect.arrayContaining(['NO_REVIEWER_AGENT', 'TASK_ROLE_UNAVAILABLE']));
  });

  it('returns structured errors for invalid requests and missing entities', async () => {
    const invalid = await app.inject({ method: 'POST', url: '/api/projects', payload: {} });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_REQUEST');

    const missing = await app.inject({
      method: 'GET',
      url: '/api/projects/00000000-0000-4000-8000-000000000000',
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('PROJECT_NOT_FOUND');
  });

  it('exposes the post-exhaustion no-auto-merge decision through the API', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'spec-lathe-remediation-api-'));
    const dbPath = join(directory, 'spec-lathe.db');
    const target = await buildApp({ dbPath, agentsDir, logger: false });
    const secondDb = openDatabase(dbPath);
    const seeded = new Store(secondDb);
    try {
      await target.ready();

      const projectResponse = await target.inject({
        method: 'POST',
        url: '/api/projects',
        payload: {
          name: 'Exhausted review project',
          prdMarkdown: '# PRD\n\nBuild a thing.',
          repoUrl: 'https://github.com/example/spec-lathe.git',
        },
      });
      const projectId = projectResponse.json().project.id as string;
      const runResponse = await target.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/runs`,
        payload: { agentCounts: { worker: 1, reviewer: 1 } },
      });
      const runId = runResponse.json().run.id as string;
      await target.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
      await target.inject({ method: 'PUT', url: `/api/runs/${runId}/plan`, payload: plan() });
      await target.inject({ method: 'POST', url: `/api/runs/${runId}/approve` });

      seeded.startExecution(runId, seeded.getPlan(runId)!);
      const tasks = seeded.listRunTasks(runId);
      const reviewer = tasks.find((task) => task.role === 'reviewer')!;
      const reviewerAgent = seeded.listRunAgents(runId).find((agent) => agent.role === 'reviewer')!;
      const attempt = seeded.createTaskAttempt({ taskId: reviewer.id, agentId: reviewerAgent.id });
      seeded.finishTaskAttempt(attempt.id, {
        status: 'succeeded',
        usage: EMPTY_TASK_USAGE,
        resultSummary: 'Reviewer returned fail',
        evidence: [],
        error: null,
      });
      seeded.appendTaskEvidence({
        taskId: reviewer.id,
        taskAttemptId: attempt.id,
        kind: 'review',
        summary: 'Review verdict: fail',
        payload: {
          verdict: 'fail',
          findings: ['The acceptance test still fails'],
          requiredChanges: ['Fix the failing acceptance test'],
        },
      });
      seeded.setRunAgentStatus(reviewerAgent.id, 'idle');
      for (const task of tasks) seeded.setTaskStatus(task.id, 'succeeded');
      seeded.setRunStatus(runId, 'waiting_for_user', {
        fromStatus: 'executing',
        error: 'Human consultation required: Review remediation reached its 4-round limit',
      });
      seeded.appendEvent({
        runId,
        type: 'run.remediation.exhausted',
        payload: {
          planVersion: 1,
          reason: 'Review remediation reached its 4-round limit',
          issues: ['Reviewer task T-2 returned verdict fail'],
          requiredChanges: ['Fix the failing acceptance test'],
          failedReviews: [],
          remediationRounds: 4,
          maxRemediationRounds: 4,
          humanConsultationRequired: true,
          autoMergeAllowed: false,
        },
      });

      const detailBefore = await target.inject({ method: 'GET', url: `/api/runs/${runId}` });
      expect(detailBefore.json()).toMatchObject({
        remediationExhaustion: {
          planVersion: 1,
          remediationRounds: 4,
          requiredChanges: ['Fix the failing acceptance test'],
        },
        effectiveIntegrationPolicy: 'auto-merge',
      });

      const decided = await target.inject({
        method: 'POST',
        url: `/api/runs/${runId}/remediation/proceed-without-auto-merge`,
        payload: { reason: 'Review the branch manually' },
      });
      expect(decided.statusCode).toBe(200);
      expect(decided.json()).toMatchObject({
        effectiveIntegrationPolicy: 'review',
        run: {
          status: 'approved',
          error: null,
          remediationDecision: {
            kind: 'proceed_without_auto_merge',
            decidedBy: 'human',
            reason: 'Review the branch manually',
          },
        },
      });
      const decisionEvent = decided
        .json()
        .events.find(
          (event: { type: string }) =>
            event.type === 'run.remediation.proceeded_without_auto_merge',
        );
      expect(decisionEvent?.payload).toMatchObject({
        previousStatus: 'waiting_for_user',
        nextStatus: 'approved',
        decision: 'proceed_without_auto_merge',
        decidedBy: 'human',
        autoMergeAllowed: false,
        integrationPolicy: 'review',
        humanConsultationRequired: false,
      });

      const repeated = await target.inject({
        method: 'POST',
        url: `/api/runs/${runId}/remediation/proceed-without-auto-merge`,
        payload: { reason: 'Second click' },
      });
      expect(repeated.statusCode).toBe(200);
      expect(repeated.json().run.remediationDecision.reason).toBe('Review the branch manually');
      expect(
        repeated
          .json()
          .events.filter(
            (event: { type: string }) =>
              event.type === 'run.remediation.proceeded_without_auto_merge',
          ),
      ).toHaveLength(1);
    } finally {
      secondDb.close();
      await target.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('exposes the final run report and gates explicit completion acceptance', async () => {
    const project = await createProject('Reporting project');
    const created = await createRun(project.id, { worker: 1, reviewer: 1 });

    const report = await app.inject({
      method: 'GET',
      url: `/api/runs/${created.run.id}/report`,
    });
    expect(report.statusCode).toBe(200);
    expect(report.json()).toMatchObject({
      runId: created.run.id,
      projectId: project.id,
      completion: { canComplete: false },
      implementation: { totalTasks: 0, succeededTasks: 0 },
      tests: [],
      reviews: [],
      outstandingIssues: [],
      integration: null,
    });
    expect(report.json().completion.blockers[0]).toContain('Run is draft');

    const early = await app.inject({
      method: 'POST',
      url: `/api/runs/${created.run.id}/complete`,
      payload: { note: 'Accepting early' },
    });
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe('RUN_NOT_AWAITING_ACCEPTANCE');

    const invalid = await app.inject({
      method: 'POST',
      url: `/api/runs/${created.run.id}/complete`,
      payload: { note: 'x'.repeat(20_001) },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_REQUEST');

    const missing = await app.inject({
      method: 'GET',
      url: `/api/runs/00000000-0000-4000-8000-000000000000/report`,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('RUN_NOT_FOUND');
  });

  it('exposes recovery cleanup confirmation and integration retry routes', async () => {
    const project = await createProject('Recovery route project');
    const created = await createRun(project.id, { worker: 1, reviewer: 1 });
    const runId = created.run.id;
    const missingId = '00000000-0000-4000-8000-000000000000';

    const detailBefore = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(detailBefore.json().confirmations).toEqual([]);

    const retryEarly = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/integration/retry`,
    });
    expect(retryEarly.statusCode).toBe(409);
    expect(retryEarly.json().error.code).toBe('RUN_NOT_WAITING_FOR_INTEGRATION_RETRY');

    await app.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
    await app.inject({ method: 'POST', url: `/api/runs/${runId}/stop` });

    const missingWorktree = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/worktrees/${missingId}/cleanup-confirmations`,
    });
    expect(missingWorktree.statusCode).toBe(404);
    expect(missingWorktree.json().error.code).toBe('WORKTREE_NOT_FOUND');

    const missingConfirmation = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/confirmations/${missingId}/confirm`,
    });
    expect(missingConfirmation.statusCode).toBe(404);
    expect(missingConfirmation.json().error.code).toBe('CONFIRMATION_NOT_FOUND');

    const invalidWorktreeId = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/worktrees/not-a-uuid/cleanup-confirmations`,
    });
    expect(invalidWorktreeId.statusCode).toBe(400);
    expect(invalidWorktreeId.json().error.code).toBe('INVALID_REQUEST');
  });

  it('creates and updates configurable agent templates while protecting the planner', async () => {
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/templates',
        payload: {
          key: 'builder',
          name: 'Builder',
          role: 'builder',
          description: 'Builds scoped changes.',
          tools: ['repo_read', 'repo_write'],
          permissions: ['workspace.read'],
          maxTurns: 42,
          systemPrompt: 'You are a bounded builder.',
        },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().template).toMatchObject({
        key: 'builder',
        name: 'Builder',
        role: 'builder',
        locked: false,
        tools: ['repo_read', 'repo_write'],
        maxTurns: 42,
      });

      const listed = await app.inject({ method: 'GET', url: '/api/templates' });
      expect(listed.json().templates.map((template: { key: string }) => template.key)).toContain(
        'builder',
      );

      const updated = await app.inject({
        method: 'PUT',
        url: '/api/templates/builder',
        payload: {
          name: 'Builder Updated',
          role: 'builder',
          description: 'Builds updated changes.',
          tools: ['repo_read'],
          permissions: [],
          maxTurns: 50,
          systemPrompt: 'You are an updated builder.',
        },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().template).toMatchObject({
        key: 'builder',
        name: 'Builder Updated',
        maxTurns: 50,
        systemPrompt: 'You are an updated builder.',
      });
      expect(updated.json().template.hash).not.toBe(created.json().template.hash);

      const duplicate = await app.inject({
        method: 'POST',
        url: '/api/templates',
        payload: {
          key: 'builder',
          name: 'Duplicate',
          role: 'builder',
          systemPrompt: 'Duplicate.',
        },
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe('AGENT_TEMPLATE_EXISTS');

      const plannerRole = await app.inject({
        method: 'POST',
        url: '/api/templates',
        payload: {
          key: 'planner-two',
          name: 'Planner Two',
          role: 'planner',
          systemPrompt: 'Reserved.',
        },
      });
      expect(plannerRole.statusCode).toBe(422);
      expect(plannerRole.json().error.code).toBe('PLANNER_TEMPLATE_LOCKED');

      const plannerEdit = await app.inject({
        method: 'PUT',
        url: '/api/templates/planner',
        payload: {
          name: 'Changed Planner',
          role: 'planner',
          systemPrompt: 'Changed.',
        },
      });
      expect(plannerEdit.statusCode).toBe(409);
      expect(plannerEdit.json().error.code).toBe('AGENT_TEMPLATE_LOCKED');

      const missing = await app.inject({
        method: 'PUT',
        url: '/api/templates/missing-template',
        payload: {
          name: 'Missing',
          role: 'worker',
          systemPrompt: 'Missing.',
        },
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe('AGENT_TEMPLATE_NOT_FOUND');

      const invalidKey = await app.inject({
        method: 'POST',
        url: '/api/templates',
        payload: {
          key: 'Bad Key',
          name: 'Bad',
          role: 'worker',
          systemPrompt: 'Bad.',
        },
      });
      expect(invalidKey.statusCode).toBe(400);
      expect(invalidKey.json().error.code).toBe('INVALID_REQUEST');
    } finally {
      await rm(join(agentsDir, 'builder.md'), { force: true });
    }
  });

  it('rejects one of two concurrent template creates for the same key', async () => {
    const payload = {
      key: 'race-template',
      name: 'Race Template',
      role: 'worker',
      description: 'Concurrent create.',
      tools: ['repo_read'],
      permissions: [],
      maxTurns: 40,
      systemPrompt: 'Race carefully.',
    };
    try {
      const responses = await Promise.all([
        app.inject({ method: 'POST', url: '/api/templates', payload }),
        app.inject({ method: 'POST', url: '/api/templates', payload }),
      ]);
      const statuses = responses.map((response) => response.statusCode).sort();
      expect(statuses).toEqual([201, 409]);
      const rejected = responses.find((response) => response.statusCode === 409);
      expect(rejected?.json().error.code).toBe('AGENT_TEMPLATE_EXISTS');
    } finally {
      await rm(join(agentsDir, 'race-template.md'), { force: true });
    }
  });

  it('configures communication topology through the API and exposes agent-message history', async () => {
    const project = await createProject('Topology API project');
    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/runs`,
      payload: {
        agentCounts: { worker: 2, reviewer: 1 },
        communicationTopology: [{ source: 'worker:1', target: 'worker:2' }],
      },
    });
    expect(created.statusCode).toBe(201);
    const runId = created.json().run.id as string;

    const detail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().communicationTopology).toEqual([
      { source: 'worker:1', target: 'worker:2' },
    ]);
    expect(detail.json().configuration).toMatchObject({
      communicationTopology: [{ source: 'worker:1', target: 'worker:2' }],
      appliedCommunicationTopology: [{ source: 'worker:1', target: 'worker:2' }],
    });
    expect(detail.json().configuration.versions[0].communicationTopology).toEqual([
      { source: 'worker:1', target: 'worker:2' },
    ]);
    expect(detail.json().agentMessages).toEqual([]);

    const staged = await app.inject({
      method: 'PUT',
      url: `/api/runs/${runId}/configuration`,
      payload: {
        communicationTopology: [
          { source: 'planner:1', target: 'worker:1' },
          { source: 'worker:1', target: 'worker:2' },
        ],
      },
    });
    expect(staged.statusCode).toBe(200);
    expect(staged.json().configuration.agentCounts).toMatchObject({ worker: 2, reviewer: 1 });
    expect(staged.json().configuration.communicationTopology).toEqual([
      { source: 'planner:1', target: 'worker:1' },
      { source: 'worker:1', target: 'worker:2' },
    ]);

    const invalidMissingSlot = await app.inject({
      method: 'PUT',
      url: `/api/runs/${runId}/configuration`,
      payload: {
        communicationTopology: [{ source: 'planner:1', target: 'worker:3' }],
      },
    });
    expect(invalidMissingSlot.statusCode).toBe(422);
    expect(invalidMissingSlot.json().error.code).toBe('TOPOLOGY_INVALID');

    const invalidSelfEdge = await app.inject({
      method: 'PUT',
      url: `/api/runs/${runId}/configuration`,
      payload: {
        communicationTopology: [{ source: 'worker:1', target: 'worker:1' }],
      },
    });
    expect(invalidSelfEdge.statusCode).toBe(400);
    expect(invalidSelfEdge.json().error.code).toBe('INVALID_REQUEST');

    const messages = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/agent-messages`,
    });
    expect(messages.statusCode).toBe(200);
    expect(messages.json()).toEqual({ messages: [] });

    await app.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
    const frozen = await app.inject({
      method: 'PUT',
      url: `/api/runs/${runId}/configuration`,
      payload: { communicationTopology: [] },
    });
    expect(frozen.statusCode).toBe(409);
    expect(frozen.json().error.code).toBe('RUN_CONFIGURATION_FROZEN');
  });

  it('stages draft configuration edits and versions them when planning starts', async () => {
    const project = await createProject('Configuration versioning project');
    const created = await createRun(project.id, { worker: 1, reviewer: 1 });
    const runId = created.run.id;

    const draftDetail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(draftDetail.json().configuration).toMatchObject({
      version: 1,
      canEdit: true,
      agentCounts: { worker: 1, reviewer: 1 },
      appliedAgentCounts: { worker: 1, reviewer: 1 },
    });
    expect(draftDetail.json().configuration.versions).toEqual([
      expect.objectContaining({ version: 1, reason: 'run_created' }),
    ]);

    const staged = await app.inject({
      method: 'PUT',
      url: `/api/runs/${runId}/configuration`,
      payload: { agentCounts: { worker: 1, reviewer: 2 } },
    });
    expect(staged.statusCode).toBe(200);
    expect(staged.json().configuration.agentCounts).toMatchObject({ worker: 1, reviewer: 2 });
    expect(staged.json().configuration.version).toBe(1);

    const started = await app.inject({ method: 'POST', url: `/api/runs/${runId}/start` });
    expect(started.statusCode).toBe(200);
    expect(started.json().run.status).toBe('planning');

    const activeDetail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(activeDetail.json().configuration).toMatchObject({
      version: 2,
      canEdit: false,
    });
    expect(
      activeDetail.json().configuration.versions.map((v: { reason: string }) => v.reason),
    ).toEqual(['run_created', 'start_migration']);

    const blocked = await app.inject({
      method: 'PUT',
      url: `/api/runs/${runId}/configuration`,
      payload: { agentCounts: { worker: 2, reviewer: 1 } },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('RUN_CONFIGURATION_FROZEN');

    const templateBlocked = await app.inject({
      method: 'PUT',
      url: '/api/templates/worker',
      payload: {
        name: 'Worker',
        role: 'worker',
        description: 'Blocked edit',
        tools: ['repo_read'],
        permissions: [],
        maxTurns: 80,
        systemPrompt: 'Blocked while active.',
      },
    });
    expect(templateBlocked.statusCode).toBe(409);
    expect(templateBlocked.json().error.code).toBe('ACTIVE_RUN_CONFIGURATION_FROZEN');
  });

  it('configures environment variables and freezes edits while a run is active', async () => {
    const initial = await app.inject({ method: 'GET', url: '/api/environment' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().environment).toMatchObject({
      vm: { configured: false, config: null, instance: null },
      variables: [],
      secrets: [],
      canEdit: true,
      activeRunId: null,
    });

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/environment/variables/API_BASE_URL',
      payload: { value: 'https://example.test' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().environment.variables).toEqual([
      expect.objectContaining({ name: 'API_BASE_URL', value: 'https://example.test' }),
    ]);

    const invalidName = await app.inject({
      method: 'PUT',
      url: '/api/environment/variables/1BAD',
      payload: { value: 'invalid' },
    });
    expect(invalidName.statusCode).toBe(400);
    expect(invalidName.json().error.code).toBe('INVALID_REQUEST');

    const project = await createProject('Environment freeze project');
    const created = await createRun(project.id, { worker: 1, reviewer: 1 });
    await app.inject({ method: 'POST', url: `/api/runs/${created.run.id}/start` });

    const frozen = await app.inject({
      method: 'PUT',
      url: '/api/environment/variables/API_BASE_URL',
      payload: { value: 'https://changed.test' },
    });
    expect(frozen.statusCode).toBe(409);
    expect(frozen.json().error.code).toBe('ACTIVE_RUN_CONFIGURATION_FROZEN');

    const secretFrozen = await app.inject({
      method: 'PUT',
      url: '/api/environment/secrets/DEPLOY_TOKEN',
      payload: { value: 'secret-value-123' },
    });
    expect(secretFrozen.statusCode).toBe(409);
    expect(secretFrozen.json().error.code).toBe('ACTIVE_RUN_CONFIGURATION_FROZEN');

    await app.inject({ method: 'POST', url: `/api/runs/${created.run.id}/stop` });
    const updated = await app.inject({
      method: 'PUT',
      url: '/api/environment/variables/API_BASE_URL',
      payload: { value: 'https://changed.test' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().environment.variables[0]).toMatchObject({
      name: 'API_BASE_URL',
      value: 'https://changed.test',
    });

    const shortSecret = await app.inject({
      method: 'PUT',
      url: '/api/environment/secrets/SHORT_TOKEN',
      payload: { value: '1234567' },
    });
    expect(shortSecret.statusCode).toBe(400);
    expect(shortSecret.json().error.code).toBe('INVALID_REQUEST');

    const secretWithoutVm = await app.inject({
      method: 'PUT',
      url: '/api/environment/secrets/DEPLOY_TOKEN',
      payload: { value: 'secret-value-123' },
    });
    expect(secretWithoutVm.statusCode).toBe(503);
    expect(secretWithoutVm.json().error.code).toBe('VM_NOT_CONFIGURED');

    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/environment/variables/API_BASE_URL',
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().environment.variables).toEqual([]);

    const missing = await app.inject({
      method: 'DELETE',
      url: '/api/environment/variables/API_BASE_URL',
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('ENVIRONMENT_VARIABLE_NOT_FOUND');
  });

  it('exposes VM configuration and lifecycle controls through the API', async () => {
    const instance = {
      id: 'vm-1',
      provider: 'tart',
      vmName: 'spec-lathe-base',
      status: 'stopped',
      ipAddress: null,
      sshUser: 'admin',
      workspaceRoot: '/Users/admin/spec-lathe',
      healthState: 'stopped',
      lastStartedAt: null,
      lastStoppedAt: null,
      error: null,
      createdAt: '2026-12-20T12:00:00.000Z',
      updatedAt: '2026-12-20T12:00:00.000Z',
    };
    const vmService = {
      reconcile: vi.fn().mockResolvedValue(instance),
      getInstance: vi.fn().mockReturnValue(instance),
      start: vi.fn().mockResolvedValue({ ...instance, status: 'running' }),
      stop: vi.fn().mockResolvedValue(instance),
      health: vi.fn().mockResolvedValue(instance),
    } as unknown as VmService;
    const vmConfig = loadVmConfig({
      SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base',
      SPEC_LATHE_VM_SSH_KEY_PATH: '~/.ssh/spec-lathe',
      SPEC_LATHE_VM_WORKSPACE_ROOT: '/Users/admin/spec-lathe',
    })!;
    const configuredApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      vmConfig,
      vmService,
    });
    try {
      await configuredApp.ready();
      const environment = await configuredApp.inject({ method: 'GET', url: '/api/environment' });
      expect(environment.statusCode).toBe(200);
      expect(environment.json().environment.vm).toMatchObject({
        configured: true,
        config: {
          provider: 'tart',
          vmName: 'spec-lathe-base',
          sshUser: 'admin',
          workspaceRoot: '/Users/admin/spec-lathe',
        },
        instance: { status: 'stopped' },
      });

      expect(
        (await configuredApp.inject({ method: 'POST', url: '/api/vm/start' })).statusCode,
      ).toBe(200);
      expect(vmService.start).toHaveBeenCalledOnce();
      expect(
        (await configuredApp.inject({ method: 'POST', url: '/api/vm/health' })).statusCode,
      ).toBe(200);
      expect(vmService.health).toHaveBeenCalledOnce();
      expect((await configuredApp.inject({ method: 'POST', url: '/api/vm/stop' })).statusCode).toBe(
        200,
      );
      expect(vmService.stop).toHaveBeenCalledOnce();
    } finally {
      await configuredApp.close();
    }
  });
});
