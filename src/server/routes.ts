import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_BASE_BRANCH,
  gitBranchNameSchema,
  gitHubRemoteUrlSchema,
  repoAccessSchema,
} from '../shared/repository';
import { badRequest } from './errors';
import type { PlannerService } from './services/planner-service';
import type { RunService } from './services/run-service';

const createProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    prdMarkdown: z.string().min(1).max(2_000_000),
    repoUrl: gitHubRemoteUrlSchema,
    baseBranch: gitBranchNameSchema.default(DEFAULT_BASE_BRANCH),
    repoAccess: repoAccessSchema.default('read'),
    credentialRef: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((value) => value || undefined),
  })
  .superRefine((value, context) => {
    if (value.repoAccess === 'write' && !value.credentialRef) {
      context.addIssue({
        code: 'custom',
        path: ['credentialRef'],
        message: 'Write access requires a VM credential reference',
      });
    }
  });

const createRunSchema = z.object({
  agentCounts: z.record(z.string(), z.number().int().min(0).max(8)).default({}),
});

const runIdParamsSchema = z.object({
  id: z.string().uuid(),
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

export async function registerApi(
  app: FastifyInstance,
  service: RunService,
  planner: PlannerService,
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
    return { run: service.startRun(id) };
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

  app.put('/runs/:id/plan', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.submitPlan(id, request.body);
  });

  app.post('/runs/:id/approve', async (request) => {
    const { id } = parse(runIdParamsSchema, request.params, 'run id');
    return service.approvePlan(id);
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
    return { run: service.startExecution(id) };
  });
}
