import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import matter from 'gray-matter';
import { z } from 'zod';
import type { AgentStatus } from '../../shared/status';
import {
  agentTemplateInputSchema,
  createAgentTemplateSchema,
  type AgentTemplateInput,
  type CreateAgentTemplateInput,
} from '../../shared/templates';
import { AppError } from '../errors';

const templateFrontmatterSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/, 'Template key must be lowercase kebab-case'),
  name: z.string().trim().min(1).max(120),
  role: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/, 'Role must be lowercase kebab-case'),
  description: z.string().trim().default(''),
  locked: z.boolean().default(false),
  tools: z.array(z.string().trim().min(1)).default([]),
  permissions: z.array(z.string().trim().min(1)).default([]),
  maxTurns: z.number().int().positive().max(1_000).default(40),
});

export interface AgentTemplate {
  key: string;
  name: string;
  role: string;
  description: string;
  locked: boolean;
  tools: string[];
  permissions: string[];
  maxTurns: number;
  systemPrompt: string;
  hash: string;
  sourcePath: string;
}

export interface RunAgentSnapshot {
  id: string;
  templateKey: string;
  templateName: string;
  displayName: string;
  role: string;
  ordinal: number;
  systemPrompt: string;
  tools: string[];
  permissions: string[];
  maxTurns: number;
  configHash: string;
  sourcePath: string;
  status: AgentStatus;
}

export interface BuildRosterOptions {
  maxAgents?: number;
  idFactory?: () => string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const templateMutationQueues = new Map<string, Promise<void>>();

async function withTemplateMutationLock<T>(
  agentsDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = resolve(agentsDir);
  const previous = templateMutationQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const gate = run.then(
    () => undefined,
    () => undefined,
  );
  templateMutationQueues.set(key, gate);
  try {
    return await run;
  } finally {
    if (templateMutationQueues.get(key) === gate) {
      templateMutationQueues.delete(key);
    }
  }
}

export function parseAgentTemplate(raw: string, sourcePath: string): AgentTemplate {
  const parsed = matter(raw);
  const frontmatter = templateFrontmatterSchema.safeParse(parsed.data);
  if (!frontmatter.success) {
    throw new AppError(
      422,
      'AGENT_TEMPLATE_INVALID',
      `Invalid agent template frontmatter in ${basename(sourcePath)}`,
      frontmatter.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }

  const systemPrompt = parsed.content.trim();
  if (!systemPrompt) {
    throw new AppError(
      422,
      'AGENT_TEMPLATE_EMPTY_PROMPT',
      `Agent template ${basename(sourcePath)} has no system prompt body`,
    );
  }

  return {
    ...frontmatter.data,
    systemPrompt,
    hash: sha256(raw),
    sourcePath,
  };
}

export async function loadAgentTemplates(
  agentsDir: string,
  options: { requirePlanner?: boolean } = {},
): Promise<AgentTemplate[]> {
  let entries;
  try {
    entries = await readdir(agentsDir, { withFileTypes: true });
  } catch (error) {
    throw new AppError(
      500,
      'AGENTS_DIRECTORY_UNREADABLE',
      `Cannot read agents directory: ${agentsDir}`,
      {
        cause: error instanceof Error ? error.message : String(error),
      },
    );
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => join(agentsDir, entry.name))
    .sort();

  if (files.length === 0) {
    throw new AppError(
      422,
      'NO_AGENT_TEMPLATES',
      `No Markdown agent templates found in ${agentsDir}`,
    );
  }

  const templates = await Promise.all(
    files.map(async (file) => parseAgentTemplate(await readFile(file, 'utf8'), file)),
  );

  const keys = new Set<string>();
  for (const template of templates) {
    if (keys.has(template.key)) {
      throw new AppError(
        422,
        'DUPLICATE_AGENT_KEY',
        `Duplicate agent template key: ${template.key}`,
      );
    }
    keys.add(template.key);
  }

  const planners = templates.filter((template) => template.role === 'planner');
  if ((options.requirePlanner ?? true) && planners.length !== 1) {
    throw new AppError(
      422,
      'PLANNER_TEMPLATE_REQUIRED',
      `Exactly one planner template is required; found ${planners.length}`,
    );
  }
  if (planners.length === 1 && !planners[0]?.locked) {
    throw new AppError(
      422,
      'PLANNER_MUST_BE_LOCKED',
      'The planner template must declare locked: true',
    );
  }

  return templates;
}

function templateIssues(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

function parseTemplateInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      422,
      'AGENT_TEMPLATE_INVALID',
      'Invalid agent template',
      templateIssues(parsed.error),
    );
  }
  return parsed.data;
}

function assertConfigurableRole(role: string): void {
  if (role === 'planner') {
    throw new AppError(
      422,
      'PLANNER_TEMPLATE_LOCKED',
      'The planner role is reserved for the locked planner template',
    );
  }
}

function assertEditableTemplate(template: AgentTemplate): void {
  if (template.role === 'planner' || template.locked) {
    throw new AppError(
      409,
      'AGENT_TEMPLATE_LOCKED',
      template.role === 'planner'
        ? 'The planner template is locked and cannot be edited'
        : `Agent template ${template.key} is locked and cannot be edited`,
      { key: template.key },
    );
  }
}

function normalizeTemplateInput(input: AgentTemplateInput): AgentTemplateInput {
  return {
    name: input.name.trim(),
    role: input.role.trim(),
    description: input.description.trim(),
    tools: [...new Set(input.tools.map((tool) => tool.trim()).filter(Boolean))],
    permissions: [
      ...new Set(input.permissions.map((permission) => permission.trim()).filter(Boolean)),
    ],
    maxTurns: input.maxTurns,
    systemPrompt: input.systemPrompt.trim(),
  };
}

function serializeAgentTemplate(input: AgentTemplateInput & { key: string }): string {
  return matter.stringify(`${input.systemPrompt.trim()}\n`, {
    key: input.key,
    name: input.name,
    role: input.role,
    description: input.description,
    locked: false,
    tools: input.tools,
    permissions: input.permissions,
    maxTurns: input.maxTurns,
  });
}

async function writeTemplateAtomically(
  agentsDir: string,
  targetPath: string,
  raw: string,
): Promise<void> {
  await mkdir(agentsDir, { recursive: true });
  const tempPath = join(agentsDir, `.template-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, raw, 'utf8');
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeNewTemplateAtomically(
  agentsDir: string,
  targetPath: string,
  raw: string,
  key: string,
): Promise<void> {
  await mkdir(agentsDir, { recursive: true });
  const tempPath = join(agentsDir, `.template-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, raw, 'utf8');
    try {
      // A hard link creates the destination atomically and fails if it already
      // exists, so creation can never replace an existing template file.
      await link(tempPath, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new AppError(409, 'AGENT_TEMPLATE_EXISTS', `Agent template ${key} already exists`, {
          key,
          path: targetPath,
        });
      }
      throw error;
    }
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function templatePathCollides(templates: AgentTemplate[], targetPath: string): boolean {
  const targetName = basename(targetPath).toLowerCase();
  const resolvedTarget = resolve(targetPath);
  return templates.some((template) => {
    return (
      basename(template.sourcePath).toLowerCase() === targetName ||
      resolve(template.sourcePath) === resolvedTarget
    );
  });
}

export async function createAgentTemplate(
  agentsDir: string,
  input: CreateAgentTemplateInput,
): Promise<AgentTemplate> {
  const parsed = parseTemplateInput(createAgentTemplateSchema, input);
  assertConfigurableRole(parsed.role);
  return withTemplateMutationLock(agentsDir, async () => {
    const existing = await loadAgentTemplates(agentsDir);
    const targetPath = join(agentsDir, `${parsed.key}.md`);
    if (
      existing.some((template) => template.key === parsed.key) ||
      templatePathCollides(existing, targetPath)
    ) {
      throw new AppError(
        409,
        'AGENT_TEMPLATE_EXISTS',
        `Agent template ${parsed.key} already exists`,
        { key: parsed.key, path: targetPath },
      );
    }
    const normalized = normalizeTemplateInput(parsed);
    const raw = serializeAgentTemplate({ ...normalized, key: parsed.key });
    parseAgentTemplate(raw, targetPath);
    await writeNewTemplateAtomically(agentsDir, targetPath, raw, parsed.key);
    const templates = await loadAgentTemplates(agentsDir);
    const created = templates.find((template) => template.key === parsed.key);
    if (!created) throw new Error(`Agent template ${parsed.key} was not found after create`);
    return created;
  });
}

export async function updateAgentTemplate(
  agentsDir: string,
  key: string,
  input: AgentTemplateInput,
): Promise<AgentTemplate> {
  const parsed = parseTemplateInput(agentTemplateInputSchema, input);
  return withTemplateMutationLock(agentsDir, async () => {
    const existing = await loadAgentTemplates(agentsDir);
    const current = existing.find((template) => template.key === key);
    if (!current) {
      throw new AppError(404, 'AGENT_TEMPLATE_NOT_FOUND', `Agent template not found: ${key}`);
    }
    assertEditableTemplate(current);
    assertConfigurableRole(parsed.role);
    const normalized = normalizeTemplateInput(parsed);
    const raw = serializeAgentTemplate({ ...normalized, key: current.key });
    parseAgentTemplate(raw, current.sourcePath);
    await writeTemplateAtomically(agentsDir, current.sourcePath, raw);
    const templates = await loadAgentTemplates(agentsDir);
    const updated = templates.find((template) => template.key === key);
    if (!updated) throw new Error(`Agent template ${key} was not found after update`);
    return updated;
  });
}

export function buildRoster(
  templates: AgentTemplate[],
  counts: Record<string, number>,
  options: BuildRosterOptions = {},
): RunAgentSnapshot[] {
  const maxAgents = Math.min(options.maxAgents ?? 8, 8);
  const idFactory = options.idFactory ?? randomUUID;
  const planner = templates.find((template) => template.role === 'planner');
  if (!planner) {
    throw new AppError(422, 'PLANNER_TEMPLATE_REQUIRED', 'A planner template is required');
  }

  const templateByKey = new Map(templates.map((template) => [template.key, template]));
  for (const [key, count] of Object.entries(counts)) {
    const template = templateByKey.get(key);
    if (!template) {
      throw new AppError(422, 'UNKNOWN_AGENT_TEMPLATE', `Unknown agent template: ${key}`);
    }
    if (!Number.isInteger(count) || count < 0 || count > maxAgents) {
      throw new AppError(
        422,
        'INVALID_AGENT_COUNT',
        `Agent count for ${key} must be an integer between 0 and ${maxAgents}`,
      );
    }
    if (template.role === 'planner' && count !== 1) {
      throw new AppError(
        422,
        'PLANNER_COUNT_FIXED',
        'The planner is mandatory and must have exactly one instance',
      );
    }
  }

  const configurableCounts = Object.entries(counts).filter(([key]) => key !== planner.key);
  const total = 1 + configurableCounts.reduce((sum, [, count]) => sum + count, 0);
  if (total > maxAgents) {
    throw new AppError(
      422,
      'AGENT_LIMIT_EXCEEDED',
      `Configured roster has ${total} agents; the maximum is ${maxAgents}`,
    );
  }

  const roster: RunAgentSnapshot[] = [];
  const addInstances = (template: AgentTemplate, count: number) => {
    for (let ordinal = 1; ordinal <= count; ordinal += 1) {
      roster.push({
        id: idFactory(),
        templateKey: template.key,
        templateName: template.name,
        displayName: template.role === 'planner' ? template.name : `${template.name} ${ordinal}`,
        role: template.role,
        ordinal,
        systemPrompt: template.systemPrompt,
        tools: [...template.tools],
        permissions: [...template.permissions],
        maxTurns: template.maxTurns,
        configHash: template.hash,
        sourcePath: template.sourcePath,
        status: 'idle',
      });
    }
  };

  addInstances(planner, 1);
  for (const [key, count] of configurableCounts) {
    const template = templateByKey.get(key);
    if (template) addInstances(template, count);
  }

  return roster;
}
