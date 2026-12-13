import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanContent } from '../shared/plan';
import { buildApp } from './app';
import { InferenceError } from './inference/errors';
import type { RepositoryInspector } from './services/repository-inspector';
import type {
  InferenceChatRequest,
  InferenceChatResponse,
  InferenceClient,
  InferenceHealth,
  InferenceModel,
} from './inference/types';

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

function chatResponse(
  content: string,
  finishReason: InferenceChatResponse['finishReason'] = 'stop',
): InferenceChatResponse {
  return {
    id: 'chat-response',
    model: 'fake-model',
    content,
    reasoning: null,
    toolCalls: [],
    finishReason,
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    },
  };
}

class FakeInferenceClient implements InferenceClient {
  readonly baseUrl = 'http://fake.local/v1';
  readonly defaultModel = 'fake-model';
  readonly requests: InferenceChatRequest[] = [];
  models: InferenceModel[] = [
    {
      id: 'fake-model',
      capabilities: { structures: false },
    },
  ];
  responses: Array<InferenceChatResponse | Error> = [];

  async health(): Promise<InferenceHealth> {
    return { status: 'ok' };
  }

  async listModels(): Promise<InferenceModel[]> {
    return this.models;
  }

  async chat(request: InferenceChatRequest): Promise<InferenceChatResponse> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (!next) throw new Error('No fake inference response queued');
    if (next instanceof Error) throw next;
    return next;
  }
}

describe('planner chat and plan synthesis', () => {
  let app: FastifyInstance;
  let agentsDir: string;
  let inference: FakeInferenceClient;

  beforeAll(async () => {
    agentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-planner-agents-'));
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
    ]);
  });

  afterAll(async () => {
    await rm(agentsDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    inference = new FakeInferenceClient();
    app = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      inferenceClient: inference,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function startRun() {
    const projectResponse = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        name: 'Planner test',
        prdMarkdown: '# PRD\n\nBuild a thing with approval.',
        repoUrl: 'git@github.com:example/planner-test.git',
      },
    });
    expect(projectResponse.statusCode).toBe(201);
    const project = projectResponse.json().project as { id: string };

    const runResponse = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/runs`,
      payload: { agentCounts: { worker: 1, reviewer: 1 } },
    });
    expect(runResponse.statusCode).toBe(201);
    const run = runResponse.json().run as { id: string };

    const startResponse = await app.inject({
      method: 'POST',
      url: `/api/runs/${run.id}/start`,
    });
    expect(startResponse.statusCode).toBe(200);
    return run.id;
  }

  it('keeps planner chat freeform and includes the PRD and roster in context', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse('What authentication provider should we use?'));

    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/messages`,
      payload: { message: 'What do you need from me?' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.messages).toHaveLength(2);
    expect(body.messages.map((message: { role: string }) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(body.messages[1].content).toContain('authentication provider');

    expect(inference.requests).toHaveLength(1);
    const request = inference.requests[0];
    expect(request?.messages[0]?.role).toBe('system');
    expect(request?.messages[0]?.content).toContain('Build a thing with approval.');
    expect(request?.messages[0]?.content).toContain('git@github.com:example/planner-test.git');
    expect(request?.messages[0]?.content).toContain('role: reviewer');
    expect(request?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: 'What do you need from me?',
    });

    const eventTypes = body.events.map((event: { type: string }) => event.type);
    expect(eventTypes).toContain('planner.chat.completed');
  });

  it('includes bounded repository inspection in planner context', async () => {
    const inspect = vi.fn().mockResolvedValue({
      snapshot: {
        runId: 'run-1',
        workspacePath: '/Users/admin/spec-lathe/runs/run-1/repo',
        baseCommit: 'a'.repeat(40),
        branch: 'main',
        fileCount: 1,
        files: ['src/app.ts'],
        testFiles: [],
        status: '## main...origin/main',
        log: 'abc123 Initial commit',
        diffStat: '',
        readme: '# Test repo',
        manifests: '--- package.json\n{"name":"test"}',
      },
      error: null,
    });
    const inspector = { inspect } as RepositoryInspector;
    const inspectedApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      inferenceClient: inference,
      repositoryInspector: inspector,
    });
    await inspectedApp.ready();

    try {
      const projectResponse = await inspectedApp.inject({
        method: 'POST',
        url: '/api/projects',
        payload: {
          name: 'Inspection test',
          prdMarkdown: '# PRD\n\nBuild a thing.',
          repoUrl: 'git@github.com:example/planner-test.git',
        },
      });
      const project = projectResponse.json().project as { id: string };
      const runResponse = await inspectedApp.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/runs`,
        payload: { agentCounts: { worker: 1, reviewer: 1 } },
      });
      const run = runResponse.json().run as { id: string };
      await inspectedApp.inject({ method: 'POST', url: `/api/runs/${run.id}/start` });
      inference.responses.push(chatResponse('I inspected the repository.'));

      const response = await inspectedApp.inject({
        method: 'POST',
        url: `/api/runs/${run.id}/planner/messages`,
        payload: { message: 'What is in the repository?' },
      });

      expect(response.statusCode).toBe(200);
      const request = inference.requests.at(-1);
      expect(request?.messages[0]?.content).toContain('## Repository inspection');
      expect(request?.messages[0]?.content).toContain('src/app.ts');
      expect(inspect).toHaveBeenCalledWith(run.id);
    } finally {
      await inspectedApp.close();
    }
  });

  it('marks a chat response that hit the output limit', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse('A partial answer', 'length'));

    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/messages`,
      payload: { message: 'Give me a long answer.' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.messages[1].content).toContain('A partial answer');
    expect(body.messages[1].content).toContain(
      '[Response truncated at the model output token limit.]',
    );

    const completed = body.events.find(
      (event: { type: string }) => event.type === 'planner.chat.completed',
    );
    expect(completed.payload.finishReason).toBe('length');
  });

  it('synthesizes a plan in a separate inference call and stores it', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse(JSON.stringify(plan())));

    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/plan`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.run.status).toBe('plan_review');
    expect(body.plan.version).toBe(1);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe('assistant');
    expect(body.messages[0].content).toContain('I drafted plan v1');

    expect(inference.requests).toHaveLength(1);
    const request = inference.requests[0];
    expect(request?.responseFormat).toBeUndefined();
    expect(request?.temperature).toBe(0);
    expect(request?.messages[0]?.content).toContain('Plan JSON Schema');
    expect(request?.messages[0]?.content).toContain('separate synthesis step');
    expect(request?.messages[0]?.content).toContain('integrationPolicy');
    expect(body.plan.integrationPolicy).toBe('auto-merge');

    const eventTypes = body.events.map((event: { type: string }) => event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        'planner.plan.started',
        'planner.plan.attempt',
        'plan.submitted',
        'planner.plan.generated',
      ]),
    );
  });

  it('repairs an invalid JSON response without exposing it in chat', async () => {
    const runId = await startRun();
    inference.responses.push(
      chatResponse('Here is a plan, but not JSON.'),
      chatResponse(`\`\`\`json\n${JSON.stringify(plan())}\n\`\`\``),
    );

    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/plan`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.plan.version).toBe(1);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].content).not.toContain('not JSON');

    expect(inference.requests).toHaveLength(2);
    const retryMessages = inference.requests[1]?.messages ?? [];
    expect(
      retryMessages.some(
        (message) => message.role === 'user' && message.content?.includes('INVALID_JSON'),
      ),
    ).toBe(true);

    const attemptEvents = body.events.filter(
      (event: { type: string }) => event.type === 'planner.plan.attempt',
    );
    expect(attemptEvents).toHaveLength(2);
  });

  it('fails closed after the plan retry budget is exhausted', async () => {
    const runId = await startRun();
    inference.responses.push(
      chatResponse('not json'),
      chatResponse('still not json'),
      chatResponse('still not json either'),
    );

    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/plan`,
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe('PLAN_GENERATION_FAILED');
    expect(response.json().error.details.attempts).toBe(3);

    const detail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(detail.json().plan).toBeNull();
    expect(detail.json().messages).toHaveLength(0);
    const eventTypes = detail.json().events.map((event: { type: string }) => event.type);
    expect(eventTypes).toContain('planner.plan.failed');
  });

  it('falls back to prompt mode when native structured output is rejected', async () => {
    const runId = await startRun();
    inference.models = [
      {
        id: 'fake-model',
        capabilities: { structures: true },
      },
    ];
    inference.responses.push(
      new InferenceError('structured output is not supported by this engine', {
        code: 'TENSORFOLD_HTTP_ERROR',
        status: 400,
      }),
      chatResponse(JSON.stringify(plan())),
    );

    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/plan`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().plan.version).toBe(1);
    expect(inference.requests).toHaveLength(2);
    expect(inference.requests[0]?.responseFormat).toBeDefined();
    expect(inference.requests[1]?.responseFormat).toBeUndefined();

    const eventTypes = response.json().events.map((event: { type: string }) => event.type);
    expect(eventTypes).toContain('planner.plan.native_output_unsupported');
  });
});
