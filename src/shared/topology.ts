import { z } from 'zod';

export const AGENT_SLOT_KEY_PATTERN = /^[a-z][a-z0-9-]*:[1-9][0-9]*$/;

export function isAgentSlotKey(value: string): boolean {
  return AGENT_SLOT_KEY_PATTERN.test(value);
}

export const agentSlotKeySchema = z
  .string()
  .trim()
  .min(3)
  .max(128)
  .regex(AGENT_SLOT_KEY_PATTERN, 'Agent slot keys use template-key:ordinal');

export const communicationEdgeSchema = z
  .object({
    source: agentSlotKeySchema,
    target: agentSlotKeySchema,
  })
  .strict();

export const communicationTopologySchema = z
  .array(communicationEdgeSchema)
  .max(100)
  .superRefine((edges, context) => {
    const seen = new Set<string>();
    edges.forEach((edge, index) => {
      if (edge.source === edge.target) {
        context.addIssue({
          code: 'custom',
          message: 'An agent cannot have a communication edge to itself',
          path: [index],
        });
      }
      const key = `${edge.source}->${edge.target}`;
      if (seen.has(key)) {
        context.addIssue({
          code: 'custom',
          message: 'Duplicate communication edge',
          path: [index],
        });
      }
      seen.add(key);
    });
  });

export type CommunicationEdge = z.infer<typeof communicationEdgeSchema>;

export interface TopologyTemplate {
  key: string;
  name: string;
  role: string;
}

export interface TopologySlot {
  slot: string;
  templateKey: string;
  ordinal: number;
  name: string;
  role: string;
}

export interface ResolvedCommunicationEdge {
  source: string;
  target: string;
  sourceSlot: string;
  targetSlot: string;
}

export interface TopologyAgent {
  id: string;
  templateKey: string;
  ordinal: number;
  status?: string;
}

export function agentSlotKey(agent: { templateKey: string; ordinal: number }): string {
  return `${agent.templateKey}:${agent.ordinal}`;
}

export function canonicalizeCommunicationTopology(
  edges: readonly CommunicationEdge[],
): CommunicationEdge[] {
  const unique = new Map<string, CommunicationEdge>();
  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    unique.set(`${edge.source}->${edge.target}`, {
      source: edge.source,
      target: edge.target,
    });
  }
  return [...unique.values()].sort((left, right) => {
    if (left.source !== right.source) return left.source < right.source ? -1 : 1;
    if (left.target !== right.target) return left.target < right.target ? -1 : 1;
    return 0;
  });
}

/**
 * Reads a topology persisted in run configuration. Invalid or legacy values
 * fail closed to no permitted communication.
 */
export function parseStoredCommunicationTopology(value: unknown): CommunicationEdge[] {
  const parsed = communicationTopologySchema.safeParse(value);
  if (!parsed.success) return [];
  return canonicalizeCommunicationTopology(parsed.data);
}

export function topologySlotsForCounts(
  templates: readonly TopologyTemplate[],
  agentCounts: Record<string, number>,
): TopologySlot[] {
  const slots: TopologySlot[] = [];
  const planner = templates.find((template) => template.role === 'planner');
  if (planner) {
    slots.push({
      slot: `${planner.key}:1`,
      templateKey: planner.key,
      ordinal: 1,
      name: planner.name,
      role: planner.role,
    });
  }
  for (const template of templates) {
    if (template.role === 'planner') continue;
    const raw = agentCounts[template.key] ?? 0;
    const count = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    for (let ordinal = 1; ordinal <= count; ordinal += 1) {
      slots.push({
        slot: `${template.key}:${ordinal}`,
        templateKey: template.key,
        ordinal,
        name: `${template.name} ${ordinal}`,
        role: template.role,
      });
    }
  }
  return slots;
}

export function filterTopologyForSlots(
  edges: readonly CommunicationEdge[],
  slots: readonly Pick<TopologySlot, 'slot'>[],
): CommunicationEdge[] {
  const available = new Set(slots.map((slot) => slot.slot));
  return canonicalizeCommunicationTopology(
    edges.filter((edge) => available.has(edge.source) && available.has(edge.target)),
  );
}

export function resolveCommunicationTopology(
  edges: readonly CommunicationEdge[],
  agents: readonly TopologyAgent[],
): ResolvedCommunicationEdge[] {
  const bySlot = new Map<string, TopologyAgent>();
  for (const agent of agents) {
    if (agent.status === 'retired') continue;
    const slot = agentSlotKey(agent);
    if (!bySlot.has(slot)) bySlot.set(slot, agent);
  }
  return canonicalizeCommunicationTopology(edges).flatMap((edge) => {
    const source = bySlot.get(edge.source);
    const target = bySlot.get(edge.target);
    if (!source || !target) return [];
    return [
      {
        source: source.id,
        target: target.id,
        sourceSlot: edge.source,
        targetSlot: edge.target,
      },
    ];
  });
}
