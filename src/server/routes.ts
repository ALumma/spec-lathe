import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  environmentVariableNameSchema,
  setEnvironmentSecretSchema,
  setEnvironmentVariableSchema,
} from '../shared/environment';
import {
  DEFAULT_BASE_BRANCH,
  gitBranchNameSchema,
  gitHubRemoteUrlSchema,
  isValidGitHubPatToken,
  repoAccessSchema,
} from '../shared/repository';
import {
  agentTemplateInputSchema,
  agentTemplateKeySchema,
  createAgentTemplateSchema,
} from '../shared/templates';
import { communicationTopologySchema } from '../shared/topology';
import type { RunEvent, RunHistoryFilter } from '../shared/types';
import { AppError, badRequest } from './errors';
import { redactValue } from './redaction';
import type { EnvironmentConfigService } from './services/environment-config-service';
import type { PlannerService } from './services/planner-service';
import type { RepoCredentialService } from './services/repo-credential-service';
import type { RunService } from './services/run-service';

const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(160),
  prdMarkdown: z.string().min(1).max(2_000_000),
  repoUrl: gitHubRemoteUrlSchema,
  baseBranch: gitBranchNameSchema.default(DEFAULT_BASE_BRANCH),
  repoAccess: repoAccessSchema.default('read'),
});

const updateRepositorySchema = z
  .object({
    repoUrl: gitHubRemoteUrlSchema.optional(),
    baseBranch: gitBranchNameSchema.optional(),
    repoAccess: repoAccessSchema.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'At least one repository field is required',
  });

const createRunSchema = z.object({
  agentCounts: z.record(z.string(), z.number().int().min(0).max(8)).default({}),
  communicationTopology: communicationTopologySchema.default([]),
});

const updateRunConfigurationSchema = z
  .object({
    agentCounts: z.record(z.string(), z.number().int().min(0).max(8)).optional(),
    communicationTopology: communicationTopologySchema.optional(),
  })
  .refine((value) => value.agentCounts !== undefined || value.communicationTopology !== undefined, {
    message: 'At least one configuration field is required',
  });

const runIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const templateKeyParamsSchema = z.object({
  key: agentTemplateKeySchema,
});

const environmentVariableParamsSchema = z.object({
  name: environmentVariableNameSchema,
});

const questionParamsSchema = z.object({
  id: z.string().uuid(),
  questionId: z.string().trim().min(1).max(64),
});

const worktreeParamsSchema = z.object({
  id: z.string().uuid(),
  worktreeId: z.string().uuid(),
});

const confirmationParamsSchema = z.object({
  id: z.string().uuid(),
  confirmationId: z.string().uuid(),
});

const projectIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const eventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
});

const historyQuerySchema = z.object({
  agentId: z.string().trim().min(1).max(120).optional(),
  taskId: z.string().trim().min(1).max(120).optional(),
  attemptId: z.coerce.number().int().positive().optional(),
});

const agentHistoryParamsSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string().trim().min(1).max(120),
});

const plannerMessageSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
});

const questionAnswerSchema = z.object({
  answer: z.string().trim().min(1).max(20_000),
});

const questionOverrideSchema = z.object({
  reason: z.string().trim().max(20_000).optional(),
});

const remediationDecisionSchema = z.object({
  reason: z.string().trim().max(20_000).optional(),
});

const completeRunSchema = z.object({
  note: z.string().trim().max(20_000).optional(),
});

const patTokenSchema = z.object({
  token: z.string().trim().min(1).max(500).refine(isValidGitHubPatToken, {
    message: 'Use a fine-grained GitHub token beginning with github_pat_',
  }),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw badRequest(
      'INVALID_REQUEST',
      `Invalid ${label}`,
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  return parsed.data;
}

function toHistoryFilter(query: z.infer<typeof historyQuerySchema>): RunHistoryFilter {
  return {
    ...(query.agentId !== undefined ? { agentId: query.agentId } : {}),
    ...(query.taskId !== undefined ? { taskId: query.taskId } : {}),
    ...(query.attemptId !== undefined ? { attemptId: query.attemptId } : {}),
  };
}

function requireRepoCredentials(credentials: RepoCredentialService | null): RepoCredentialService {
  if (!credentials) {
    throw new AppError(
      503,
      'VM_NOT_CONFIGURED',
      'Tart VM access is not configured; repository credentials are unavailable',
    );
  }
  return credentials;
}

export async function registerApi(
  app: FastifyInstance,
  service: RunService,
  planner: PlannerService,
  credentials: RepoCredentialService | null,
  environment: EnvironmentConfigService,
): Promise<void> {
  const sseClosers = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of [...sseClosers]) close();
  });

  app.get('/health', async () => ({
    status: 'ok' as const,
    service: 'spec-lathe',
    time: new Date().toISOString(),
  }));

  app.get('/environment', async () => ({
    environment: environment.getState(),
  }));

  app.put('/environment/variables/:name', async (request) => {
    const { name } = parse(
      environmentVariableParamsSchema,
      request.params,
      'environment variable name',
    );
    const body = parse(setEnvironmentVariableSchema, request.body, 'environment variable');
    return { environment: await environment.setVariable(name, body.value) };
  });

  app.delete('/environment/variables/:name', async (request) => {
    const { name } = parse(
      environmentVariableParamsSchema,
      request.params,
      'environment variable name',
    );
    return { environment: await environment.deleteVariable(name) };
  });

  app.put('/environment/secrets/:name', async (request) => {
    const { name } = parse(
      environmentVariableParamsSchema,
      request.params,
      'environment secret name',
    );
    const body = parse(setEnvironmentSecretSchema, request.body, 'environment secret');
    return { environment: await environment.setSecret(name, body.value) };
  });

  app.delete('/environment/secrets/:name', async (request) => {
    const { name } = parse(
      environmentVariableParamsSchema,
      request.params,
      'environment secret name',
    );
    return { environment: await environment.deleteSecret(name) };
  });

  app.post('/vm/start', async () => ({
    environment: await environment.startVm(),
  }));

  app.post('/vm/stop', async () => ({
    environment: await environment.stopVm(),
  }));

  app.post('/vm/health', async () => ({
    environment: await environment.checkVmHealth(),
  }));

  app.get('/templates', async () => ({
    templates: await service.listTemplates(),
  }));

  app.post('/templates', async (request, reply) => {
    const body = parse(createAgentTemplateSchema, request.body, 'agent template');
    const template = await service.createTemplate(body);
    return reply.code(201).send({ template });
  });

  app.put('/templates/:key', async (request) => {
    const { key } = parse(templateKeyParamsSchema, request.params, 'template key');
    const body = parse(agentTemplateInputSchema, request.body, 'agent template');
    return { template: await service.updateTemplate(key, body) };
  });

  app.get('/projects', async () => ({
    projects: service.listProjects(),
  }));

  app.post('/projects', async (request, reply) => {
    const body = parse(createProjectSchema, request.body, 'project');
    const project = service.createProject(body);
    return reply.code(201).send({ project });
  });

  app.get('/projects/:id', async (request) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    return service.getProjectDetail(id);
  });

  app.patch('/projects/:id/repository', async (request) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    const body = parse(updateRepositorySchema, request.body, 'repository settings');
    return service.updateRepository(id, body);
  });

  app.post('/projects/:id/repository/credential', async (request) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    const repoCredentials = requireRepoCredentials(credentials);
    return { credential: await repoCredentials.generate(id) };
  });

  app.post('/projects/:id/repository/verify', async (request) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    const repoCredentials = requireRepoCredentials(credentials);
    const result = await repoCredentials.verify(id);
    return {
      credential: redactValue(result.credential),
      verification: redactValue(result.verification),
    };
  });

  app.put('/projects/:id/repository/credential/pat', async (request) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    const body = parse(patTokenSchema, request.body, 'GitHub token');
    const repoCredentials = requireRepoCredentials(credentials);
    return { credential: await repoCredentials.configurePat(id, body.token) };
  });

  app.post('/projects/:id/repository/credential/pat/verify', async (request) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    const repoCredentials = requireRepoCredentials(credentials);
    const result = await repoCredentials.verifyPat(id);
    return {
      credential: redactValue(result.credential),
      verification: redactValue(result.verification),
    };
  });

  app.post('/projects/:id/runs', async (request, reply) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    const body = parse(createRunSchema, request.body ?? {}, 'run configuration');
    const result = await service.createRun(id, body.agentCounts, body.communicationTopology);
    return reply.code(201).send(result);
  });

  app.get('/active-run', async () => ({
    run: service.getActiveRun(),
  }));

  app.get('/runs/:id', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.getRunDetail(id);
  });

  app.get('/runs/:id/report', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.getRunReport(id);
  });

  app.put('/runs/:id/configuration', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const body = parse(updateRunConfigurationSchema, request.body, 'run configuration');
    return service.updateRunConfiguration(id, body);
  });

  app.get('/runs/:id/events', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(eventsQuerySchema, request.query, 'event query');
    const detail = service.getRunDetail(id);
    return {
      events: detail.events.filter((event) => event.seq > query.after),
    };
  });

  app.get('/runs/:id/events/stream', async (request, reply) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(eventsQuerySchema, request.query, 'event query');
    let after = query.after;
    const lastEventId = request.headers['last-event-id'];
    if (typeof lastEventId === 'string' && /^\d+$/.test(lastEventId.trim())) {
      after = Math.max(after, Number(lastEventId.trim()));
    }
    service.getRunRecord(id);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    raw.write('retry: 2000\n\n');

    let closed = false;
    let lastSeq = after;
    let unsubscribe: () => void = () => undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let closeStream: () => void = () => undefined;
    const cleanup = (endResponse = false) => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe();
      sseClosers.delete(closeStream);
      if (endResponse && !raw.destroyed) {
        const socket = raw.socket;
        try {
          raw.end();
        } catch {
          // The response socket may already be closed.
        }
        try {
          socket?.destroy();
        } catch {
          // The response socket may already be closed.
        }
      }
    };
    closeStream = () => cleanup(true);
    sseClosers.add(closeStream);
    const writeEvent = (event: RunEvent) => {
      if (closed || event.seq <= lastSeq) return;
      lastSeq = event.seq;
      try {
        raw.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        cleanup();
      }
    };

    request.raw.on('close', () => cleanup());
    raw.on('error', () => cleanup());
    unsubscribe = service.subscribeRunEvents(id, writeEvent);
    if (closed) {
      unsubscribe();
      return reply;
    }

    try {
      let cursor = after;
      while (!closed) {
        const batch = service.listRunEvents(id, cursor, 1_000);
        for (const event of batch) {
          writeEvent(event);
          if (closed) break;
        }
        if (closed || batch.length < 1_000) break;
        cursor = batch[batch.length - 1]!.seq;
      }
    } catch {
      cleanup();
      raw.end();
      return reply;
    }

    heartbeat = setInterval(() => {
      if (closed) return;
      try {
        raw.write(': heartbeat\n\n');
      } catch {
        cleanup();
      }
    }, 15_000);
    heartbeat.unref?.();
    return reply;
  });

  app.get('/runs/:id/history', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return service.getExecutionHistory(id, toHistoryFilter(query));
  });

  app.get('/runs/:id/inference-requests', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { inferenceRequests: service.listInferenceRequests(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/messages', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { messages: service.listConversationMessages(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/agent-messages', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { messages: service.listAgentMessages(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/tool-calls', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { toolCalls: service.listToolCalls(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/terminal', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { terminalCommands: service.listTerminalCommands(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/checkpoints', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { checkpoints: service.listCheckpoints(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/artifacts', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { artifacts: service.listArtifacts(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/compactions', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { compactions: service.listContextCompactions(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/working-notes', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { notes: service.listWorkingNotes(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/notes', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(historyQuerySchema, request.query, 'history query');
    return { notes: service.listWorkingNotes(id, toHistoryFilter(query)) };
  });

  app.get('/runs/:id/usage', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return { usage: service.listUsage(id) };
  });

  app.get('/runs/:id/agents/:agentId/history', async (request) => {
    const { id, agentId } = parse(agentHistoryParamsSchema, request.params, 'agent history');
    return {
      agentId,
      ...service.getExecutionHistory(id, { agentId }),
    };
  });

  app.post('/runs/:id/start', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return { run: await service.startRun(id) };
  });

  app.post('/runs/:id/planner/messages', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const body = parse(plannerMessageSchema, request.body, 'planner message');
    return planner.chat(id, body.message);
  });

  app.post('/runs/:id/planner/plan', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return planner.generatePlan(id);
  });

  app.get('/runs/:id/questions', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.getQuestionState(id);
  });

  app.post('/runs/:id/questions/override', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const body = parse(questionOverrideSchema, request.body ?? {}, 'question override');
    return service.overrideBlockingQuestions(id, body.reason);
  });

  app.post('/runs/:id/questions/:questionId/answer', async (request) => {
    const { id, questionId } = parse(questionParamsSchema, request.params, 'question answer');
    const body = parse(questionAnswerSchema, request.body, 'question answer');
    return service.answerBlockingQuestion(id, questionId, body.answer);
  });

  app.put('/runs/:id/plan', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.submitPlan(id, request.body);
  });

  app.post('/runs/:id/approve', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.approvePlan(id);
  });

  app.post('/runs/:id/remediation/proceed-without-auto-merge', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const body = parse(remediationDecisionSchema, request.body ?? {}, 'remediation decision');
    return service.proceedWithoutAutoMerge(id, body.reason);
  });

  app.post('/runs/:id/stop', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return { run: service.stopRun(id) };
  });

  app.post('/runs/:id/resume', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return { run: await service.resumeRun(id) };
  });

  app.post('/runs/:id/execution/start', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return { run: await service.startExecution(id) };
  });

  app.post('/runs/:id/complete', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const body = parse(completeRunSchema, request.body ?? {}, 'completion acceptance');
    return service.completeRun(id, body.note);
  });

  app.post('/runs/:id/worktrees/:worktreeId/cleanup-confirmations', async (request) => {
    const { id, worktreeId } = parse(worktreeParamsSchema, request.params, 'worktree cleanup');
    return { confirmation: service.requestWorktreeCleanup(id, worktreeId) };
  });

  app.post('/runs/:id/confirmations/:confirmationId/confirm', async (request) => {
    const { id, confirmationId } = parse(confirmationParamsSchema, request.params, 'confirmation');
    return service.confirmRunConfirmation(id, confirmationId);
  });

  app.post('/runs/:id/confirmations/:confirmationId/cancel', async (request) => {
    const { id, confirmationId } = parse(confirmationParamsSchema, request.params, 'confirmation');
    return { confirmation: service.cancelRunConfirmation(id, confirmationId) };
  });

  app.post('/runs/:id/integration/retry', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.retryFinalization(id);
  });
}
