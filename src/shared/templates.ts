import { z } from 'zod';

export const agentTemplateKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/, 'Template key must be lowercase kebab-case');

const agentRoleSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/, 'Role must be lowercase kebab-case');

export const agentTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  role: agentRoleSchema,
  description: z.string().trim().max(2_000).default(''),
  tools: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  permissions: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  maxTurns: z.number().int().positive().max(1_000).default(40),
  systemPrompt: z.string().trim().min(1).max(200_000),
});

export const createAgentTemplateSchema = agentTemplateInputSchema.extend({
  key: agentTemplateKeySchema,
});

export type AgentTemplateInput = z.infer<typeof agentTemplateInputSchema>;
export type CreateAgentTemplateInput = z.infer<typeof createAgentTemplateSchema>;
