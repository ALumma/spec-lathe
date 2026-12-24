import { z } from 'zod';
import type { AgentMessage, RunAgent } from '../../shared/types';
import {
  agentSlotKey,
  parseStoredCommunicationTopology,
  type CommunicationEdge,
} from '../../shared/topology';
import type { InferenceFunctionTool } from '../inference/types';
import type { Store } from '../persistence/store';

export const MAX_AGENT_MESSAGE_LENGTH = 10_000;

export const agentMessageArgumentsSchema = z
  .object({
    recipient: z.string().trim().min(1).max(128),
    message: z.string().trim().min(1).max(MAX_AGENT_MESSAGE_LENGTH),
  })
  .strict();

export const agentMessageToolDefinition: InferenceFunctionTool = {
  type: 'function',
  function: {
    name: 'agent_message',
    description:
      'Send a message to another agent instance permitted by the run communication topology. Only use recipient ids or slots listed as permitted recipients.',
    parameters: {
      type: 'object',
      properties: {
        recipient: {
          type: 'string',
          description: 'Recipient agent id or agent slot key from the permitted recipients list.',
        },
        message: {
          type: 'string',
          description: 'Message content to record and deliver to the recipient.',
        },
      },
      required: ['recipient', 'message'],
      additionalProperties: false,
    },
  },
};

export function agentToolIsEnabled(tools: readonly string[], name: string): boolean {
  const normalized = new Set(tools.map((tool) => tool.replaceAll('.', '_')));
  return normalized.has(name);
}

/**
 * Runtime enforcement uses the latest applied configuration version. Legacy
 * runs created before topology snapshots existed fall back to the run config
 * (which defaults to no permitted edges).
 */
export function getAppliedCommunicationTopology(store: Store, runId: string): CommunicationEdge[] {
  const latest = store.listRunConfigVersions(runId).at(-1);
  if (latest && 'communicationTopology' in latest.config) {
    return parseStoredCommunicationTopology(latest.config.communicationTopology);
  }
  return parseStoredCommunicationTopology(store.getRunConfig(runId)?.communicationTopology);
}

export function resolveAllowedRecipients(
  store: Store,
  runId: string,
  sender: Pick<RunAgent, 'id' | 'templateKey' | 'ordinal'>,
  roster: readonly RunAgent[] = store.listRunAgents(runId),
): RunAgent[] {
  const active = roster.filter((agent) => agent.status !== 'retired');
  const bySlot = new Map<string, RunAgent>();
  for (const agent of active) {
    const slot = agentSlotKey(agent);
    if (!bySlot.has(slot)) bySlot.set(slot, agent);
  }
  const senderSlot = agentSlotKey(sender);
  const recipients = new Map<string, RunAgent>();
  for (const edge of getAppliedCommunicationTopology(store, runId)) {
    if (edge.source !== senderSlot) continue;
    const recipient = bySlot.get(edge.target);
    if (!recipient || recipient.id === sender.id) continue;
    recipients.set(recipient.id, recipient);
  }
  return [...recipients.values()];
}

export function formatCommunicationTopology(
  store: Store,
  runId: string,
  roster: readonly RunAgent[] = store.listRunAgents(runId),
): string {
  const active = roster.filter((agent) => agent.status !== 'retired');
  const bySlot = new Map(active.map((agent) => [agentSlotKey(agent), agent]));
  const edges = getAppliedCommunicationTopology(store, runId);
  if (edges.length === 0) return 'No agent-to-agent communication edges are configured.';
  return edges
    .map((edge) => {
      const source = bySlot.get(edge.source);
      const target = bySlot.get(edge.target);
      if (!source || !target) return null;
      return `- ${source.name} (${edge.source}, id: ${source.id}) -> ${target.name} (${edge.target}, id: ${target.id})`;
    })
    .filter((line): line is string => line !== null)
    .join('\n');
}

export type SendAgentMessageResult =
  { ok: true; message: AgentMessage } | { ok: false; error: string };

export function sendAgentMessage(input: {
  store: Store;
  runId: string;
  sender: Pick<RunAgent, 'id' | 'name' | 'templateKey' | 'ordinal'>;
  recipientRef: string;
  content: string;
  taskId?: string | null;
  attemptId?: number | null;
}): SendAgentMessageResult {
  const { store, runId, sender } = input;
  const roster = store.listRunAgents(runId);
  const active = roster.filter((agent) => agent.status !== 'retired');
  const currentSender = active.find((agent) => agent.id === sender.id);
  if (!currentSender) {
    return { ok: false, error: 'Sender agent is not active in this run' };
  }
  const recipient =
    active.find((agent) => agent.id === input.recipientRef) ??
    active.find((agent) => agentSlotKey(agent) === input.recipientRef);
  if (!recipient) {
    return { ok: false, error: `Recipient agent not found: ${input.recipientRef}` };
  }
  if (recipient.id === currentSender.id) {
    return { ok: false, error: 'COMMUNICATION_NOT_ALLOWED: an agent cannot message itself' };
  }
  const content = input.content.trim();
  if (!content) {
    return { ok: false, error: 'agent_message requires a non-empty message' };
  }
  if (content.length > MAX_AGENT_MESSAGE_LENGTH) {
    return {
      ok: false,
      error: `agent_message content exceeds ${MAX_AGENT_MESSAGE_LENGTH} characters`,
    };
  }
  const allowed = resolveAllowedRecipients(store, runId, currentSender, roster);
  if (!allowed.some((agent) => agent.id === recipient.id)) {
    return {
      ok: false,
      error: `COMMUNICATION_NOT_ALLOWED: no configured topology edge from ${currentSender.name} (${agentSlotKey(currentSender)}) to ${recipient.name} (${agentSlotKey(recipient)})`,
    };
  }
  const message = store.createAgentMessage({
    runId,
    senderAgentId: currentSender.id,
    recipientAgentId: recipient.id,
    taskId: input.taskId ?? null,
    attemptId: input.attemptId ?? null,
    content,
  });
  store.appendEvent({
    runId,
    type: 'agent.message.sent',
    agentId: currentSender.id,
    taskId: input.taskId ?? null,
    payload: {
      messageId: message.id,
      senderAgentId: currentSender.id,
      senderName: currentSender.name,
      recipientAgentId: recipient.id,
      recipientName: recipient.name,
      planTaskId: input.taskId ? (store.getTask(input.taskId)?.planTaskId ?? null) : null,
      content: message.content,
    },
  });
  return { ok: true, message };
}

export function formatInboundAgentMessage(store: Store, message: AgentMessage): string {
  const roster = store.listRunAgents(message.runId);
  const sender = message.senderAgentId
    ? roster.find((agent) => agent.id === message.senderAgentId)
    : null;
  const task = message.taskId ? store.getTask(message.taskId) : null;
  const header = [
    `Agent message from ${sender?.name ?? 'unknown agent'}`,
    message.senderAgentId ? `(${message.senderAgentId})` : null,
    task ? `about task ${task.planTaskId} (${task.title})` : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' ');
  return `${header}:\n${message.content}\n\nReply with agent_message only if a configured topology edge permits it.`;
}

export function markAgentMessagesDelivered(input: {
  store: Store;
  runId: string;
  recipientAgentId: string;
  taskId?: string | null;
  attemptId?: number | null;
  messages: readonly AgentMessage[];
}): void {
  if (input.messages.length === 0) return;
  input.store.markAgentMessagesDelivered(input.messages.map((message) => message.id));
  for (const message of input.messages) {
    input.store.appendEvent({
      runId: input.runId,
      type: 'agent.message.delivered',
      agentId: input.recipientAgentId,
      taskId: input.taskId ?? null,
      payload: {
        messageId: message.id,
        senderAgentId: message.senderAgentId,
        recipientAgentId: input.recipientAgentId,
        attemptId: input.attemptId ?? null,
        planTaskId: input.taskId ? (input.store.getTask(input.taskId)?.planTaskId ?? null) : null,
      },
    });
  }
}
