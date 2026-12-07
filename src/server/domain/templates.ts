import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import matter from 'gray-matter';
import { z } from 'zod';
import type { AgentStatus } from '../../shared/status';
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
