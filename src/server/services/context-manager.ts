import { z } from 'zod';
import type {
  ContextCompactionRecord,
  PlannerMessage,
  RunHistoryFilter,
  TaskUsage,
  WorkingNoteRecord,
} from '../../shared/types';
import { AppError } from '../errors';
import type {
  InferenceChatRequest,
  InferenceChatResponse,
  InferenceClient,
  InferenceFunctionTool,
  InferenceMessage,
} from '../inference/types';
import type { Store } from '../persistence/store';
import { errorMessage } from '../vm/errors';

const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD_TOKENS = 4;
const TOOL_OVERHEAD_TOKENS = 8;
const SUMMARY_WRAPPER_TOKENS = 64;

export interface ContextManagementConfig {
  /** Input working-context budget for context sizing (not a per-task budget). */
  maxTokens: number;
  /** Estimated request tokens that trigger automatic context compaction. */
  compactionTriggerTokens: number;
  /** Tokens of recent messages retained verbatim after compaction. */
  recentTokens: number;
  /** Maximum tokens retained for a compaction summary. */
  summaryTokens: number;
  /** Maximum tokens used for a single tool outcome sent back to the model. */
  toolOutputTokens: number;
  /** Maximum tokens of persistent working notes injected into a prompt. */
  notesTokens: number;
}

export const DEFAULT_CONTEXT_MANAGEMENT_CONFIG: ContextManagementConfig = {
  maxTokens: 96_000,
  compactionTriggerTokens: 72_000,
  recentTokens: 24_000,
  summaryTokens: 4_000,
  toolOutputTokens: 4_000,
  notesTokens: 2_000,
};

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function resolveConfig(overrides: Partial<ContextManagementConfig> = {}): ContextManagementConfig {
  const merged: ContextManagementConfig = {
    ...DEFAULT_CONTEXT_MANAGEMENT_CONFIG,
    ...overrides,
  };
  for (const [name, value] of Object.entries(merged)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Context management setting ${name} must be a positive integer`);
    }
  }
  return merged;
}

export function loadContextManagementConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ContextManagementConfig> = {},
): ContextManagementConfig {
  return resolveConfig({
    maxTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_MAX_TOKENS,
      DEFAULT_CONTEXT_MANAGEMENT_CONFIG.maxTokens,
      'SPEC_LATHE_CONTEXT_MAX_TOKENS',
    ),
    compactionTriggerTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_TRIGGER_TOKENS,
      DEFAULT_CONTEXT_MANAGEMENT_CONFIG.compactionTriggerTokens,
      'SPEC_LATHE_CONTEXT_TRIGGER_TOKENS',
    ),
    recentTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_RECENT_TOKENS,
      DEFAULT_CONTEXT_MANAGEMENT_CONFIG.recentTokens,
      'SPEC_LATHE_CONTEXT_RECENT_TOKENS',
    ),
    summaryTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_SUMMARY_TOKENS,
      DEFAULT_CONTEXT_MANAGEMENT_CONFIG.summaryTokens,
      'SPEC_LATHE_CONTEXT_SUMMARY_TOKENS',
    ),
    toolOutputTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_TOOL_OUTPUT_TOKENS,
      DEFAULT_CONTEXT_MANAGEMENT_CONFIG.toolOutputTokens,
      'SPEC_LATHE_CONTEXT_TOOL_OUTPUT_TOKENS',
    ),
    notesTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_NOTES_TOKENS,
      DEFAULT_CONTEXT_MANAGEMENT_CONFIG.notesTokens,
      'SPEC_LATHE_CONTEXT_NOTES_TOKENS',
    ),
    ...overrides,
  });
}

/**
 * Deterministic token estimate used for context sizing. Models do not expose
 * their tokenizer to Spec Lathe, so context management sizes prompts with a
 * conservative characters-per-token heuristic and actual provider usage
 * remains recorded in the usage ledger for observability.
 */
export function estimateTextTokens(text: string | null | undefined): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(message: InferenceMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.content);
  if (message.name) tokens += estimateTextTokens(message.name);
  if (message.toolCallId) tokens += estimateTextTokens(message.toolCallId);
  if (message.toolCalls && message.toolCalls.length > 0) {
    tokens += estimateTextTokens(
      JSON.stringify(
        message.toolCalls.map((call) => ({
          id: call.id,
          name: call.name,
          arguments: call.arguments ?? call.argumentsText,
        })),
      ),
    );
  }
  return tokens;
}

export function estimateMessagesTokens(messages: readonly InferenceMessage[]): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

export function estimateToolsTokens(tools: readonly InferenceFunctionTool[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return estimateTextTokens(JSON.stringify(tools)) + tools.length * TOOL_OVERHEAD_TOKENS;
}

export function estimateRequestTokens(
  messages: readonly InferenceMessage[],
  tools: readonly InferenceFunctionTool[] = [],
): number {
  return estimateMessagesTokens(messages) + estimateToolsTokens(tools);
}

/**
 * Truncates text so its estimated token count does not exceed maxTokens.
 * The default marker is included within the budget.
 */
export function truncateToTokenBudget(
  text: string,
  maxTokens: number,
  marker = '\n...[truncated to fit context token budget]',
): string {
  if (maxTokens <= 0) return '';
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  if (text.length <= maxChars) return text;
  const markerWithSpace = marker.length > 0 ? marker : '';
  const available = Math.max(0, maxChars - markerWithSpace.length);
  if (available === 0) return text.slice(0, maxChars);
  return `${text.slice(0, available).trimEnd()}${markerWithSpace}`;
}

function splitTextByTokenBudget(text: string, maxTokens: number): string[] {
  const maxChars = Math.max(CHARS_PER_TOKEN, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    if (line.length <= maxChars) {
      current = line;
      continue;
    }
    for (let offset = 0; offset < line.length; offset += maxChars) {
      chunks.push(line.slice(offset, offset + maxChars));
    }
  }
  if (current) chunks.push(current);
  return chunks.filter((chunk) => chunk.length > 0);
}

export const contextNoteArgumentsSchema = z
  .object({
    key: z.string().trim().min(1).max(200),
    content: z.string().trim().min(1).max(20_000),
    tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  })
  .strict();

export const contextRecallArgumentsSchema = z
  .object({
    query: z.string().trim().max(2_000).optional(),
    scope: z.enum(['notes', 'history', 'all']).default('all'),
    limit: z.number().int().min(1).max(25).default(10),
  })
  .strict();

export const contextNoteToolDefinition: InferenceFunctionTool = {
  type: 'function',
  function: {
    name: 'context_note',
    description:
      'Create or update a durable persistent working note for this agent. Notes survive context compaction, later turns, and future tasks in this run.',
    parameters: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'Stable note key; reusing a key updates the existing note.',
        },
        content: { type: 'string', description: 'Note content to persist.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags for organizing and recalling notes.',
        },
      },
      required: ['key', 'content'],
      additionalProperties: false,
    },
  },
};

export const contextRecallToolDefinition: InferenceFunctionTool = {
  type: 'function',
  function: {
    name: 'context_recall',
    description:
      'Retrieve relevant persistent working notes and earlier conversation messages, tool calls, agent messages, evidence, and compaction summaries from this run. Original history remains durable after compaction.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords to search for. Omit to retrieve the most recent notes/history.',
        },
        scope: {
          type: 'string',
          enum: ['notes', 'history', 'all'],
          description: 'Limit retrieval to notes, history, or both.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'Maximum number of matches per category.',
        },
      },
      additionalProperties: false,
    },
  },
};

export interface ContextToolOutcome {
  ok: boolean;
  output?: string;
  error?: string;
}

export interface TaskCompactionInput {
  runId: string;
  agentId: string;
  taskId: string;
  attemptId: number;
  sessionId: string;
  messages: InferenceMessage[];
  messageIds: (number | null)[];
  tools: InferenceFunctionTool[];
}

export interface TaskCompactionResult {
  messages: InferenceMessage[];
  messageIds: (number | null)[];
  compacted: boolean;
  compaction: ContextCompactionRecord | null;
  summaryMessage: InferenceMessage | null;
  usage: TaskUsage;
}

export interface PlannerContextInput {
  runId: string;
  agentId: string;
  purpose: 'planner_chat' | 'planner_plan';
  history: PlannerMessage[];
  fixedTokens: number;
  historyBudgetTokens: number;
}

export interface PlannerContextResult {
  summary: string | null;
  summaryMessage: InferenceMessage | null;
  recentPlannerMessages: PlannerMessage[];
  compacted: boolean;
  compaction: ContextCompactionRecord | null;
  tokensBefore: number;
  tokensAfter: number;
}

interface CompactionMessage {
  message: InferenceMessage;
  sourceId: number | null;
}

interface MessageGroup {
  messages: InferenceMessage[];
  sourceIds: (number | null)[];
  tokens: number;
}

function toInferenceMessage(message: {
  role: 'user' | 'assistant';
  content: string;
}): InferenceMessage {
  return { role: message.role, content: message.content };
}

function groupMessagesForCompaction(input: CompactionMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  let index = 0;
  while (index < input.length) {
    const current = input[index]!;
    const groupMessages = [current.message];
    const groupIds = [current.sourceId];
    index += 1;
    if (current.message.role === 'assistant' && (current.message.toolCalls?.length ?? 0) > 0) {
      while (index < input.length && input[index]!.message.role === 'tool') {
        const next = input[index]!;
        groupMessages.push(next.message);
        groupIds.push(next.sourceId);
        index += 1;
      }
    }
    groups.push({
      messages: groupMessages,
      sourceIds: groupIds,
      tokens: estimateMessagesTokens(groupMessages),
    });
  }
  return groups;
}

function selectTrailingGroups(
  groups: MessageGroup[],
  recentTokens: number,
): { tail: MessageGroup[]; compacted: MessageGroup[] } {
  if (groups.length <= 1) return { tail: groups, compacted: [] };
  const tail: MessageGroup[] = [];
  let tokens = 0;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index]!;
    if (tail.length === 0) {
      tail.unshift(group);
      tokens += group.tokens;
      continue;
    }
    if (tokens + group.tokens <= recentTokens) {
      tail.unshift(group);
      tokens += group.tokens;
    } else {
      break;
    }
  }
  return {
    tail,
    compacted: groups.slice(0, groups.length - tail.length),
  };
}

function formatMessageForSummary(message: InferenceMessage): string {
  const content = message.content?.trim() ?? '';
  if (message.role === 'assistant') {
    const calls = (message.toolCalls ?? [])
      .map((call) => {
        const raw =
          call.argumentsText ||
          (call.arguments === undefined ? '' : JSON.stringify(call.arguments));
        return `[tool call ${call.name}: ${truncateToTokenBudget(raw, 400)}]`;
      })
      .join('\n');
    return [`Assistant:`, content, calls].filter(Boolean).join('\n');
  }
  if (message.role === 'tool') {
    return `Tool result (${message.name ?? 'tool'}):\n${content}`;
  }
  if (message.role === 'user') return `User:\n${content}`;
  if (message.role === 'system' || message.role === 'developer') {
    return `System:\n${content}`;
  }
  return content;
}

function formatTranscriptForSummary(messages: InferenceMessage[]): string {
  return messages
    .map(formatMessageForSummary)
    .filter((line) => line.trim().length > 0)
    .join('\n\n');
}

function formatTaskCompactionMessage(summary: string): string {
  return [
    '[Context compaction summary]',
    'Earlier messages in this task were compacted to fit the context window. The original messages, tool calls, and results remain durably stored and can be retrieved with context_recall.',
    '',
    summary,
  ].join('\n');
}

function formatPlannerCompactionMessage(summary: string): string {
  return [
    '[Compacted planner conversation summary]',
    'Earlier planner messages were compacted to fit the context window. The original messages remain durably stored and can be retrieved with context_recall.',
    '',
    summary,
  ].join('\n');
}

function extractThroughMessageId(compaction: ContextCompactionRecord | null): number {
  if (!compaction) return 0;
  const through = compaction.metadata.throughMessageId;
  if (typeof through === 'number' && Number.isInteger(through)) return through;
  return compaction.sourceMessageIds.at(-1) ?? 0;
}

function tokenizeQuery(query: string | undefined): string[] {
  if (!query) return [];
  return query
    .toLowerCase()
    .split(/[^a-z0-9_-]+/i)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
}

function scoreText(text: string, terms: readonly string[]): number {
  if (terms.length === 0) return 0;
  const lower = text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (!lower.includes(term)) continue;
    score += 2;
    const occurrences = lower.split(term).length - 1;
    score += Math.min(occurrences, 5);
  }
  return score;
}

function usageFromResponse(response: InferenceChatResponse): TaskUsage {
  return {
    inputTokens: response.usage.inputTokens,
    outputTokens: response.usage.outputTokens,
    reasoningTokens: response.usage.reasoningTokens ?? 0,
    cachedTokens: response.usage.cachedInputTokens ?? 0,
    totalTokens: response.usage.totalTokens,
  };
}

function emptyTaskUsage(): TaskUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
  };
}

function addTaskUsage(total: TaskUsage, usage: TaskUsage): TaskUsage {
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    reasoningTokens: total.reasoningTokens + usage.reasoningTokens,
    cachedTokens: total.cachedTokens + usage.cachedTokens,
    totalTokens: total.totalTokens + usage.totalTokens,
  };
}

function summarySystemPrompt(summaryTokens: number): string {
  return [
    'You compact working context for an AI software agent so it can continue the same work with a smaller prompt.',
    'Produce a concise, factual handoff summary in plain Markdown with no preamble.',
    'Preserve, when present: the goal and acceptance criteria; user instructions; decisions and rationale; files created or modified and relevant paths; commands run and test results with exit codes; errors, blockers, unresolved issues; identifiers, messages, and next steps.',
    'Do not invent, infer, or embellish facts that are not in the supplied history.',
    `Target under ${Math.max(64, summaryTokens)} tokens.`,
  ].join('\n');
}

export interface ContextManagerOptions {
  store: Store;
  inference: InferenceClient;
  config?: Partial<ContextManagementConfig>;
}

export class ContextManager {
  private readonly store: Store;
  private readonly inference: InferenceClient;
  private readonly resolvedConfig: ContextManagementConfig;

  constructor(options: ContextManagerOptions) {
    this.store = options.store;
    this.inference = options.inference;
    this.resolvedConfig = resolveConfig(options.config);
  }

  get config(): ContextManagementConfig {
    return this.resolvedConfig;
  }

  truncateToolOutput(value: string): string {
    return truncateToTokenBudget(value, this.resolvedConfig.toolOutputTokens);
  }

  formatWorkingNotesForPrompt(runId: string, agentId: string): string {
    const notes = this.store
      .listWorkingNotes(runId, { agentId })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id - left.id);
    if (notes.length === 0) return 'Persistent working notes: (none yet)';
    const lines = [
      'Persistent working notes (durable across turns, tasks, and context compaction):',
    ];
    let remaining = this.resolvedConfig.notesTokens;
    for (const note of notes) {
      const tagPart = note.tags.length > 0 ? ` [${note.tags.join(', ')}]` : '';
      const line = `- ${note.key}${tagPart}: ${note.content}`;
      const lineTokens = estimateTextTokens(line);
      if (lineTokens > remaining) {
        if (lines.length === 1) {
          lines.push(truncateToTokenBudget(line, remaining));
        } else {
          lines.push('- ...additional notes omitted to fit the context budget');
        }
        break;
      }
      lines.push(line);
      remaining -= lineTokens;
    }
    return lines.join('\n');
  }

  executeContextNoteTool(input: {
    runId: string;
    agentId: string;
    taskId?: string | null;
    attemptId?: number | null;
    sessionId?: string | null;
    arguments: unknown;
  }): ContextToolOutcome {
    const parsed = contextNoteArgumentsSchema.safeParse(input.arguments);
    if (!parsed.success) {
      return {
        ok: false,
        error: 'context_note requires a non-empty key and content, with optional string tags',
      };
    }
    const note = this.store.upsertWorkingNote({
      runId: input.runId,
      agentId: input.agentId,
      taskId: input.taskId ?? null,
      attemptId: input.attemptId ?? null,
      sessionId: input.sessionId ?? null,
      key: parsed.data.key,
      content: parsed.data.content,
      tags: parsed.data.tags ?? [],
    });
    this.store.appendEvent({
      runId: input.runId,
      type: 'context.note.saved',
      agentId: input.agentId,
      taskId: input.taskId ?? null,
      payload: {
        noteId: note.id,
        key: note.key,
        tags: note.tags,
      },
    });
    return {
      ok: true,
      output: `Saved persistent working note "${note.key}" (#${note.id}).`,
    };
  }

  executeContextRecallTool(input: {
    runId: string;
    agentId: string;
    includePlannerMessages?: boolean;
    arguments: unknown;
  }): ContextToolOutcome {
    const parsed = contextRecallArgumentsSchema.safeParse(input.arguments ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        error: 'context_recall accepts optional query, scope (notes|history|all), and limit (1-25)',
      };
    }
    const result = this.retrieveContext({
      runId: input.runId,
      agentId: input.agentId,
      query: parsed.data.query,
      scope: parsed.data.scope,
      limit: parsed.data.limit,
      includePlannerMessages: input.includePlannerMessages ?? false,
    });
    this.store.appendEvent({
      runId: input.runId,
      type: 'context.recalled',
      agentId: input.agentId,
      payload: {
        query: parsed.data.query ?? null,
        scope: parsed.data.scope,
        noteCount: result.notes.length,
        historyCount: result.history.length,
      },
    });
    return { ok: true, output: JSON.stringify(result) };
  }

  retrieveContext(input: {
    runId: string;
    agentId: string;
    query?: string;
    scope?: 'notes' | 'history' | 'all';
    limit?: number;
    includePlannerMessages?: boolean;
  }): {
    query: string | null;
    scope: 'notes' | 'history' | 'all';
    notes: Array<{
      id: number;
      key: string;
      content: string;
      tags: string[];
      updatedAt: string;
    }>;
    history: Array<{
      kind: string;
      id: number;
      agentId: string | null;
      taskId: string | null;
      createdAt: string;
      excerpt: string;
    }>;
  } {
    const scope = input.scope ?? 'all';
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 25);
    const terms = tokenizeQuery(input.query);
    const query = input.query?.trim() ? input.query.trim() : null;
    const filter: RunHistoryFilter = { agentId: input.agentId };

    const noteMatches =
      scope === 'history'
        ? []
        : this.store
            .listWorkingNotes(input.runId, filter)
            .map((note) => ({
              note,
              score: scoreText(`${note.key}\n${note.content}\n${note.tags.join(' ')}`, terms),
            }))
            .filter((entry) => terms.length === 0 || entry.score > 0)
            .sort(
              (left, right) =>
                right.score - left.score ||
                right.note.updatedAt.localeCompare(left.note.updatedAt) ||
                right.note.id - left.note.id,
            )
            .slice(0, limit)
            .map((entry) => entry.note);

    const historyCandidates: Array<{
      kind: string;
      id: number;
      agentId: string | null;
      taskId: string | null;
      createdAt: string;
      text: string;
      sortId: number;
    }> = [];

    if (scope !== 'notes') {
      for (const message of this.store.listConversationMessages(input.runId, filter)) {
        if (message.role === 'system' || message.role === 'developer' || message.role === 'tool') {
          continue;
        }
        const text = message.content ?? '';
        if (!text.trim()) continue;
        historyCandidates.push({
          kind: 'message',
          id: message.id,
          agentId: message.agentId,
          taskId: message.taskId,
          createdAt: message.createdAt,
          text: `${message.role}: ${text}`,
          sortId: message.id,
        });
      }
      for (const call of this.store.listToolCalls(input.runId, filter)) {
        const text = [
          call.toolName,
          JSON.stringify(call.arguments ?? {}),
          call.output ?? '',
          call.error ?? '',
        ].join('\n');
        historyCandidates.push({
          kind: 'tool_call',
          id: call.id,
          agentId: call.agentId,
          taskId: call.taskId,
          createdAt: call.startedAt,
          text,
          sortId: call.id,
        });
      }
      for (const message of this.store.listAgentMessages(input.runId, filter)) {
        historyCandidates.push({
          kind: 'agent_message',
          id: message.id,
          agentId: message.senderAgentId,
          taskId: message.taskId,
          createdAt: message.createdAt,
          text: message.content,
          sortId: message.id,
        });
      }
      const tasks = this.store
        .listRunTasks(input.runId)
        .filter((task) => task.assignedAgentId === input.agentId);
      for (const task of tasks) {
        for (const evidence of this.store.listTaskEvidence(task.id)) {
          const text = `${evidence.kind}: ${evidence.summary ?? ''}\n${JSON.stringify(evidence.payload)}`;
          historyCandidates.push({
            kind: 'evidence',
            id: evidence.id,
            agentId: input.agentId,
            taskId: task.id,
            createdAt: evidence.createdAt,
            text,
            sortId: evidence.id,
          });
        }
      }
      for (const compaction of this.store.listContextCompactions(input.runId, filter)) {
        historyCandidates.push({
          kind: 'compaction',
          id: compaction.id,
          agentId: compaction.agentId,
          taskId: compaction.taskId,
          createdAt: compaction.createdAt,
          text: compaction.summary,
          sortId: compaction.id,
        });
      }
      if (input.includePlannerMessages) {
        for (const message of this.store.listPlannerMessages(input.runId)) {
          historyCandidates.push({
            kind: 'planner_message',
            id: message.id,
            agentId: input.agentId,
            taskId: null,
            createdAt: message.createdAt,
            text: `${message.role}: ${message.content}`,
            sortId: message.id,
          });
        }
      }
    }

    const perItemTokens = Math.max(
      64,
      Math.floor((this.resolvedConfig.toolOutputTokens * 0.75) / Math.max(limit, 4)),
    );
    const rankedHistory = historyCandidates
      .map((candidate) => ({
        candidate,
        score: scoreText(candidate.text, terms),
      }))
      .filter((entry) => terms.length === 0 || entry.score > 0)
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.candidate.createdAt.localeCompare(left.candidate.createdAt) ||
          right.candidate.sortId - left.candidate.sortId,
      )
      .slice(0, limit);

    const result = {
      query,
      scope,
      notes: noteMatches.map((note) => ({
        id: note.id,
        key: note.key,
        content: truncateToTokenBudget(note.content, perItemTokens),
        tags: note.tags,
        updatedAt: note.updatedAt,
      })),
      history: rankedHistory.map(({ candidate }) => ({
        kind: candidate.kind,
        id: candidate.id,
        agentId: candidate.agentId,
        taskId: candidate.taskId,
        createdAt: candidate.createdAt,
        excerpt: truncateToTokenBudget(candidate.text, perItemTokens),
      })),
    };

    // Keep the serialized tool output inside the tool output budget.
    while (
      estimateTextTokens(JSON.stringify(result)) > this.resolvedConfig.toolOutputTokens &&
      (result.history.length > 0 || result.notes.length > 0)
    ) {
      if (result.history.length >= result.notes.length) {
        result.history.pop();
      } else {
        result.notes.pop();
      }
    }
    return result;
  }

  async maybeCompactTaskContext(input: TaskCompactionInput): Promise<TaskCompactionResult> {
    const tokensBefore = estimateRequestTokens(input.messages, input.tools);
    if (tokensBefore <= this.resolvedConfig.compactionTriggerTokens) {
      return {
        messages: input.messages,
        messageIds: input.messageIds,
        compacted: false,
        compaction: null,
        summaryMessage: null,
        usage: emptyTaskUsage(),
      };
    }

    let pinnedCount = 0;
    while (
      pinnedCount < input.messages.length &&
      (input.messages[pinnedCount]!.role === 'system' ||
        input.messages[pinnedCount]!.role === 'developer')
    ) {
      pinnedCount += 1;
    }
    const pinned = input.messages.slice(0, pinnedCount);
    const pinnedIds = input.messageIds.slice(0, pinnedCount);
    const compactable: CompactionMessage[] = input.messages
      .slice(pinnedCount)
      .map((message, index) => ({
        message,
        sourceId: input.messageIds[pinnedCount + index] ?? null,
      }));
    const groups = groupMessagesForCompaction(compactable);
    const { tail, compacted } = selectTrailingGroups(groups, this.resolvedConfig.recentTokens);
    if (compacted.length === 0) {
      return {
        messages: input.messages,
        messageIds: input.messageIds,
        compacted: false,
        compaction: null,
        summaryMessage: null,
        usage: emptyTaskUsage(),
      };
    }

    const compactedMessages = compacted.flatMap((group) => group.messages);
    const compactedSourceIds = compacted
      .flatMap((group) => group.sourceIds)
      .filter((id): id is number => typeof id === 'number');
    const summarized = await this.summarizeMessages({
      runId: input.runId,
      agentId: input.agentId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      purpose: 'task',
      messages: compactedMessages,
    });
    const summary = summarized.summary;
    const summaryMessage: InferenceMessage = {
      role: 'user',
      content: formatTaskCompactionMessage(summary),
    };
    const summaryRecord = this.store.appendConversationMessage({
      runId: input.runId,
      agentId: input.agentId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      sessionId: input.sessionId,
      role: 'user',
      content: summaryMessage.content,
    });
    const newMessages = [...pinned, summaryMessage, ...tail.flatMap((group) => group.messages)];
    const newMessageIds = [
      ...pinnedIds,
      summaryRecord.id,
      ...tail.flatMap((group) => group.sourceIds),
    ];
    const tokensAfter = estimateRequestTokens(newMessages, input.tools);
    const compaction = this.store.appendContextCompaction({
      runId: input.runId,
      agentId: input.agentId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      sessionId: input.sessionId,
      scope: 'task',
      summary,
      compactedMessageCount: compactedMessages.length,
      sourceMessageIds: compactedSourceIds,
      tokenCountBefore: tokensBefore,
      tokenCountAfter: tokensAfter,
      metadata: {
        purpose: 'task',
        pinnedMessages: pinned.length,
        retainedMessages: tail.flatMap((group) => group.messages).length,
      },
    });
    this.store.appendEvent({
      runId: input.runId,
      type: 'context.compacted',
      agentId: input.agentId,
      taskId: input.taskId,
      payload: {
        compactionId: compaction.id,
        scope: 'task',
        attemptId: input.attemptId,
        compactedMessages: compactedMessages.length,
        retainedMessages: tail.flatMap((group) => group.messages).length,
        tokensBefore,
        tokensAfter,
      },
    });
    return {
      messages: newMessages,
      messageIds: newMessageIds,
      compacted: true,
      compaction,
      summaryMessage,
      usage: summarized.usage,
    };
  }

  async preparePlannerContext(input: PlannerContextInput): Promise<PlannerContextResult> {
    const latest = this.store.getLatestContextCompaction(input.runId, 'planner');
    const priorSummary = latest?.summary ?? null;
    const throughId = extractThroughMessageId(latest);
    const uncovered = input.history.filter((message) => message.id > throughId);
    const priorSummaryMessage: InferenceMessage | null = priorSummary
      ? { role: 'user', content: formatPlannerCompactionMessage(priorSummary) }
      : null;
    const summaryTokens = priorSummaryMessage ? estimateMessageTokens(priorSummaryMessage) : 0;
    const uncoveredMessages = uncovered.map(toInferenceMessage);
    const uncoveredTokens = estimateMessagesTokens(uncoveredMessages);
    const tokensBefore = input.fixedTokens + summaryTokens + uncoveredTokens;
    const historyInputTokens = summaryTokens + uncoveredTokens;
    const needsCompaction =
      tokensBefore > this.resolvedConfig.compactionTriggerTokens ||
      historyInputTokens > input.historyBudgetTokens;
    const recentBudget = Math.max(
      1,
      Math.min(this.resolvedConfig.recentTokens, Math.floor(input.historyBudgetTokens / 2)),
    );

    if (!needsCompaction) {
      return {
        summary: priorSummary,
        summaryMessage: priorSummaryMessage,
        recentPlannerMessages: uncovered,
        compacted: false,
        compaction: null,
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }

    const { tail, compacted } = selectTrailingGroups(
      groupMessagesForCompaction(
        uncovered.map((message) => ({
          message: toInferenceMessage(message),
          sourceId: message.id,
        })),
      ),
      recentBudget,
    );
    if (compacted.length === 0) {
      return {
        summary: priorSummary,
        summaryMessage: priorSummaryMessage,
        recentPlannerMessages: uncovered,
        compacted: false,
        compaction: null,
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }

    const compactedPlannerMessages = compacted.map((group) => group.messages[0]!);
    // Preserve original planner roles when summarizing (no tool messages exist here).
    const compactedSourceIds = compacted
      .flatMap((group) => group.sourceIds)
      .filter((id): id is number => typeof id === 'number');
    const compactedOrderedMessages = compactedSourceIds
      .map((id) => input.history.find((message) => message.id === id))
      .filter((message): message is PlannerMessage => message !== undefined)
      .map(toInferenceMessage);
    const summarized = await this.summarizeMessages({
      runId: input.runId,
      agentId: input.agentId,
      taskId: null,
      attemptId: null,
      purpose: input.purpose,
      priorSummary,
      messages:
        compactedOrderedMessages.length > 0 ? compactedOrderedMessages : compactedPlannerMessages,
    });
    const summary = summarized.summary;
    const summaryMessage: InferenceMessage = {
      role: 'user',
      content: formatPlannerCompactionMessage(summary),
    };
    const throughMessageId = compactedSourceIds.at(-1) ?? throughId;
    const tailPlannerMessages = tail
      .flatMap((group) => group.sourceIds)
      .filter((id): id is number => typeof id === 'number')
      .map((id) => input.history.find((message) => message.id === id))
      .filter((message): message is PlannerMessage => message !== undefined);
    const tokensAfter =
      input.fixedTokens +
      estimateMessageTokens(summaryMessage) +
      estimateMessagesTokens(tailPlannerMessages.map(toInferenceMessage));
    const compaction = this.store.appendContextCompaction({
      runId: input.runId,
      agentId: input.agentId,
      scope: 'planner',
      summary,
      compactedMessageCount: compactedSourceIds.length,
      sourceMessageIds: compactedSourceIds,
      tokenCountBefore: tokensBefore,
      tokenCountAfter: tokensAfter,
      metadata: {
        purpose: input.purpose,
        throughMessageId,
        previousCompactionId: latest?.id ?? null,
        retainedMessages: tailPlannerMessages.length,
      },
    });
    this.store.appendConversationMessage({
      runId: input.runId,
      agentId: input.agentId,
      role: 'user',
      content: summaryMessage.content,
    });
    this.store.appendEvent({
      runId: input.runId,
      type: 'context.compacted',
      agentId: input.agentId,
      payload: {
        compactionId: compaction.id,
        scope: 'planner',
        purpose: input.purpose,
        compactedMessages: compactedSourceIds.length,
        retainedMessages: tailPlannerMessages.length,
        throughMessageId,
        tokensBefore,
        tokensAfter,
      },
    });
    return {
      summary,
      summaryMessage,
      recentPlannerMessages: tailPlannerMessages,
      compacted: true,
      compaction,
      tokensBefore,
      tokensAfter,
    };
  }

  private async summarizeMessages(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: number | null;
    purpose: string;
    priorSummary?: string | null;
    messages: InferenceMessage[];
  }): Promise<{ summary: string; usage: TaskUsage }> {
    const transcript = formatTranscriptForSummary(input.messages);
    const chunkTokens = Math.max(1024, Math.floor(this.resolvedConfig.maxTokens * 0.55));
    const chunks = splitTextByTokenBudget(transcript || '(no compactable content)', chunkTokens);
    let runningSummary = input.priorSummary?.trim() ?? '';
    let totalUsage = emptyTaskUsage();
    const summaryLimit = Math.max(64, this.resolvedConfig.summaryTokens - SUMMARY_WRAPPER_TOKENS);
    for (const chunk of chunks) {
      const requestMessages: InferenceMessage[] = [
        { role: 'system', content: summarySystemPrompt(summaryLimit) },
        {
          role: 'user',
          content: [
            runningSummary ? `Previous summary:\n${runningSummary}` : 'Previous summary: none.',
            '',
            'New conversation/tool history to incorporate:',
            chunk,
          ].join('\n'),
        },
      ];
      const request: InferenceChatRequest = {
        messages: requestMessages,
        temperature: 0,
      };
      const requestRecord = this.store.beginInferenceRequest({
        runId: input.runId,
        agentId: input.agentId ?? null,
        taskId: input.taskId ?? null,
        attemptId: input.attemptId ?? null,
        purpose: 'context_compaction',
        request,
      });
      const startedAt = Date.now();
      let response: InferenceChatResponse;
      try {
        response = await this.inference.chat(request);
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const message = errorMessage(error);
        this.store.finishInferenceRequest(requestRecord.id, {
          status: 'failed',
          durationMs,
          error: message,
        });
        this.store.appendEvent({
          runId: input.runId,
          type: 'context.compaction_failed',
          agentId: input.agentId ?? null,
          taskId: input.taskId ?? null,
          payload: {
            inferenceRequestId: requestRecord.id,
            purpose: input.purpose,
            error: message,
          },
        });
        throw error;
      }
      const durationMs = Date.now() - startedAt;
      const usage = usageFromResponse(response);
      totalUsage = addTaskUsage(totalUsage, usage);
      this.store.finishInferenceRequest(requestRecord.id, {
        status: 'succeeded',
        response: {
          id: response.id,
          model: response.model,
          content: response.content,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls,
          finishReason: response.finishReason,
          usage: response.usage,
        },
        model: response.model,
        finishReason: response.finishReason,
        usage,
        durationMs,
      });
      this.store.appendUsage({
        runId: input.runId,
        agentId: input.agentId ?? null,
        taskId: input.taskId ?? null,
        model: response.model,
        usage,
        requestDurationMs: durationMs,
      });
      runningSummary = response.content.trim();
      if (!runningSummary) {
        throw new AppError(
          502,
          'CONTEXT_COMPACTION_EMPTY',
          'The context compaction summary was empty',
        );
      }
    }
    return {
      summary: truncateToTokenBudget(runningSummary, summaryLimit),
      usage: totalUsage,
    };
  }
}

export function createContextManager(options: ContextManagerOptions): ContextManager {
  return new ContextManager(options);
}
