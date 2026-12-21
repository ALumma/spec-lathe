import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_BASE_BRANCH,
  gitBranchNameSchema,
  gitHubRemoteUrlSchema,
  isValidGitHubPatToken,
  repoAccessSchema,
} from '../shared/repository';
import { AppError, badRequest } from './errors';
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
});

const runIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const questionParamsSchema = z.object({
  id: z.string().uuid(),
  questionId: z.string().trim().min(1).max(64),
});

const projectIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const eventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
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
): Promise<void> {
  app.get('/health', async () => ({
    status: 'ok' as const,
    service: 'spec-lathe',
    time: new Date().toISOString(),
  }));

  app.get('/templates', async () => ({
    templates: await service.listTemplates(),
  }));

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
    return repoCredentials.verify(id);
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
    return repoCredentials.verifyPat(id);
  });

  app.post('/projects/:id/runs', async (request, reply) => {
    const { id } = parse(projectIdParamsSchema, request.params, 'project id');
    const body = parse(createRunSchema, request.body ?? {}, 'run configuration');
    const result = await service.createRun(id, body.agentCounts);
    return reply.code(201).send(result);
  });

  app.get('/active-run', async () => ({
    run: service.getActiveRun(),
  }));

  app.get('/runs/:id', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.getRunDetail(id);
  });

  app.get('/runs/:id/events', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    const query = parse(eventsQuerySchema, request.query, 'event query');
    const detail = service.getRunDetail(id);
    return {
      events: detail.events.filter((event) => event.seq > query.after),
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
    return { run: service.resumeRun(id) };
  });

  app.post('/runs/:id/execution/start', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return { run: await service.startExecution(id) };
  });
}
