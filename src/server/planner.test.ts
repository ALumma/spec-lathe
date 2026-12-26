import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanContent } from '../shared/plan';
import { buildApp } from './app';
import { openDatabase } from './persistence/database';
import { Store } from './persistence/store';
import { PlannerService } from './services/planner-service';
import { RunService } from './services/run-service';
import { ContextManager, estimateRequestTokens } from './services/context-manager';
import { sendAgentMessage } from './services/communication-topology';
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
  tools?: string[];
}): string {
  const tools = options.tools ?? ['shell'];
  return `---
key: ${options.key}
name: ${options.name}
role: ${options.role}
description: Test template
locked: ${options.locked ?? false}
tools:
${tools.map((tool) => `  - ${tool}`).join('\n')}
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

function planWithBlockingQuestions(): PlanContent {
  return {
    ...plan(),
    assumptions: ['Use SQLite for local persistence.'],
    blockingQuestions: [
      {
        id: 'Q-1',
        question: 'Which persistence engine should be used?',
        reason: 'The choice changes the architecture and migration plan.',
        options: ['SQLite', 'Postgres'],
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

function toolCallResponse(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): InferenceChatResponse {
  return {
    id: 'tool-call-response',
    model: 'fake-model',
    content: '',
    reasoning: null,
    toolCalls: calls.map((call) => ({
      id: call.id,
      name: call.name,
      argumentsText: JSON.stringify(call.args),
      arguments: call.args,
      argumentsError: null,
    })),
    finishReason: 'tool_calls',
    usage: {
      inputTokens: 12,
      outputTokens: 4,
      totalTokens: 16,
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

  async function startRun(targetApp: FastifyInstance = app) {
    const projectResponse = await targetApp.inject({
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

    const runResponse = await targetApp.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/runs`,
      payload: { agentCounts: { worker: 1, reviewer: 1 } },
    });
    expect(runResponse.statusCode).toBe(201);
    const run = runResponse.json().run as { id: string };

    const startResponse = await targetApp.inject({
      method: 'POST',
      url: `/api/runs/${run.id}/start`,
    });
    expect(startResponse.statusCode).toBe(200);
    return run.id;
  }

  async function buildAppWithToolInspector(
    runTool: RepositoryInspector['runTool'],
  ): Promise<FastifyInstance> {
    const inspectedApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      inferenceClient: inference,
      repositoryInspector: {
        inspect: vi.fn().mockResolvedValue({ snapshot: null, error: 'inspection unavailable' }),
        runTool,
      },
    });
    await inspectedApp.ready();
    return inspectedApp;
  }

  it('routes planner chat and plan synthesis to the planner inference client', async () => {
    const plannerInference = new FakeInferenceClient();
    plannerInference.responses.push(chatResponse('Planner-only reply.'));
    const workerInference = new FakeInferenceClient();
    const roleApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      plannerInferenceClient: plannerInference,
      workerInferenceClient: workerInference,
    });
    await roleApp.ready();
    try {
      const runId = await startRun(roleApp);
      const response = await roleApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/messages`,
        payload: { message: 'Hello planner' },
      });
      expect(response.statusCode).toBe(200);
      expect(plannerInference.requests).toHaveLength(1);
      expect(workerInference.requests).toHaveLength(0);
    } finally {
      await roleApp.close();
    }
  });

  it('ignores malformed inference environment when clients are injected', async () => {
    vi.stubEnv('PLANNER_INFERENCE_BASE_URL', 'not-a-url');
    vi.stubEnv('PLANNER_INFERENCE_TIMEOUT_MS', 'not-a-number');
    vi.stubEnv('WORKER_INFERENCE_BASE_URL', 'ftp://127.0.0.1:8300/v1');
    vi.stubEnv('WORKER_INFERENCE_TIMEOUT_MS', '0');
    try {
      const legacyInference = new FakeInferenceClient();
      legacyInference.responses.push(chatResponse('Legacy injected reply.'));
      const legacyApp = await buildApp({
        dbPath: ':memory:',
        agentsDir,
        logger: false,
        inferenceClient: legacyInference,
      });
      await legacyApp.ready();
      try {
        const runId = await startRun(legacyApp);
        const response = await legacyApp.inject({
          method: 'POST',
          url: `/api/runs/${runId}/planner/messages`,
          payload: { message: 'Hello legacy client' },
        });
        expect(response.statusCode).toBe(200);
        expect(legacyInference.requests).toHaveLength(1);
      } finally {
        await legacyApp.close();
      }

      const plannerInference = new FakeInferenceClient();
      plannerInference.responses.push(chatResponse('Role client reply.'));
      const workerInference = new FakeInferenceClient();
      const roleApp = await buildApp({
        dbPath: ':memory:',
        agentsDir,
        logger: false,
        plannerInferenceClient: plannerInference,
        workerInferenceClient: workerInference,
      });
      await roleApp.ready();
      try {
        const runId = await startRun(roleApp);
        const response = await roleApp.inject({
          method: 'POST',
          url: `/api/runs/${runId}/planner/messages`,
          payload: { message: 'Hello role clients' },
        });
        expect(response.statusCode).toBe(200);
        expect(plannerInference.requests).toHaveLength(1);
        expect(workerInference.requests).toHaveLength(0);
      } finally {
        await roleApp.close();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not snapshot process env inference when clients are injected without configs', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'spec-lathe-injected-inference-'));
    vi.stubEnv('PLANNER_INFERENCE_BASE_URL', 'http://127.0.0.1:9999/v1');
    vi.stubEnv('PLANNER_INFERENCE_MODEL', 'env-planner-model');
    vi.stubEnv('WORKER_INFERENCE_BASE_URL', 'http://127.0.0.1:9998/v1');
    vi.stubEnv('WORKER_INFERENCE_MODEL', 'env-worker-model');
    try {
      const injectedApp = await buildApp({
        dbPath: join(tempDir, 'injected.db'),
        agentsDir,
        logger: false,
        plannerInferenceClient: new FakeInferenceClient(),
        workerInferenceClient: new FakeInferenceClient(),
      });
      await injectedApp.ready();
      try {
        const projectResponse = await injectedApp.inject({
          method: 'POST',
          url: '/api/projects',
          payload: {
            name: 'Injected snapshot project',
            prdMarkdown: '# PRD',
            repoUrl: 'git@github.com:example/injected-snapshot.git',
          },
        });
        const project = projectResponse.json().project as { id: string };
        const runResponse = await injectedApp.inject({
          method: 'POST',
          url: `/api/projects/${project.id}/runs`,
          payload: { agentCounts: { worker: 1, reviewer: 1 } },
        });
        const run = runResponse.json().run as { id: string };
        const detailResponse = await injectedApp.inject({
          method: 'GET',
          url: `/api/runs/${run.id}`,
        });
        expect(detailResponse.statusCode).toBe(200);
        expect(detailResponse.json().configuration.versions[0].inference).toBeUndefined();
      } finally {
        await injectedApp.close();
      }

      const plannerInference = new FakeInferenceClient();
      const workerInference = new FakeInferenceClient();
      const explicitApp = await buildApp({
        dbPath: join(tempDir, 'explicit.db'),
        agentsDir,
        logger: false,
        plannerInferenceClient: plannerInference,
        workerInferenceClient: workerInference,
        inferenceConfigs: {
          planner: {
            baseUrl: 'http://planner.example/v1',
            timeoutMs: 1000,
            maxTokens: 512,
          },
          worker: {
            baseUrl: 'http://worker.example/v1',
            timeoutMs: 2000,
            maxTokens: 1024,
          },
        },
      });
      await explicitApp.ready();
      try {
        const projectResponse = await explicitApp.inject({
          method: 'POST',
          url: '/api/projects',
          payload: {
            name: 'Explicit snapshot project',
            prdMarkdown: '# PRD',
            repoUrl: 'git@github.com:example/explicit-snapshot.git',
          },
        });
        const project = projectResponse.json().project as { id: string };
        const runResponse = await explicitApp.inject({
          method: 'POST',
          url: `/api/projects/${project.id}/runs`,
          payload: { agentCounts: { worker: 1, reviewer: 1 } },
        });
        const run = runResponse.json().run as { id: string };
        const detailResponse = await explicitApp.inject({
          method: 'GET',
          url: `/api/runs/${run.id}`,
        });
        expect(detailResponse.json().configuration.versions[0].inference).toEqual({
          planner: {
            model: 'fake-model',
            modelSource: 'discovered',
            baseUrl: 'http://planner.example/v1',
            maxTokens: 512,
            timeoutMs: 1000,
          },
          worker: {
            model: 'fake-model',
            modelSource: 'discovered',
            baseUrl: 'http://worker.example/v1',
            maxTokens: 1024,
            timeoutMs: 2000,
          },
        });
      } finally {
        await explicitApp.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('requires explicit inferenceConfigs for partial role-client injection', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'spec-lathe-partial-injection-'));
    try {
      await expect(
        buildApp({
          dbPath: join(tempDir, 'planner-only-missing.db'),
          agentsDir,
          logger: false,
          plannerInferenceClient: new FakeInferenceClient(),
        }),
      ).rejects.toThrow(
        'inferenceConfigs is required when injecting only plannerInferenceClient or workerInferenceClient',
      );
      await expect(
        buildApp({
          dbPath: join(tempDir, 'worker-only-missing.db'),
          agentsDir,
          logger: false,
          workerInferenceClient: new FakeInferenceClient(),
        }),
      ).rejects.toThrow(
        'inferenceConfigs is required when injecting only plannerInferenceClient or workerInferenceClient',
      );

      vi.stubEnv('PLANNER_INFERENCE_BASE_URL', 'not-a-url');
      vi.stubEnv('WORKER_INFERENCE_TIMEOUT_MS', 'invalid');
      const inferenceConfigs = {
        planner: {
          baseUrl: 'http://planner.example/v1',
          model: 'planner-explicit',
          timeoutMs: 1000,
          maxTokens: 512,
        },
        worker: {
          baseUrl: 'http://worker.example/v1',
          model: 'worker-explicit',
          timeoutMs: 2000,
          maxTokens: 1024,
        },
      };
      const expectedInference = {
        planner: {
          model: 'planner-explicit',
          modelSource: 'configured',
          baseUrl: 'http://planner.example/v1',
          maxTokens: 512,
          timeoutMs: 1000,
        },
        worker: {
          model: 'worker-explicit',
          modelSource: 'configured',
          baseUrl: 'http://worker.example/v1',
          maxTokens: 1024,
          timeoutMs: 2000,
        },
      };
      const createRunAndReadInference = async (targetApp: FastifyInstance) => {
        const projectResponse = await targetApp.inject({
          method: 'POST',
          url: '/api/projects',
          payload: {
            name: 'Partial injection project',
            prdMarkdown: '# PRD',
            repoUrl: 'git@github.com:example/partial-injection.git',
          },
        });
        const project = projectResponse.json().project as { id: string };
        const runResponse = await targetApp.inject({
          method: 'POST',
          url: `/api/projects/${project.id}/runs`,
          payload: { agentCounts: { worker: 1, reviewer: 1 } },
        });
        const run = runResponse.json().run as { id: string };
        const detailResponse = await targetApp.inject({
          method: 'GET',
          url: `/api/runs/${run.id}`,
        });
        return detailResponse.json().configuration.versions[0].inference;
      };

      const plannerOnlyApp = await buildApp({
        dbPath: join(tempDir, 'planner-only.db'),
        agentsDir,
        logger: false,
        plannerInferenceClient: new FakeInferenceClient(),
        inferenceConfigs,
      });
      await plannerOnlyApp.ready();
      try {
        expect(await createRunAndReadInference(plannerOnlyApp)).toEqual(expectedInference);
      } finally {
        await plannerOnlyApp.close();
      }

      const workerOnlyApp = await buildApp({
        dbPath: join(tempDir, 'worker-only.db'),
        agentsDir,
        logger: false,
        workerInferenceClient: new FakeInferenceClient(),
        inferenceConfigs,
      });
      await workerOnlyApp.ready();
      try {
        expect(await createRunAndReadInference(workerOnlyApp)).toEqual(expectedInference);
      } finally {
        await workerOnlyApp.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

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
    expect(request?.messages[0]?.content).not.toContain('Use context_note');
    expect(request?.messages[0]?.content).not.toContain('Use context_recall');
    expect(request?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: 'What do you need from me?',
    });

    const eventTypes = body.events.map((event: { type: string }) => event.type);
    expect(eventTypes).toContain('planner.chat.completed');

    const requestsResponse = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/inference-requests`,
    });
    expect(requestsResponse.statusCode).toBe(200);
    expect(requestsResponse.json().inferenceRequests).toEqual([
      expect.objectContaining({
        purpose: 'planner_chat',
        status: 'succeeded',
        model: 'fake-model',
        totalTokens: 15,
        response: expect.objectContaining({
          content: 'What authentication provider should we use?',
        }),
      }),
    ]);
    const historyResponse = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/history`,
    });
    expect(historyResponse.statusCode).toBe(200);
    expect(historyResponse.json()).toMatchObject({
      runId,
      inferenceRequests: [expect.objectContaining({ purpose: 'planner_chat' })],
      usage: [expect.objectContaining({ model: 'fake-model', totalTokens: 15 })],
    });

    const plannerId = body.roster.find((agent: { role: string }) => agent.role === 'planner').id;
    const messagesResponse = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/messages?agentId=${plannerId}`,
    });
    expect(messagesResponse.statusCode).toBe(200);
    const plannerMessages = messagesResponse.json().messages as Array<{
      role: string;
      content: string | null;
      agentId: string;
    }>;
    expect(plannerMessages.map((message) => message.role)).toEqual(['system', 'user', 'assistant']);
    expect(plannerMessages[1]?.content).toBe('What do you need from me?');
    expect(plannerMessages[2]?.content).toContain('authentication provider');
    expect(plannerMessages.every((message) => message.agentId === plannerId)).toBe(true);

    const agentHistory = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/agents/${plannerId}/history`,
    });
    expect(agentHistory.statusCode).toBe(200);
    expect(agentHistory.json().messages).toHaveLength(3);
  });

  it('compacts planner history by token budget and reuses the summary in plan synthesis', async () => {
    const contextApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      inferenceClient: inference,
      contextConfig: {
        maxTokens: 2000,
        compactionTriggerTokens: 100,
        recentTokens: 30,
        summaryTokens: 60,
        toolOutputTokens: 200,
        notesTokens: 60,
      },
    });
    await contextApp.ready();
    try {
      const runId = await startRun(contextApp);
      inference.responses.push(chatResponse('a'.repeat(400)));
      const first = await contextApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/messages`,
        payload: { message: 'First question' },
      });
      expect(first.statusCode).toBe(200);

      inference.responses.push(
        chatResponse('Planner summary of earlier chat.'),
        chatResponse('Short answer.'),
      );
      const second = await contextApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/messages`,
        payload: { message: 'Second question' },
      });
      expect(second.statusCode).toBe(200);
      expect(inference.requests).toHaveLength(3);
      expect(inference.requests[1]?.messages[0]?.content).toContain('You compact working context');
      const secondChatRequest = inference.requests[2]!;
      expect(
        secondChatRequest.messages.some((message) =>
          message.content?.includes('Planner summary of earlier chat.'),
        ),
      ).toBe(true);
      expect(
        secondChatRequest.messages.some((message) => message.content?.includes('First question')),
      ).toBe(false);

      const compactionsResponse = await contextApp.inject({
        method: 'GET',
        url: `/api/runs/${runId}/compactions`,
      });
      expect(compactionsResponse.statusCode).toBe(200);
      expect(compactionsResponse.json().compactions).toEqual([
        expect.objectContaining({
          scope: 'planner',
          summary: 'Planner summary of earlier chat.',
          compactedMessageCount: 2,
        }),
      ]);

      const historyResponse = await contextApp.inject({
        method: 'GET',
        url: `/api/runs/${runId}/history`,
      });
      expect(historyResponse.json().compactions).toHaveLength(1);
      expect(historyResponse.json().workingNotes).toEqual([]);

      const detail = await contextApp.inject({
        method: 'GET',
        url: `/api/runs/${runId}`,
      });
      expect(detail.json().messages.map((message: { role: string }) => message.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
      ]);

      inference.responses.push(chatResponse(JSON.stringify(plan())));
      const planResponse = await contextApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/plan`,
      });
      expect(planResponse.statusCode).toBe(200);
      expect(inference.requests).toHaveLength(4);
      const planRequest = inference.requests[3]!;
      const planUser = planRequest.messages.find((message) => message.role === 'user');
      expect(planUser?.content).toContain('Compacted conversation summary:');
      expect(planUser?.content).toContain('Planner summary of earlier chat.');
      expect(planUser?.content).toContain('Second question');
      expect(planUser?.content).toContain('Short answer.');
      expect(planUser?.content).not.toContain('First question');
    } finally {
      await contextApp.close();
    }
  });

  it('exposes planner context_note and context_recall tools when the template enables them', async () => {
    const toolAgentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-planner-context-tools-'));
    try {
      await Promise.all([
        writeFile(
          join(toolAgentsDir, 'planner.md'),
          templateMarkdown({
            key: 'planner',
            name: 'Planner',
            role: 'planner',
            locked: true,
            tools: ['context_note', 'context_recall'],
          }),
        ),
        writeFile(
          join(toolAgentsDir, 'worker.md'),
          templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
        ),
        writeFile(
          join(toolAgentsDir, 'reviewer.md'),
          templateMarkdown({ key: 'reviewer', name: 'Reviewer', role: 'reviewer' }),
        ),
      ]);
      const toolApp = await buildApp({
        dbPath: ':memory:',
        agentsDir: toolAgentsDir,
        logger: false,
        inferenceClient: inference,
      });
      await toolApp.ready();
      try {
        const runId = await startRun(toolApp);
        inference.responses.push(
          toolCallResponse([
            {
              id: 'note-1',
              name: 'context_note',
              args: { key: 'planner-note', content: 'Remember the planner marker.' },
            },
          ]),
          toolCallResponse([
            {
              id: 'recall-1',
              name: 'context_recall',
              args: { query: 'planner marker', scope: 'all', limit: 5 },
            },
          ]),
          chatResponse('Recalled the planner note.'),
        );
        const response = await toolApp.inject({
          method: 'POST',
          url: `/api/runs/${runId}/planner/messages`,
          payload: { message: 'What did we decide?' },
        });
        expect(response.statusCode).toBe(200);
        expect(inference.requests).toHaveLength(3);
        expect(inference.requests[0]?.tools?.map((tool) => tool.function.name)).toEqual([
          'context_note',
          'context_recall',
        ]);
        const historyResponse = await toolApp.inject({
          method: 'GET',
          url: `/api/runs/${runId}/history`,
        });
        expect(historyResponse.json().workingNotes).toEqual([
          expect.objectContaining({
            key: 'planner-note',
            content: 'Remember the planner marker.',
          }),
        ]);
        const recallCall = historyResponse
          .json()
          .toolCalls.find((call: { toolName: string }) => call.toolName === 'context_recall');
        expect(recallCall?.output).toContain('planner-note');
        expect(inference.requests[1]?.messages[0]?.content).toContain(
          'Remember the planner marker.',
        );
      } finally {
        await toolApp.close();
      }
    } finally {
      await rm(toolAgentsDir, { recursive: true, force: true });
    }
  });

  it('compacts planner tool rounds inside the per-request loop', async () => {
    const runTool = vi.fn().mockResolvedValue({ ok: true, output: 'x'.repeat(4000) });
    const toolApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      inferenceClient: inference,
      repositoryInspector: {
        inspect: vi.fn().mockResolvedValue({ snapshot: null, error: 'inspection unavailable' }),
        runTool,
      },
      contextConfig: {
        maxTokens: 4000,
        compactionTriggerTokens: 500,
        recentTokens: 40,
        summaryTokens: 80,
        toolOutputTokens: 120,
        notesTokens: 60,
      },
    });
    await toolApp.ready();
    try {
      const runId = await startRun(toolApp);
      inference.responses.push(
        toolCallResponse([
          { id: 'call-1', name: 'repo_read', args: { path: 'src/a.ts' } },
          { id: 'call-2', name: 'repo_read', args: { path: 'src/b.ts' } },
        ]),
        toolCallResponse([
          { id: 'call-3', name: 'repo_read', args: { path: 'src/c.ts' } },
          { id: 'call-4', name: 'repo_read', args: { path: 'src/d.ts' } },
        ]),
        chatResponse('Compacted planner tool round summary.'),
        chatResponse('Completed after tool-round compaction.'),
      );

      const response = await toolApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/messages`,
        payload: { message: 'Inspect the files.' },
      });
      expect(response.statusCode).toBe(200);
      expect(inference.requests).toHaveLength(4);
      expect(
        inference.requests.filter((request) =>
          request.messages[0]?.content?.includes('You compact working context'),
        ),
      ).toHaveLength(1);
      const finalRequest = inference.requests[3]!;
      expect(finalRequest.messages[0]?.role).toBe('system');
      expect(finalRequest.messages[1]?.content).toContain('Inspect the files.');
      expect(
        finalRequest.messages.some((message) =>
          message.content?.includes('Compacted planner tool round summary.'),
        ),
      ).toBe(true);
      for (const request of inference.requests) {
        expect(estimateRequestTokens(request.messages, request.tools ?? [])).toBeLessThanOrEqual(
          4000,
        );
      }

      const historyResponse = await toolApp.inject({
        method: 'GET',
        url: `/api/runs/${runId}/history`,
      });
      const history = historyResponse.json();
      expect(history.compactions).toEqual([
        expect.objectContaining({
          scope: 'planner',
          summary: 'Compacted planner tool round summary.',
          metadata: expect.objectContaining({ kind: 'planner_request_summary' }),
        }),
      ]);
      expect(history.toolCalls).toHaveLength(4);
      expect(
        history.messages.some((message: { content: string | null }) =>
          message.content?.includes('Compacted planner tool round summary.'),
        ),
      ).toBe(true);
    } finally {
      await toolApp.close();
    }
  });

  it('maps compaction inference failures during plan context preparation', async () => {
    const contextApp = await buildApp({
      dbPath: ':memory:',
      agentsDir,
      logger: false,
      inferenceClient: inference,
      contextConfig: {
        maxTokens: 6000,
        compactionTriggerTokens: 100,
        recentTokens: 30,
        summaryTokens: 60,
        toolOutputTokens: 200,
        notesTokens: 60,
      },
    });
    await contextApp.ready();
    try {
      const runId = await startRun(contextApp);
      inference.responses.push(chatResponse('ok'));
      const chat = await contextApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/messages`,
        payload: { message: 'q'.repeat(400) },
      });
      expect(chat.statusCode).toBe(200);

      inference.responses.push(
        new InferenceError('TensorFold unavailable', { code: 'TENSORFOLD_UNAVAILABLE' }),
      );
      const planResponse = await contextApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/plan`,
      });
      expect(planResponse.statusCode).toBe(503);
      expect(planResponse.json().error.code).toBe('TENSORFOLD_UNAVAILABLE');
      const detail = await contextApp.inject({
        method: 'GET',
        url: `/api/runs/${runId}`,
      });
      expect(detail.json().plan).toBeNull();
      expect(
        detail
          .json()
          .events.some(
            (event: { type: string; payload: { code?: string; stage?: string } }) =>
              event.type === 'planner.plan.failed' &&
              event.payload.code === 'TENSORFOLD_UNAVAILABLE' &&
              event.payload.stage === 'context_preparation',
          ),
      ).toBe(true);
    } finally {
      await contextApp.close();
    }
  });

  it('does not duplicate reconstructed planner messages across consecutive chat turns', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse('First answer'), chatResponse('Second answer'));

    const first = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/messages`,
      payload: { message: 'First question' },
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/messages`,
      payload: { message: 'Second question' },
    });
    expect(second.statusCode).toBe(200);

    const plannerId = (second.json().roster as Array<{ id: string; role: string }>).find(
      (agent) => agent.role === 'planner',
    )!.id;
    const messagesResponse = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/messages?agentId=${plannerId}`,
    });
    expect(messagesResponse.statusCode).toBe(200);
    const messages = messagesResponse.json().messages as Array<{
      role: string;
      content: string | null;
    }>;
    expect(messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(messages.filter((message) => message.role === 'system')).toHaveLength(1);
    expect(messages.filter((message) => message.content === 'First question')).toHaveLength(1);
    expect(messages.filter((message) => message.content === 'First answer')).toHaveLength(1);
    expect(messages.filter((message) => message.content === 'Second question')).toHaveLength(1);
    expect(messages.filter((message) => message.content === 'Second answer')).toHaveLength(1);

    const agentHistory = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/agents/${plannerId}/history`,
    });
    expect(agentHistory.statusCode).toBe(200);
    expect(agentHistory.json().messages).toHaveLength(5);
  });

  it('does not re-persist prior chat history during plan synthesis', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse('Chat answer'), chatResponse(JSON.stringify(plan())));

    const chat = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/messages`,
      payload: { message: 'Chat question' },
    });
    expect(chat.statusCode).toBe(200);
    const planned = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/plan`,
    });
    expect(planned.statusCode).toBe(200);

    const plannerId = (chat.json().roster as Array<{ id: string; role: string }>).find(
      (agent) => agent.role === 'planner',
    )!.id;
    const messagesResponse = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/messages?agentId=${plannerId}`,
    });
    const messages = messagesResponse.json().messages as Array<{
      role: string;
      content: string | null;
    }>;
    expect(messages.filter((message) => message.role === 'system')).toHaveLength(1);
    expect(messages.filter((message) => message.content === 'Chat question')).toHaveLength(1);
    expect(messages.filter((message) => message.content === 'Chat answer')).toHaveLength(1);
    expect(messages.filter((message) => message.content === 'Chat question')).not.toHaveLength(0);
    expect(
      messages.some(
        (message) =>
          message.role === 'assistant' && message.content?.includes('Build a project intake flow'),
      ),
    ).toBe(true);

    const agentHistory = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/agents/${plannerId}/history`,
    });
    expect(agentHistory.json().messages).toHaveLength(messages.length);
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

  it('lets the planner inspect repository files with read-only tools during chat', async () => {
    const runTool = vi.fn().mockResolvedValue({
      ok: true,
      output: 'export const answer = 42;',
    });
    const inspectedApp = await buildAppWithToolInspector(runTool);

    try {
      const runId = await startRun(inspectedApp);
      inference.responses.push(
        toolCallResponse([
          { id: 'call-1', name: 'repo_read', args: { path: 'src/app.ts' } },
          { id: 'call-2', name: 'repo_search', args: { query: 'answer', path: 'src' } },
        ]),
        chatResponse('The app exports answer 42.'),
      );

      const response = await inspectedApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/messages`,
        payload: { message: 'What does src/app.ts export?' },
      });

      expect(response.statusCode).toBe(200);
      expect(runTool).toHaveBeenNthCalledWith(1, runId, 'repo_read', { path: 'src/app.ts' });
      expect(runTool).toHaveBeenNthCalledWith(2, runId, 'repo_search', {
        query: 'answer',
        path: 'src',
      });
      expect(inference.requests).toHaveLength(2);

      const first = inference.requests[0];
      expect(first?.tools?.map((tool) => tool.function.name)).toEqual([
        'repo_list',
        'repo_read',
        'repo_search',
      ]);
      expect(first?.toolChoice).toBe('auto');

      const second = inference.requests[1];
      const toolMessages = second?.messages.filter((message) => message.role === 'tool') ?? [];
      expect(toolMessages).toHaveLength(2);
      expect(toolMessages[0]).toMatchObject({ name: 'repo_read', toolCallId: 'call-1' });
      expect(JSON.parse(toolMessages[0]?.content ?? '{}')).toMatchObject({
        ok: true,
        output: 'export const answer = 42;',
      });

      const body = response.json();
      expect(body.messages.at(-1).content).toContain('answer 42');
      const eventTypes = body.events.map((event: { type: string }) => event.type);
      expect(eventTypes).toContain('planner.repository.tool');
      expect(eventTypes).toContain('planner.chat.tool_round');
      expect(eventTypes).toContain('planner.chat.completed');

      const plannerId = body.roster.find((agent: { role: string }) => agent.role === 'planner').id;
      const plannerMessagesResponse = await inspectedApp.inject({
        method: 'GET',
        url: `/api/runs/${runId}/messages?agentId=${plannerId}`,
      });
      const plannerMessages = plannerMessagesResponse.json().messages as Array<{
        role: string;
        name: string | null;
        content: string | null;
      }>;
      expect(plannerMessages.map((message) => message.role)).toEqual([
        'system',
        'user',
        'assistant',
        'tool',
        'tool',
        'assistant',
      ]);
      expect(plannerMessages.filter((message) => message.role === 'system')).toHaveLength(1);
      expect(plannerMessages.filter((message) => message.role === 'tool')).toHaveLength(2);
      expect(plannerMessages.at(-1)?.content).toContain('answer 42');
    } finally {
      await inspectedApp.close();
    }
  });

  it('lets the planner inspect repository files before returning the plan artifact', async () => {
    const runTool = vi.fn().mockResolvedValue({
      ok: true,
      output: 'src/app.ts\nsrc/lib/util.ts',
    });
    const inspectedApp = await buildAppWithToolInspector(runTool);

    try {
      const runId = await startRun(inspectedApp);
      inference.responses.push(
        toolCallResponse([{ id: 'call-1', name: 'repo_list', args: { path: 'src' } }]),
        chatResponse(JSON.stringify(plan())),
      );

      const response = await inspectedApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/plan`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().plan.version).toBe(1);
      expect(runTool).toHaveBeenCalledWith(runId, 'repo_list', { path: 'src' });
      expect(inference.requests).toHaveLength(2);
      expect(inference.requests[0]?.tools?.map((tool) => tool.function.name)).toEqual([
        'repo_list',
        'repo_read',
        'repo_search',
      ]);

      const toolMessage = inference.requests[1]?.messages.at(-1);
      expect(toolMessage).toMatchObject({
        role: 'tool',
        name: 'repo_list',
        toolCallId: 'call-1',
      });
      expect(JSON.parse(toolMessage?.content ?? '{}')).toMatchObject({
        ok: true,
        output: 'src/app.ts\nsrc/lib/util.ts',
      });

      const eventTypes = response.json().events.map((event: { type: string }) => event.type);
      expect(eventTypes).toContain('planner.repository.tool');
      expect(eventTypes).toContain('planner.plan.tool_round');
      expect(eventTypes).toContain('planner.plan.generated');
    } finally {
      await inspectedApp.close();
    }
  });

  it('returns planner repository tool failures to the model without crashing', async () => {
    const runTool = vi.fn().mockResolvedValue({
      ok: false,
      error: 'The run workspace is not ready for repository inspection.',
    });
    const inspectedApp = await buildAppWithToolInspector(runTool);

    try {
      const runId = await startRun(inspectedApp);
      inference.responses.push(
        toolCallResponse([{ id: 'call-1', name: 'repo_list', args: {} }]),
        chatResponse('The repository inspection is unavailable.'),
      );

      const response = await inspectedApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/messages`,
        payload: { message: 'List the files.' },
      });

      expect(response.statusCode).toBe(200);
      const toolMessage = inference.requests[1]?.messages.at(-1);
      expect(toolMessage?.role).toBe('tool');
      expect(JSON.parse(toolMessage?.content ?? '{}')).toMatchObject({
        ok: false,
        error: 'The run workspace is not ready for repository inspection.',
      });
      const toolEvent = response
        .json()
        .events.find((event: { type: string }) => event.type === 'planner.repository.tool');
      expect(toolEvent.payload).toMatchObject({ tool: 'repo_list', ok: false });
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
    const requestsResponse = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/inference-requests`,
    });
    expect(requestsResponse.json().inferenceRequests).toEqual([
      expect.objectContaining({ purpose: 'planner_plan', status: 'succeeded' }),
    ]);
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

  it('omits tools for native structured output and enables them on the prompt fallback', async () => {
    const runTool = vi.fn().mockResolvedValue({ ok: true, output: 'export const answer = 42;' });
    const inspectedApp = await buildAppWithToolInspector(runTool);

    try {
      const runId = await startRun(inspectedApp);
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
        toolCallResponse([{ id: 'call-1', name: 'repo_read', args: { path: 'src/app.ts' } }]),
        chatResponse(JSON.stringify(plan())),
      );

      const response = await inspectedApp.inject({
        method: 'POST',
        url: `/api/runs/${runId}/planner/plan`,
      });

      expect(response.statusCode).toBe(200);
      expect(inference.requests).toHaveLength(3);
      expect(inference.requests[0]?.responseFormat).toBeDefined();
      expect(inference.requests[0]?.tools).toBeUndefined();
      expect(inference.requests[0]?.toolChoice).toBeUndefined();
      expect(inference.requests[1]?.responseFormat).toBeUndefined();
      expect(inference.requests[1]?.tools?.map((tool) => tool.function.name)).toEqual([
        'repo_list',
        'repo_read',
        'repo_search',
      ]);
      expect(inference.requests[1]?.toolChoice).toBe('auto');
      expect(runTool).toHaveBeenCalledWith(runId, 'repo_read', { path: 'src/app.ts' });
      expect(response.json().plan.version).toBe(1);
    } finally {
      await inspectedApp.close();
    }
  });

  it('moves a run to awaiting_answers when the plan has blocking questions', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse(JSON.stringify(planWithBlockingQuestions())));

    const drafted = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/plan`,
    });

    expect(drafted.statusCode).toBe(200);
    const draftedBody = drafted.json();
    expect(draftedBody.run.status).toBe('awaiting_answers');
    expect(draftedBody.plan.assumptions).toEqual(['Use SQLite for local persistence.']);
    expect(draftedBody.plan.blockingQuestions).toHaveLength(1);
    expect(draftedBody.unresolvedQuestionIds).toEqual(['Q-1']);
    expect(draftedBody.messages.at(-1).content).toContain('blocking question');
    expect(draftedBody.events.map((event: { type: string }) => event.type)).toContain(
      'run.awaiting_answers',
    );
    const systemPrompt = inference.requests[0]?.messages[0]?.content ?? '';
    expect(systemPrompt).toContain('blockingQuestions');
    expect(systemPrompt).toContain('assumptions');

    const blocked = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/approve`,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('BLOCKING_QUESTIONS_UNRESOLVED');
    expect(blocked.json().error.details.questionIds).toEqual(['Q-1']);
  });

  it('records blocking-question answers and includes them in the next plan redraft', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse(JSON.stringify(planWithBlockingQuestions())));
    await app.inject({ method: 'POST', url: `/api/runs/${runId}/planner/plan` });

    const answered = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/questions/Q-1/answer`,
      payload: { answer: 'Use SQLite' },
    });

    expect(answered.statusCode).toBe(200);
    expect(answered.json().run.status).toBe('plan_review');
    expect(answered.json().unresolvedQuestionIds).toEqual([]);
    expect(answered.json().questionAnswers[0]).toMatchObject({
      questionId: 'Q-1',
      answer: 'Use SQLite',
    });

    const questions = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/questions`,
    });
    expect(questions.statusCode).toBe(200);
    expect(questions.json()).toMatchObject({
      planVersion: 1,
      unresolvedQuestionIds: [],
    });

    inference.responses.push(chatResponse(JSON.stringify(plan())));
    const redrafted = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/planner/plan`,
    });

    expect(redrafted.statusCode).toBe(200);
    expect(redrafted.json().plan.version).toBe(2);
    expect(redrafted.json().run.status).toBe('plan_review');
    const secondRequest = inference.requests.at(-1);
    const userPrompt =
      secondRequest?.messages.find((message) => message.role === 'user')?.content ?? '';
    expect(userPrompt).toContain('User answer: Use SQLite');
  });

  it('allows an explicit override of unresolved blocking questions before approval', async () => {
    const runId = await startRun();
    inference.responses.push(chatResponse(JSON.stringify(planWithBlockingQuestions())));
    await app.inject({ method: 'POST', url: `/api/runs/${runId}/planner/plan` });

    const overridden = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/questions/override`,
      payload: { reason: 'Proceed with SQLite first' },
    });

    expect(overridden.statusCode).toBe(200);
    expect(overridden.json().run.status).toBe('plan_review');
    expect(overridden.json().unresolvedQuestionIds).toEqual([]);
    expect(overridden.json().questionOverride).toMatchObject({
      reason: 'Proceed with SQLite first',
    });
    expect(
      overridden
        .json()
        .events.some(
          (event: { type: string }) => event.type === 'run.blocking_questions_overridden',
        ),
    ).toBe(true);

    const approved = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/approve`,
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().run.status).toBe('approved');
  });
  it('exchanges planner and worker messages under the configured topology', async () => {
    const messagingDir = await mkdtemp(join(tmpdir(), 'spec-lathe-planner-messaging-'));
    await Promise.all([
      writeFile(
        join(messagingDir, 'planner.md'),
        templateMarkdown({
          key: 'planner',
          name: 'Planner',
          role: 'planner',
          locked: true,
          tools: ['shell', 'agent_message'],
        }),
      ),
      writeFile(
        join(messagingDir, 'worker.md'),
        templateMarkdown({
          key: 'worker',
          name: 'Worker',
          role: 'worker',
          tools: ['shell', 'agent_message'],
        }),
      ),
    ]);
    const db = openDatabase(':memory:');
    const store = new Store(db);
    try {
      const localInference = new FakeInferenceClient();
      const runService = new RunService(store, messagingDir);
      const plannerService = new PlannerService(store, runService, localInference);
      const project = runService.createProject({
        name: 'Planner messaging project',
        prdMarkdown: '# PRD\n\nCoordinate agent messages.',
        repoUrl: 'git@github.com:example/planner-messaging.git',
      });
      const created = await runService.createRun(project.id, { worker: 1 }, [
        { source: 'planner:1', target: 'worker:1' },
        { source: 'worker:1', target: 'planner:1' },
      ]);
      const runId = created.run.id;
      await runService.startRun(runId);
      const roster = store.listRunAgents(runId);
      const planner = roster.find((agent) => agent.role === 'planner')!;
      const worker = roster.find((agent) => agent.role === 'worker')!;

      localInference.responses.push(
        toolCallResponse([
          {
            id: 'call-1',
            name: 'agent_message',
            args: { recipient: worker.id, message: 'Check task scope.' },
          },
        ]),
        chatResponse('Message sent.'),
      );
      const afterPlannerSend = await plannerService.chat(runId, 'Coordinate with the worker.');

      expect(afterPlannerSend.agentMessages).toHaveLength(1);
      expect(afterPlannerSend.agentMessages[0]).toMatchObject({
        senderAgentId: planner.id,
        recipientAgentId: worker.id,
        content: 'Check task scope.',
        deliveredAt: null,
      });
      expect(localInference.requests[0]?.tools?.map((tool) => tool.function.name)).toContain(
        'agent_message',
      );
      expect(localInference.requests[0]?.messages[0]?.content).toContain('Communication topology:');

      const workerSend = sendAgentMessage({
        store,
        runId,
        sender: worker,
        recipientRef: 'planner:1',
        content: 'Worker update for planner.',
      });
      expect(workerSend.ok).toBe(true);

      localInference.responses.push(new Error('inference outage'));
      await expect(plannerService.chat(runId, 'Any updates?')).rejects.toThrow('inference outage');
      const pending = store
        .listAgentMessages(runId)
        .find((message) => message.content === 'Worker update for planner.');
      expect(pending?.deliveredAt).toBeNull();
      expect(
        store.listEvents(runId).some((event) => event.type === 'agent.message.delivered'),
      ).toBe(false);

      localInference.responses.push(
        toolCallResponse([
          {
            id: 'call-2',
            name: 'agent_message',
            args: { recipient: worker.id, message: 'Acknowledged.' },
          },
        ]),
        chatResponse('Received worker update.'),
      );
      await plannerService.chat(runId, 'Any updates?');
      const countInbound = (request: (typeof localInference.requests)[number]): number =>
        request.messages.filter(
          (message) =>
            message.role === 'user' &&
            typeof message.content === 'string' &&
            message.content.includes('Agent message from Worker 1') &&
            message.content.includes('Worker update for planner.'),
        ).length;
      const successRequests = localInference.requests.slice(-2);
      expect(successRequests).toHaveLength(2);
      expect(successRequests.every((request) => countInbound(request) === 1)).toBe(true);
      const request = localInference.requests.at(-1)!;
      expect(countInbound(request)).toBe(1);
      const delivered = store
        .listAgentMessages(runId)
        .find((message) => message.content === 'Worker update for planner.');
      expect(delivered?.deliveredAt).toBeTruthy();
      expect(
        store.listEvents(runId).filter((event) => event.type === 'agent.message.delivered'),
      ).toHaveLength(1);
    } finally {
      db.close();
      await rm(messagingDir, { recursive: true, force: true });
    }
  });

  it('persists pending planner messages before compaction summaries and tracks request source IDs', async () => {
    const orderingDir = await mkdtemp(join(tmpdir(), 'spec-lathe-planner-ordering-'));
    await Promise.all([
      writeFile(
        join(orderingDir, 'planner.md'),
        templateMarkdown({
          key: 'planner',
          name: 'Planner',
          role: 'planner',
          locked: true,
          tools: ['shell', 'agent_message'],
        }),
      ),
      writeFile(
        join(orderingDir, 'worker.md'),
        templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
      ),
    ]);
    const db = openDatabase(':memory:');
    const store = new Store(db);
    try {
      const localInference = new FakeInferenceClient();
      const runService = new RunService(store, orderingDir);
      const contextManager = new ContextManager({
        store,
        inference: localInference,
        config: {
          maxTokens: 5000,
          compactionTriggerTokens: 500,
          recentTokens: 40,
          summaryTokens: 80,
          toolOutputTokens: 150,
          notesTokens: 60,
        },
      });
      const plannerService = new PlannerService(
        store,
        runService,
        localInference,
        undefined,
        contextManager,
      );
      const project = runService.createProject({
        name: 'Planner ordering project',
        prdMarkdown: '# PRD\n\nCoordinate pending agent updates.',
        repoUrl: 'git@github.com:example/planner-ordering.git',
      });
      const created = await runService.createRun(project.id, { worker: 1 }, [
        { source: 'worker:1', target: 'planner:1' },
      ]);
      const runId = created.run.id;
      await runService.startRun(runId);
      const roster = store.listRunAgents(runId);
      const planner = roster.find((agent) => agent.role === 'planner')!;
      const worker = roster.find((agent) => agent.role === 'worker')!;
      for (const index of [1, 2]) {
        const sent = sendAgentMessage({
          store,
          runId,
          sender: worker,
          recipientRef: 'planner:1',
          content: `Pending update ${index}: ${'u'.repeat(2000)}`,
        });
        expect(sent.ok).toBe(true);
      }
      localInference.responses.push(
        chatResponse('Pending summary.'),
        chatResponse('Handled pending updates.'),
      );

      await plannerService.chat(runId, 'Coordinate the pending updates.');

      const rows = store.listConversationMessages(runId, { agentId: planner.id });
      const summaryIndex = rows.findIndex((message) =>
        message.content?.includes('Pending summary.'),
      );
      const agentRows = rows
        .map((message, index) => ({ message, index }))
        .filter(({ message }) => message.content?.includes('Agent message from Worker 1'));
      expect(agentRows).toHaveLength(2);
      expect(summaryIndex).toBeGreaterThan(agentRows[1]!.index);
      expect(rows[0]?.role).toBe('system');
      expect(rows[0]!.id).toBeLessThan(rows[1]!.id);
      expect(rows[1]!.id).toBeLessThan(agentRows[0]!.message.id);
      expect(agentRows[0]!.message.id).toBeLessThan(agentRows[1]!.message.id);
      expect(agentRows[1]!.message.id).toBeLessThan(rows[summaryIndex]!.id);

      const compactions = store.listContextCompactions(runId);
      expect(compactions).toHaveLength(1);
      expect(compactions[0]).toMatchObject({
        scope: 'planner',
        metadata: expect.objectContaining({ kind: 'planner_request_summary' }),
      });
      expect(compactions[0]!.compactedMessageCount).toBeGreaterThan(0);
      expect(compactions[0]!.sourceMessageIds).toEqual(
        expect.arrayContaining([agentRows[0]!.message.id, agentRows[1]!.message.id]),
      );
      for (const request of localInference.requests) {
        expect(estimateRequestTokens(request.messages, request.tools ?? [])).toBeLessThanOrEqual(
          5000,
        );
      }
    } finally {
      db.close();
      await rm(orderingDir, { recursive: true, force: true });
    }
  });
});
