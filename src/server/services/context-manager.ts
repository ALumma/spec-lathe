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
  InferenceToolCall,
} from '../inference/types';
import type { Store } from '../persistence/store';
import { errorMessage } from '../vm/errors';

const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD_TOKENS = 4;
const TOOL_OVERHEAD_TOKENS = 8;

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

const MIN_SUMMARY_TOKENS = 32;

function positiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function derivedDefaults(maxTokens: number): Omit<ContextManagementConfig, 'maxTokens'> {
  return {
    compactionTriggerTokens: Math.max(1, Math.floor(maxTokens * 0.75)),
    recentTokens: Math.max(1, Math.floor(maxTokens * 0.25)),
    summaryTokens: Math.max(MIN_SUMMARY_TOKENS, Math.floor(maxTokens / 24)),
    toolOutputTokens: Math.max(1, Math.floor(maxTokens / 24)),
    notesTokens: Math.max(1, Math.floor(maxTokens / 48)),
  };
}

function resolveConfig(overrides: Partial<ContextManagementConfig> = {}): ContextManagementConfig {
  const maxTokens = overrides.maxTokens ?? DEFAULT_CONTEXT_MANAGEMENT_CONFIG.maxTokens;
  const derived = derivedDefaults(maxTokens);
  const merged: ContextManagementConfig = {
    maxTokens,
    compactionTriggerTokens:
      overrides.compactionTriggerTokens ?? Math.min(derived.compactionTriggerTokens, maxTokens),
    recentTokens: overrides.recentTokens ?? derived.recentTokens,
    summaryTokens:
      overrides.summaryTokens ??
      Math.min(derived.summaryTokens, Math.max(MIN_SUMMARY_TOKENS, maxTokens - 1)),
    toolOutputTokens: overrides.toolOutputTokens ?? derived.toolOutputTokens,
    notesTokens: overrides.notesTokens ?? derived.notesTokens,
  };
  for (const [name, value] of Object.entries(merged)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Context management setting ${name} must be a positive integer`);
    }
  }
  if (merged.maxTokens < 128) {
    throw new Error('Context management setting maxTokens must be at least 128 tokens');
  }
  if (merged.summaryTokens < MIN_SUMMARY_TOKENS) {
    throw new Error(
      `Context management setting summaryTokens must be at least ${MIN_SUMMARY_TOKENS} tokens to include the compaction marker`,
    );
  }
  if (merged.compactionTriggerTokens > merged.maxTokens) {
    throw new Error(
      'Context management setting compactionTriggerTokens must be less than or equal to maxTokens',
    );
  }
  if (merged.recentTokens >= merged.compactionTriggerTokens) {
    throw new Error(
      'Context management setting recentTokens must be less than compactionTriggerTokens',
    );
  }
  if (merged.summaryTokens + merged.recentTokens >= merged.compactionTriggerTokens) {
    throw new Error(
      'Context management settings summaryTokens + recentTokens must be less than compactionTriggerTokens',
    );
  }
  if (merged.toolOutputTokens > merged.maxTokens) {
    throw new Error('Context management setting toolOutputTokens must not exceed maxTokens');
  }
  if (merged.notesTokens > merged.maxTokens) {
    throw new Error('Context management setting notesTokens must not exceed maxTokens');
  }
  return merged;
}

export function loadContextManagementConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ContextManagementConfig> = {},
): ContextManagementConfig {
  const envValues: Partial<ContextManagementConfig> = {
    maxTokens: positiveInteger(env.SPEC_LATHE_CONTEXT_MAX_TOKENS, 'SPEC_LATHE_CONTEXT_MAX_TOKENS'),
    compactionTriggerTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_TRIGGER_TOKENS,
      'SPEC_LATHE_CONTEXT_TRIGGER_TOKENS',
    ),
    recentTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_RECENT_TOKENS,
      'SPEC_LATHE_CONTEXT_RECENT_TOKENS',
    ),
    summaryTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_SUMMARY_TOKENS,
      'SPEC_LATHE_CONTEXT_SUMMARY_TOKENS',
    ),
    toolOutputTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_TOOL_OUTPUT_TOKENS,
      'SPEC_LATHE_CONTEXT_TOOL_OUTPUT_TOKENS',
    ),
    notesTokens: positiveInteger(
      env.SPEC_LATHE_CONTEXT_NOTES_TOKENS,
      'SPEC_LATHE_CONTEXT_NOTES_TOKENS',
    ),
  };
  const merged: Partial<ContextManagementConfig> = {};
  for (const key of Object.keys(envValues) as (keyof ContextManagementConfig)[]) {
    const value = overrides[key] ?? envValues[key];
    if (value !== undefined) {
      (merged as Record<string, number>)[key] = value;
    }
  }
  return resolveConfig(merged);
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

function toolCallArgumentsText(call: InferenceToolCall): string {
  if (typeof call.argumentsText === 'string' && call.argumentsText.length > 0) {
    return call.argumentsText;
  }
  return JSON.stringify(call.arguments ?? {});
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
          arguments: toolCallArgumentsText(call),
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

export function contextToolsFitBudget(
  tools: readonly InferenceFunctionTool[] | undefined,
  maxTokens: number,
): boolean {
  return estimateToolsTokens(tools) + MESSAGE_OVERHEAD_TOKENS <= maxTokens;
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

function consumeTextChunk(text: string, maxTokens: number): { chunk: string; rest: string } {
  const maxChars = Math.max(1, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) return { chunk: text, rest: '' };
  const slice = text.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf('\n');
  const cut = lastNewline >= Math.floor(maxChars * 0.5) ? lastNewline : maxChars;
  const chunk = text.slice(0, Math.max(1, cut));
  const rest = text.slice(Math.max(1, cut)).replace(/^\n+/, '');
  return { chunk, rest };
}

function collectStringTargets(
  value: unknown,
  path: (string | number)[],
  out: Array<{ path: (string | number)[]; value: string }>,
): void {
  if (typeof value === 'string') {
    out.push({ path: [...path], value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectStringTargets(item, [...path, index], out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      collectStringTargets(child, [...path, key], out);
    }
  }
}

function setValueAtPath(root: unknown, path: (string | number)[], value: unknown): void {
  if (path.length === 0) return;
  let current: unknown = root;
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index]!;
    if (current === null || typeof current !== 'object') return;
    current = (current as Record<string | number, unknown>)[segment];
  }
  const last = path.at(-1)!;
  if (current !== null && typeof current === 'object') {
    (current as Record<string | number, unknown>)[last] = value;
  }
}

function dropOneJsonMember(root: unknown): boolean {
  interface Candidate {
    parent: Record<string, unknown> | unknown[];
    key: string | number;
    size: number;
    essential: boolean;
  }
  const candidates: Candidate[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        if (item !== null && typeof item === 'object') visit(item);
        candidates.push({
          parent: node,
          key: index,
          size: JSON.stringify(item).length,
          essential: false,
        });
      });
      return;
    }
    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        candidates.push({
          parent: node as Record<string, unknown>,
          key,
          size: JSON.stringify(child).length,
          essential: key === 'ok',
        });
        if (child !== null && typeof child === 'object') visit(child);
      }
    }
  };
  visit(root);
  if (candidates.length === 0) return false;
  const nonEssential = candidates.filter((candidate) => !candidate.essential);
  const pool = nonEssential.length > 0 ? nonEssential : candidates;
  pool.sort((left, right) => right.size - left.size);
  const chosen = pool[0]!;
  if (Array.isArray(chosen.parent)) {
    chosen.parent.splice(chosen.key as number, 1);
  } else {
    delete chosen.parent[String(chosen.key)];
  }
  return true;
}

/**
 * Serializes a JSON-compatible value and enforces the token budget on the
 * final serialized JSON (including escaping and wrapper overhead). It keeps
 * valid JSON by shrinking or dropping string leaves, then progressively
 * dropping optional fields/array items if the JSON skeleton itself is too
 * large for the budget.
 */
export function serializeValueWithinTokenBudget(
  value: unknown,
  maxTokens: number,
  marker = '...[truncated to fit context token budget]',
): string {
  const initial = JSON.stringify(value);
  const maxChars = Math.max(1, maxTokens * CHARS_PER_TOKEN);
  if (initial.length <= maxChars) return initial;
  let parsed: unknown;
  try {
    parsed = JSON.parse(initial) as unknown;
  } catch {
    parsed = null;
  }
  for (let iteration = 0; iteration < 2000; iteration += 1) {
    const serialized = JSON.stringify(parsed);
    if (serialized.length <= maxChars) return serialized;
    const strings: Array<{ path: (string | number)[]; value: string }> = [];
    collectStringTargets(parsed, [], strings);
    strings.sort((left, right) => right.value.length - left.value.length);
    const target = strings.find((entry) => entry.value.length > 0);
    if (target) {
      const overflow = serialized.length - maxChars;
      const withMarkerLength = Math.max(
        0,
        target.value.length - overflow - Math.min(marker.length, target.value.length),
      );
      let nextValue: string;
      if (withMarkerLength > 0) {
        nextValue = `${target.value.slice(0, withMarkerLength).trimEnd()}${marker}`;
      } else {
        nextValue = target.value.slice(0, Math.max(0, target.value.length - Math.max(1, overflow)));
      }
      if (nextValue.length >= target.value.length) {
        nextValue = target.value.length <= 1 ? '' : target.value.slice(0, target.value.length - 1);
      }
      setValueAtPath(parsed, target.path, nextValue);
      continue;
    }
    if (!dropOneJsonMember(parsed)) break;
  }
  let serialized = JSON.stringify(parsed);
  if (serialized.length > maxChars && (parsed === null || typeof parsed !== 'object')) {
    serialized = 'null';
  }
  return serialized.length <= maxChars ? serialized : '{}';
}

const TASK_COMPACTION_HEADER = '[Context compaction summary]';
const PLANNER_COMPACTION_HEADER = '[Compacted planner conversation summary]';

function compactionGuidance(recallEnabled: boolean): string {
  return recallEnabled
    ? 'Earlier messages were compacted; originals remain durably stored. Use context_recall for details.'
    : 'Earlier messages were compacted; originals remain durably stored.';
}

function compactionWrapperText(scope: 'task' | 'planner', recallEnabled: boolean): string {
  const header = scope === 'task' ? TASK_COMPACTION_HEADER : PLANNER_COMPACTION_HEADER;
  return `${header}\n${compactionGuidance(recallEnabled)}`;
}

function formatCompactionSummaryContent(
  scope: 'task' | 'planner',
  summary: string,
  budgetTokens: number,
  recallEnabled: boolean,
): string {
  const contentBudget = Math.max(0, budgetTokens - MESSAGE_OVERHEAD_TOKENS);
  return truncateToTokenBudget(
    `${compactionWrapperText(scope, recallEnabled)}\n\n${summary}`,
    contentBudget,
  );
}

function buildCompactionSummaryMessage(
  scope: 'task' | 'planner',
  summary: string,
  budgetTokens: number,
  recallEnabled: boolean,
): InferenceMessage {
  return {
    role: 'user',
    content: formatCompactionSummaryContent(scope, summary, budgetTokens, recallEnabled),
  };
}

function summaryTextBudget(
  scope: 'task' | 'planner',
  messageBudgetTokens: number,
  recallEnabled: boolean,
): number {
  const wrapperTokens =
    estimateTextTokens(compactionWrapperText(scope, recallEnabled)) + MESSAGE_OVERHEAD_TOKENS;
  return Math.max(1, messageBudgetTokens - wrapperTokens);
}

function isCompactionSummaryMessage(message: InferenceMessage): boolean {
  const content = message.content ?? '';
  return (
    content.startsWith(TASK_COMPACTION_HEADER) || content.startsWith(PLANNER_COMPACTION_HEADER)
  );
}

function isMaterialReduction(before: number, after: number): boolean {
  const minimumReduction = Math.max(8, Math.floor(before * 0.05));
  return after <= before - minimumReduction;
}

function cloneInferenceMessage(message: InferenceMessage): InferenceMessage {
  return {
    ...message,
    toolCalls: message.toolCalls ? message.toolCalls.map((call) => ({ ...call })) : undefined,
  };
}

function nonContentTokens(message: InferenceMessage): number {
  return estimateMessageTokens(message) - estimateTextTokens(message.content);
}

function minimalMessageTokens(message: InferenceMessage): number {
  return estimateMessageTokens({
    ...message,
    content: '',
    toolCalls: message.toolCalls?.map((call) => ({
      ...call,
      argumentsText: '{}',
      arguments: {},
    })),
  });
}

function reducibleTokens(message: InferenceMessage): number {
  return Math.max(0, estimateMessageTokens(message) - minimalMessageTokens(message));
}

function trimToolCallsToTokens(
  message: InferenceMessage,
  targetTotalTokens: number,
): InferenceMessage {
  if (!message.toolCalls || message.toolCalls.length === 0) return message;
  let working: InferenceMessage = {
    ...message,
    toolCalls: message.toolCalls.map((call) => ({ ...call })),
  };
  for (let iteration = 0; iteration < message.toolCalls.length * 25 + 25; iteration += 1) {
    const currentTokens = estimateMessageTokens(working);
    if (currentTokens <= targetTotalTokens) break;
    const calls = working.toolCalls!;
    const candidates = calls
      .map((call, index) => ({
        index,
        raw: toolCallArgumentsText(call),
      }))
      .filter((entry) => entry.raw.length > 2)
      .sort((left, right) => right.raw.length - left.raw.length);
    const candidate = candidates[0];
    if (!candidate) break;
    const overflowChars = Math.max(
      CHARS_PER_TOKEN,
      (currentTokens - targetTotalTokens) * CHARS_PER_TOKEN,
    );
    const wrapperReserve = 40;
    const previewLength = Math.max(0, candidate.raw.length - overflowChars - wrapperReserve);
    const placeholderObject =
      previewLength > 0
        ? { _truncated: true, preview: candidate.raw.slice(0, previewLength) }
        : { _truncated: true };
    let nextText = JSON.stringify(placeholderObject);
    if (nextText.length >= candidate.raw.length) {
      nextText = '{}';
    }
    const call = calls[candidate.index]!;
    call.argumentsText = nextText;
    try {
      call.arguments = JSON.parse(nextText) as unknown;
    } catch {
      call.arguments = { _truncated: true };
    }
    if (nextText === '{}' && candidate.raw.length <= 2) break;
  }
  return working;
}

function trimMessageToTokens(
  message: InferenceMessage,
  targetTotalTokens: number,
): InferenceMessage {
  if (estimateMessageTokens(message) <= targetTotalTokens) return message;
  let working: InferenceMessage = { ...message };
  const content = message.content ?? '';
  if (content.length > 0) {
    const fixedWithCalls = estimateMessageTokens({ ...working, content: '' });
    const contentBudget = Math.max(0, targetTotalTokens - fixedWithCalls);
    working = {
      ...working,
      content: contentBudget > 0 ? truncateToTokenBudget(content, contentBudget) : '',
    };
  }
  if (estimateMessageTokens(working) > targetTotalTokens && working.toolCalls?.length) {
    working = trimToolCallsToTokens(working, targetTotalTokens);
  }
  return working;
}

function contentTokens(message: InferenceMessage): number {
  return reducibleTokens(message);
}

interface BudgetEntry {
  message: InferenceMessage;
  sourceId: number | null;
}

/**
 * Hard request-budget fallback: deterministically trims message content and
 * tool-call arguments and, if necessary, drops oldest non-pinned message
 * groups so the final request fits the configured maximum token budget.
 */
function enforceEntriesToBudget(
  entries: readonly BudgetEntry[],
  tools: readonly InferenceFunctionTool[],
  maxTokens: number,
  pinnedCount: number,
): {
  entries: BudgetEntry[];
  trimmed: boolean;
  trimmedSourceIds: number[];
  modifiedCount: number;
} {
  interface InternalEntry {
    sourceId: number | null;
    message: InferenceMessage;
    token: number;
  }
  const working: InternalEntry[] = entries.map((entry, index) => ({
    sourceId: entry.sourceId,
    message: cloneInferenceMessage(entry.message),
    token: index,
  }));
  const toolsTokens = estimateToolsTokens(tools);
  const targetMessageTokens = Math.max(MESSAGE_OVERHEAD_TOKENS, maxTokens - toolsTokens);
  const totalTokens = () => estimateMessagesTokens(working.map((entry) => entry.message));
  const modifiedTokens = new Set<number>();
  const droppedTokens = new Set<number>();
  let trimmed = false;
  const attemptedContent = new Set<number>();

  while (totalTokens() > targetMessageTokens && attemptedContent.size < working.length) {
    const candidates = working
      .map((entry, index) => ({
        index,
        tokens: contentTokens(entry.message),
      }))
      .filter((entry) => entry.tokens > 0 && !attemptedContent.has(entry.index));
    if (candidates.length === 0) break;
    const nonPinned = candidates.filter((entry) => entry.index >= pinnedCount);
    const pool = nonPinned.length > 0 ? nonPinned : candidates;
    pool.sort((left, right) => right.tokens - left.tokens);
    const choice = pool[0]!;
    const overflow = totalTokens() - targetMessageTokens;
    const currentMessageTokens = estimateMessageTokens(working[choice.index]!.message);
    const target = Math.max(
      minimalMessageTokens(working[choice.index]!.message),
      currentMessageTokens - overflow,
    );
    const nextMessage = trimMessageToTokens(working[choice.index]!.message, target);
    const nextTokens = estimateMessageTokens(nextMessage);
    if (nextTokens < currentMessageTokens) {
      working[choice.index] = {
        ...working[choice.index]!,
        message: nextMessage,
      };
      modifiedTokens.add(working[choice.index]!.token);
      trimmed = true;
    } else {
      attemptedContent.add(choice.index);
    }
  }

  while (totalTokens() > targetMessageTokens) {
    const compactable = working.slice(pinnedCount);
    if (compactable.length === 0) break;
    const groups = groupMessagesForCompaction(
      compactable.map((entry) => ({ message: entry.message, sourceId: entry.sourceId })),
    );
    if (groups.length === 0) break;
    const oldest = groups[0]!;
    const removeCount = oldest.messages.length;
    if (removeCount <= 0) break;
    if (pinnedCount === 0 && working.length <= removeCount) break;
    const removed = working.splice(pinnedCount, removeCount);
    trimmed = true;
    for (const entry of removed) droppedTokens.add(entry.token);
  }

  const affectedTokens = new Set<number>([...modifiedTokens, ...droppedTokens]);
  const trimmedSourceIds = new Set<number>();
  for (const entry of working) {
    if (modifiedTokens.has(entry.token) && entry.sourceId !== null) {
      trimmedSourceIds.add(entry.sourceId);
    }
  }
  entries.forEach((entry, index) => {
    if (droppedTokens.has(index) && entry.sourceId !== null) {
      trimmedSourceIds.add(entry.sourceId);
    }
  });
  return {
    entries: working.map((entry) => ({ sourceId: entry.sourceId, message: entry.message })),
    trimmed,
    trimmedSourceIds: [...trimmedSourceIds],
    modifiedCount: affectedTokens.size,
  };
}
function trimGroupContentToBudget(
  group: MessageGroup,
  maxTokens: number,
): { group: MessageGroup; trimmedSourceIds: number[]; trimmedMessageCount: number } {
  if (group.tokens <= maxTokens) {
    return { group, trimmedSourceIds: [], trimmedMessageCount: 0 };
  }
  const entries: BudgetEntry[] = group.messages.map((message, index) => ({
    message,
    sourceId: group.sourceIds[index] ?? null,
  }));
  const enforced = enforceEntriesToBudget(entries, [], maxTokens, entries.length);
  const messages = enforced.entries.map((entry) => entry.message);
  return {
    group: {
      messages,
      sourceIds: enforced.entries.map((entry) => entry.sourceId),
      tokens: estimateMessagesTokens(messages),
    },
    trimmedSourceIds: enforced.trimmedSourceIds,
    trimmedMessageCount: enforced.modifiedCount,
  };
}

function fitPlannerMessagesToBudget(
  messages: PlannerMessage[],
  budgetTokens: number,
): PlannerMessage[] {
  if (budgetTokens <= 0) return [];
  if (estimateMessagesTokens(messages.map(toInferenceMessage)) <= budgetTokens) return messages;
  const kept: PlannerMessage[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const tokens = estimateMessageTokens(toInferenceMessage(message));
    if (kept.length === 0) {
      if (tokens <= budgetTokens) {
        kept.unshift(message);
        used += tokens;
      } else {
        const contentBudget = Math.max(0, budgetTokens - MESSAGE_OVERHEAD_TOKENS);
        const trimmed: PlannerMessage = {
          ...message,
          content: truncateToTokenBudget(message.content, contentBudget),
        };
        kept.unshift(trimmed);
        used = estimateMessageTokens(toInferenceMessage(trimmed));
      }
      continue;
    }
    if (used + tokens > budgetTokens) break;
    kept.unshift(message);
    used += tokens;
  }
  return kept;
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
      'Retrieve relevant persistent working notes and earlier conversation messages, tool calls, agent messages, evidence, and compaction summaries available to your agent scope. Original history remains durable after compaction.',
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
  contextRecallEnabled?: boolean;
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

export interface PlannerRequestCompactionInput {
  runId: string;
  agentId: string;
  purpose: 'planner_chat' | 'planner_plan';
  messages: InferenceMessage[];
  messageIds?: (number | null)[];
  pinnedCount: number;
  tools: InferenceFunctionTool[];
  contextRecallEnabled?: boolean;
}

export interface PlannerRequestCompactionResult {
  messages: InferenceMessage[];
  messageIds: (number | null)[];
  compacted: boolean;
  compaction: ContextCompactionRecord | null;
  usage: TaskUsage;
  trimmed: boolean;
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
): {
  tail: MessageGroup[];
  compacted: MessageGroup[];
  tailTrimmed: boolean;
  tailTrimmedSourceIds: number[];
  tailTrimmedMessageCount: number;
} {
  if (groups.length <= 1) {
    return {
      tail: groups,
      compacted: [],
      tailTrimmed: false,
      tailTrimmedSourceIds: [],
      tailTrimmedMessageCount: 0,
    };
  }
  const normalized = [...groups];
  const lastIndex = normalized.length - 1;
  const last = normalized[lastIndex]!;
  let tailTrimmed = false;
  let tailTrimmedSourceIds: number[] = [];
  let tailTrimmedMessageCount = 0;
  if (last.tokens > recentTokens) {
    const trimmed = trimGroupContentToBudget(last, recentTokens);
    tailTrimmed = trimmed.group.tokens < last.tokens;
    tailTrimmedSourceIds = trimmed.trimmedSourceIds;
    tailTrimmedMessageCount = trimmed.trimmedMessageCount;
    normalized[lastIndex] = trimmed.group;
  }
  const tail: MessageGroup[] = [];
  let tokens = 0;
  for (let index = normalized.length - 1; index >= 0; index -= 1) {
    const group = normalized[index]!;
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
    compacted: normalized.slice(0, normalized.length - tail.length),
    tailTrimmed,
    tailTrimmedSourceIds,
    tailTrimmedMessageCount,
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
    if (notes.length === 0) {
      return truncateToTokenBudget(
        'Persistent working notes: (none yet)',
        this.resolvedConfig.notesTokens,
      );
    }
    const lines = [
      'Persistent working notes (durable across turns, tasks, and context compaction):',
    ];
    const omissionLine = '- ...additional notes omitted to fit the context budget';
    let remaining = this.resolvedConfig.notesTokens - estimateTextTokens(lines[0]!);
    for (const note of notes) {
      const tagPart = note.tags.length > 0 ? ` [${note.tags.join(', ')}]` : '';
      const line = `- ${note.key}${tagPart}: ${note.content}`;
      const lineTokens = estimateTextTokens(line);
      if (lineTokens > remaining) {
        if (estimateTextTokens(omissionLine) <= remaining) {
          lines.push(omissionLine);
        } else if (lines.length === 1 && remaining > 0) {
          lines.push(truncateToTokenBudget(line, remaining));
        }
        break;
      }
      lines.push(line);
      remaining -= lineTokens;
    }
    return truncateToTokenBudget(lines.join('\n'), this.resolvedConfig.notesTokens);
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
    runWide?: boolean;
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
      runWide: input.runWide ?? false,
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
    runWide?: boolean;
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
    const runWide = input.runWide ?? false;
    const filter: RunHistoryFilter = runWide ? {} : { agentId: input.agentId };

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
      const plannerMessageKeys = new Set<string>();
      if (input.includePlannerMessages) {
        for (const message of this.store.listPlannerMessages(input.runId)) {
          plannerMessageKeys.add(`${message.role}:${message.content}`);
        }
      }
      for (const message of this.store.listConversationMessages(input.runId, filter)) {
        if (message.role === 'system' || message.role === 'developer' || message.role === 'tool') {
          continue;
        }
        // Planner conversation messages duplicate planner_messages (and
        // compaction summaries duplicate compaction records) when the planner
        // is searching its own history; skip only the duplicates so
        // intermediate planner prose remains searchable.
        if (
          input.includePlannerMessages &&
          message.agentId === input.agentId &&
          (((message.role === 'user' || message.role === 'assistant') &&
            plannerMessageKeys.has(`${message.role}:${message.content ?? ''}`)) ||
            isCompactionSummaryMessage({ role: 'user', content: message.content }))
        ) {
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
        .filter((task) => runWide || task.assignedAgentId === input.agentId);
      for (const task of tasks) {
        for (const evidence of this.store.listTaskEvidence(task.id)) {
          const text = `${evidence.kind}: ${evidence.summary ?? ''}\n${JSON.stringify(evidence.payload)}`;
          historyCandidates.push({
            kind: 'evidence',
            id: evidence.id,
            agentId: runWide ? (task.assignedAgentId ?? null) : input.agentId,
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

  private assertRequestBudget(input: {
    runId: string;
    agentId?: string | null;
    taskId?: string | null;
    tokensAfter: number;
    maxTokens: number;
    stage: string;
    reason: string;
    details?: Record<string, unknown>;
  }): void {
    if (input.tokensAfter <= input.maxTokens) return;
    this.store.appendEvent({
      runId: input.runId,
      type: 'context.budget_exceeded',
      agentId: input.agentId ?? null,
      taskId: input.taskId ?? null,
      payload: {
        stage: input.stage,
        reason: input.reason,
        tokensAfter: input.tokensAfter,
        maxTokens: input.maxTokens,
        ...(input.details ?? {}),
      },
    });
    throw new AppError(
      422,
      'CONTEXT_BUDGET_EXCEEDED',
      `Context ${input.stage} could not be fitted within maxTokens (${input.tokensAfter} > ${input.maxTokens})`,
      {
        stage: input.stage,
        reason: input.reason,
        tokensAfter: input.tokensAfter,
        maxTokens: input.maxTokens,
        ...(input.details ?? {}),
      },
    );
  }

  async maybeCompactTaskContext(input: TaskCompactionInput): Promise<TaskCompactionResult> {
    const config = this.resolvedConfig;
    const toolsTokens = estimateToolsTokens(input.tools);
    if (toolsTokens + MESSAGE_OVERHEAD_TOKENS > config.maxTokens) {
      this.assertRequestBudget({
        runId: input.runId,
        agentId: input.agentId,
        taskId: input.taskId,
        tokensAfter: toolsTokens + MESSAGE_OVERHEAD_TOKENS,
        maxTokens: config.maxTokens,
        stage: 'task_tools',
        reason: 'tool_schema_exceeds_budget',
        details: { toolsTokens },
      });
    }
    const tokensBefore = toolsTokens + estimateMessagesTokens(input.messages);
    if (tokensBefore <= config.compactionTriggerTokens) {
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
    const pinnedEntries: BudgetEntry[] = input.messages
      .slice(0, pinnedCount)
      .map((message, index) => ({
        message,
        sourceId: input.messageIds[index] ?? null,
      }));
    const compactableEntries: BudgetEntry[] = input.messages
      .slice(pinnedCount)
      .map((message, index) => ({
        message,
        sourceId: input.messageIds[pinnedCount + index] ?? null,
      }));
    const groups = groupMessagesForCompaction(compactableEntries);
    const selection = selectTrailingGroups(groups, config.recentTokens);
    const recallEnabled = input.tools.some((tool) => tool.function.name === 'context_recall');
    const compactedMessages = selection.compacted.flatMap((group) => group.messages);
    const compactedSourceIds = selection.compacted
      .flatMap((group) => group.sourceIds)
      .filter((id): id is number => typeof id === 'number');
    const tailEntries: BudgetEntry[] = selection.tail.flatMap((group) =>
      group.messages.map((message, index) => ({
        message,
        sourceId: group.sourceIds[index] ?? null,
      })),
    );
    const tailMessages = tailEntries.map((entry) => entry.message);
    const compactedOnlySummaries =
      selection.compacted.length > 0 &&
      selection.compacted.every((group) => group.messages.every(isCompactionSummaryMessage));
    const minimumUsefulReduction =
      MESSAGE_OVERHEAD_TOKENS +
      estimateTextTokens(compactionWrapperText('task', recallEnabled)) +
      8;
    let summaryMessage: InferenceMessage | null = null;
    let modelSummary: string | null = null;
    let summaryRecordId: number | null = null;
    let usage = emptyTaskUsage();
    let acceptedModelCompaction = false;
    let workingEntries: BudgetEntry[];

    const compactedTokens = estimateMessagesTokens(compactedMessages);
    const tailTokens = estimateMessagesTokens(tailMessages);
    const potentialMaterialReduction =
      compactedTokens >
      config.summaryTokens + Math.max(8, Math.floor((compactedTokens + tailTokens) * 0.05));
    if (
      selection.compacted.length > 0 &&
      !compactedOnlySummaries &&
      compactedTokens > minimumUsefulReduction &&
      potentialMaterialReduction
    ) {
      const summarized = await this.summarizeMessages({
        runId: input.runId,
        agentId: input.agentId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        purpose: 'task',
        messages: compactedMessages,
        scope: 'task',
        recallEnabled,
        messageBudgetTokens: config.summaryTokens,
      });
      usage = summarized.usage;
      const candidateSummaryMessage = buildCompactionSummaryMessage(
        'task',
        summarized.summary,
        config.summaryTokens,
        recallEnabled,
      );
      const nonPinnedBefore = estimateMessagesTokens(input.messages.slice(pinnedCount));
      const nonPinnedAfter = estimateMessagesTokens([candidateSummaryMessage, ...tailMessages]);
      if (isMaterialReduction(nonPinnedBefore, nonPinnedAfter)) {
        acceptedModelCompaction = true;
        summaryMessage = candidateSummaryMessage;
        modelSummary = summarized.summary;
        const summaryRecord = this.store.appendConversationMessage({
          runId: input.runId,
          agentId: input.agentId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          sessionId: input.sessionId,
          role: 'user',
          content: candidateSummaryMessage.content,
        });
        summaryRecordId = summaryRecord.id;
        workingEntries = [
          ...pinnedEntries,
          { message: candidateSummaryMessage, sourceId: summaryRecordId },
          ...tailEntries,
        ];
      } else {
        workingEntries = [
          ...pinnedEntries,
          ...compactableEntries.slice(0, compactableEntries.length - tailEntries.length),
          ...tailEntries,
        ];
      }
    } else {
      workingEntries = [
        ...pinnedEntries,
        ...compactableEntries.slice(0, compactableEntries.length - tailEntries.length),
        ...tailEntries,
      ];
    }

    const enforced = enforceEntriesToBudget(
      workingEntries,
      input.tools,
      config.maxTokens,
      pinnedCount,
    );
    const budgetTrimmed = enforced.trimmed;
    const finalEntries = enforced.entries;
    const finalMessages = finalEntries.map((entry) => entry.message);
    const finalMessageIds = finalEntries.map((entry) => entry.sourceId);
    const tokensAfter = estimateRequestTokens(finalMessages, input.tools);
    this.assertRequestBudget({
      runId: input.runId,
      agentId: input.agentId,
      taskId: input.taskId,
      tokensAfter,
      maxTokens: config.maxTokens,
      stage: 'task_request',
      reason: 'unable_to_fit_messages',
    });
    const modified = acceptedModelCompaction || selection.tailTrimmed || budgetTrimmed;
    if (!modified) {
      return {
        messages: input.messages,
        messageIds: input.messageIds,
        compacted: false,
        compaction: null,
        summaryMessage: null,
        usage,
      };
    }

    const acceptedSummaryMessage = summaryRecordId
      ? (finalEntries.find((entry) => entry.sourceId === summaryRecordId)?.message ?? null)
      : null;
    let compaction: ContextCompactionRecord | null = null;
    if (tokensAfter < tokensBefore) {
      const trimSourceIds = [
        ...enforced.trimmedSourceIds,
        ...(selection.tailTrimmed ? selection.tailTrimmedSourceIds : []),
      ];
      const sourceMessageIds = acceptedModelCompaction
        ? [...new Set([...compactedSourceIds, ...trimSourceIds])]
        : [...new Set(trimSourceIds)];
      const summaryForRecord =
        modelSummary ??
        'Context was deterministically trimmed to fit the configured maximum context budget.';
      compaction = this.store.appendContextCompaction({
        runId: input.runId,
        agentId: input.agentId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        sessionId: input.sessionId,
        scope: 'task',
        summary: summaryForRecord,
        compactedMessageCount: acceptedModelCompaction
          ? compactedMessages.length
          : Math.max(
              sourceMessageIds.length,
              enforced.modifiedCount +
                (selection.tailTrimmed ? selection.tailTrimmedMessageCount : 0),
            ),
        sourceMessageIds,
        tokenCountBefore: tokensBefore,
        tokenCountAfter: tokensAfter,
        metadata: {
          purpose: 'task',
          kind: acceptedModelCompaction ? 'summary' : 'budget_trim',
          pinnedMessages: pinnedCount,
          retainedMessages: finalEntries.length - pinnedCount,
          modifiedMessages: enforced.modifiedCount,
          budgetTrimmed,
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
          kind: acceptedModelCompaction ? 'summary' : 'budget_trim',
          attemptId: input.attemptId,
          compactedMessages: compaction.compactedMessageCount,
          retainedMessages: finalEntries.length - pinnedCount,
          tokensBefore,
          tokensAfter,
        },
      });
    }
    return {
      messages: finalMessages,
      messageIds: finalMessageIds,
      compacted: true,
      compaction,
      summaryMessage: acceptedModelCompaction ? acceptedSummaryMessage : null,
      usage,
    };
  }

  async preparePlannerContext(input: PlannerContextInput): Promise<PlannerContextResult> {
    const config = this.resolvedConfig;
    const recallEnabled = input.contextRecallEnabled ?? false;
    const historyBudget = Math.max(
      0,
      Math.min(input.historyBudgetTokens, config.maxTokens - input.fixedTokens),
    );
    const plannerCompactions = this.store
      .listContextCompactions(input.runId, { agentId: input.agentId })
      .filter(
        (compaction) =>
          compaction.scope === 'planner' &&
          (compaction.metadata.kind === 'planner_history' ||
            typeof compaction.metadata.throughMessageId === 'number'),
      );
    const latest = plannerCompactions.at(-1) ?? null;
    const priorSummary = latest?.summary ?? null;
    const throughId = extractThroughMessageId(latest);
    const uncovered = input.history.filter((message) => message.id > throughId);
    const summaryBudget = Math.min(
      config.summaryTokens,
      Math.max(0, Math.floor(historyBudget * 0.4)),
    );
    const recentBudget = Math.min(config.recentTokens, Math.max(0, historyBudget - summaryBudget));
    const priorSummaryDisplay =
      priorSummary && summaryBudget >= 8
        ? truncateToTokenBudget(
            priorSummary,
            summaryTextBudget('planner', summaryBudget, recallEnabled),
          )
        : null;
    const priorSummaryMessage: InferenceMessage | null =
      priorSummaryDisplay && summaryBudget >= 8
        ? buildCompactionSummaryMessage(
            'planner',
            priorSummaryDisplay,
            summaryBudget,
            recallEnabled,
          )
        : null;
    const summaryTokens = priorSummaryMessage ? estimateMessageTokens(priorSummaryMessage) : 0;
    const uncoveredMessages = uncovered.map(toInferenceMessage);
    const uncoveredTokens = estimateMessagesTokens(uncoveredMessages);
    const tokensBefore = input.fixedTokens + summaryTokens + uncoveredTokens;
    const historyInputTokens = summaryTokens + uncoveredTokens;
    const needsCompaction =
      tokensBefore > config.compactionTriggerTokens || historyInputTokens > historyBudget;

    if (!needsCompaction) {
      return {
        summary: priorSummaryDisplay,
        summaryMessage: priorSummaryMessage,
        recentPlannerMessages: uncovered,
        compacted: false,
        compaction: null,
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }

    const selection = selectTrailingGroups(
      groupMessagesForCompaction(
        uncovered.map((message) => ({
          message: toInferenceMessage(message),
          sourceId: message.id,
        })),
      ),
      recentBudget,
    );
    const tailPlannerMessages = (groups: MessageGroup[]): PlannerMessage[] =>
      groups.flatMap((group) =>
        group.messages.map((message, index) => {
          const sourceId = group.sourceIds[index];
          const original = input.history.find((candidate) => candidate.id === sourceId);
          if (!original) {
            return {
              id: sourceId ?? 0,
              runId: input.runId,
              role: message.role === 'assistant' ? 'assistant' : 'user',
              content: message.content ?? '',
              createdAt: new Date(0).toISOString(),
            };
          }
          return {
            ...original,
            content: message.content ?? original.content,
          };
        }),
      );

    const compactedMessages = selection.compacted.flatMap((group) => group.messages);
    const compactedSourceIds = selection.compacted
      .flatMap((group) => group.sourceIds)
      .filter((id): id is number => typeof id === 'number');
    const compactedOnlySummaries =
      selection.compacted.length > 0 &&
      selection.compacted.every((group) => group.messages.every(isCompactionSummaryMessage));
    const compactedTokens = estimateMessagesTokens(compactedMessages);
    const minimumUsefulReduction =
      MESSAGE_OVERHEAD_TOKENS +
      estimateTextTokens(compactionWrapperText('planner', recallEnabled)) +
      8;
    const tailMessages = tailPlannerMessages(selection.tail);

    const potentialMaterialReduction =
      summaryTokens + compactedTokens >
      summaryBudget + Math.max(8, Math.floor(historyInputTokens * 0.05));
    if (
      selection.compacted.length > 0 &&
      !compactedOnlySummaries &&
      compactedTokens > minimumUsefulReduction &&
      potentialMaterialReduction &&
      summaryBudget >= 8
    ) {
      const summarized = await this.summarizeMessages({
        runId: input.runId,
        agentId: input.agentId,
        taskId: null,
        attemptId: null,
        purpose: input.purpose,
        priorSummary,
        messages: compactedMessages,
        scope: 'planner',
        recallEnabled,
        messageBudgetTokens: summaryBudget,
      });
      const candidateSummaryMessage = buildCompactionSummaryMessage(
        'planner',
        summarized.summary,
        summaryBudget,
        recallEnabled,
      );
      const historyAfter =
        estimateMessageTokens(candidateSummaryMessage) +
        estimateMessagesTokens(tailMessages.map(toInferenceMessage));
      if (isMaterialReduction(historyInputTokens, historyAfter)) {
        const summarizedText = truncateToTokenBudget(
          summarized.summary,
          summaryTextBudget('planner', summaryBudget, recallEnabled),
        );
        const acceptedSummaryMessage = buildCompactionSummaryMessage(
          'planner',
          summarizedText,
          summaryBudget,
          recallEnabled,
        );
        const availableForRecent = Math.max(
          0,
          historyBudget - estimateMessageTokens(acceptedSummaryMessage),
        );
        const fittedTail = fitPlannerMessagesToBudget(
          tailPlannerMessages(selection.tail),
          availableForRecent,
        );
        const tokensAfter =
          input.fixedTokens +
          estimateMessageTokens(acceptedSummaryMessage) +
          estimateMessagesTokens(fittedTail.map(toInferenceMessage));
        this.assertRequestBudget({
          runId: input.runId,
          agentId: input.agentId,
          tokensAfter,
          maxTokens: config.maxTokens,
          stage: 'planner_history',
          reason: 'unable_to_fit_messages',
        });
        const throughMessageId = compactedSourceIds.at(-1) ?? throughId;
        const compaction = this.store.appendContextCompaction({
          runId: input.runId,
          agentId: input.agentId,
          scope: 'planner',
          summary: summarizedText,
          compactedMessageCount: compactedSourceIds.length,
          sourceMessageIds: compactedSourceIds,
          tokenCountBefore: tokensBefore,
          tokenCountAfter: tokensAfter,
          metadata: {
            purpose: input.purpose,
            kind: 'planner_history',
            throughMessageId,
            previousCompactionId: latest?.id ?? null,
            retainedMessages: fittedTail.length,
          },
        });
        this.store.appendConversationMessage({
          runId: input.runId,
          agentId: input.agentId,
          role: 'user',
          content: acceptedSummaryMessage.content,
        });
        this.store.appendEvent({
          runId: input.runId,
          type: 'context.compacted',
          agentId: input.agentId,
          payload: {
            compactionId: compaction.id,
            scope: 'planner',
            kind: 'summary',
            purpose: input.purpose,
            compactedMessages: compactedSourceIds.length,
            retainedMessages: fittedTail.length,
            throughMessageId,
            tokensBefore,
            tokensAfter,
          },
        });
        return {
          summary: summarizedText,
          summaryMessage: acceptedSummaryMessage,
          recentPlannerMessages: fittedTail,
          compacted: true,
          compaction,
          tokensBefore,
          tokensAfter,
        };
      }
    }

    const fittedRecent = fitPlannerMessagesToBudget(
      uncovered,
      Math.max(0, historyBudget - summaryTokens),
    );
    const tokensAfter =
      input.fixedTokens +
      summaryTokens +
      estimateMessagesTokens(fittedRecent.map(toInferenceMessage));
    this.assertRequestBudget({
      runId: input.runId,
      agentId: input.agentId,
      tokensAfter,
      maxTokens: config.maxTokens,
      stage: 'planner_history',
      reason: 'unable_to_fit_messages',
    });
    const fittedIds = new Set(fittedRecent.map((message) => message.id));
    const droppedMessages = uncovered.filter((message) => !fittedIds.has(message.id));
    const trimmedMessages = fittedRecent.filter((fitted) => {
      const original = uncovered.find((message) => message.id === fitted.id);
      return original !== undefined && original.content !== fitted.content;
    });
    if (droppedMessages.length > 0 || trimmedMessages.length > 0) {
      const droppedMessageIds = droppedMessages.map((message) => message.id);
      const trimmedMessageIds = trimmedMessages.map((message) => message.id);
      const sourceMessageIds = [...new Set([...droppedMessageIds, ...trimmedMessageIds])];
      const throughMessageId = droppedMessageIds.at(-1) ?? throughId;
      const deterministicSummary =
        'Planner history was deterministically trimmed to fit the context budget.';
      const sameExistingTrim =
        latest !== null &&
        latest.metadata.kind === 'planner_history_trim' &&
        JSON.stringify(latest.sourceMessageIds) === JSON.stringify(sourceMessageIds) &&
        JSON.stringify(latest.metadata.droppedMessageIds ?? []) ===
          JSON.stringify(droppedMessageIds) &&
        JSON.stringify(latest.metadata.trimmedMessageIds ?? []) ===
          JSON.stringify(trimmedMessageIds) &&
        latest.metadata.historyBudgetTokens === historyBudget;
      if (sameExistingTrim) {
        return {
          summary: priorSummaryDisplay,
          summaryMessage: priorSummaryMessage,
          recentPlannerMessages: fittedRecent,
          compacted: true,
          compaction: latest,
          tokensBefore,
          tokensAfter,
        };
      }
      const compaction = this.store.appendContextCompaction({
        runId: input.runId,
        agentId: input.agentId,
        scope: 'planner',
        summary: deterministicSummary,
        compactedMessageCount: sourceMessageIds.length,
        sourceMessageIds,
        tokenCountBefore: tokensBefore,
        tokenCountAfter: tokensAfter,
        metadata: {
          purpose: input.purpose,
          kind: 'planner_history_trim',
          throughMessageId,
          droppedMessageIds,
          trimmedMessageIds,
          retainedMessages: fittedRecent.length,
          historyBudgetTokens: historyBudget,
          previousCompactionId: latest?.id ?? null,
        },
      });
      this.store.appendEvent({
        runId: input.runId,
        type: 'context.compacted',
        agentId: input.agentId,
        payload: {
          compactionId: compaction.id,
          scope: 'planner',
          kind: 'budget_trim',
          purpose: input.purpose,
          compactedMessages: sourceMessageIds.length,
          droppedMessages: droppedMessageIds.length,
          trimmedMessages: trimmedMessageIds.length,
          retainedMessages: fittedRecent.length,
          throughMessageId,
          tokensBefore,
          tokensAfter,
        },
      });
      return {
        summary: priorSummaryDisplay,
        summaryMessage: priorSummaryMessage,
        recentPlannerMessages: fittedRecent,
        compacted: true,
        compaction,
        tokensBefore,
        tokensAfter,
      };
    }
    return {
      summary: priorSummaryDisplay,
      summaryMessage: priorSummaryMessage,
      recentPlannerMessages: fittedRecent,
      compacted: false,
      compaction: null,
      tokensBefore,
      tokensAfter,
    };
  }

  async maybeCompactPlannerRequestContext(
    input: PlannerRequestCompactionInput,
  ): Promise<PlannerRequestCompactionResult> {
    const config = this.resolvedConfig;
    const toolsTokens = estimateToolsTokens(input.tools);
    if (toolsTokens + MESSAGE_OVERHEAD_TOKENS > config.maxTokens) {
      this.assertRequestBudget({
        runId: input.runId,
        agentId: input.agentId,
        tokensAfter: toolsTokens + MESSAGE_OVERHEAD_TOKENS,
        maxTokens: config.maxTokens,
        stage: 'planner_request_tools',
        reason: 'tool_schema_exceeds_budget',
        details: { toolsTokens },
      });
    }
    const tokensBefore = toolsTokens + estimateMessagesTokens(input.messages);
    const currentMessageIds = () =>
      input.messages.map((_, index) => input.messageIds?.[index] ?? null);
    if (tokensBefore <= config.compactionTriggerTokens) {
      return {
        messages: input.messages,
        messageIds: currentMessageIds(),
        compacted: false,
        compaction: null,
        usage: emptyTaskUsage(),
        trimmed: false,
      };
    }
    const pinnedCount = Math.min(Math.max(input.pinnedCount, 0), input.messages.length);
    const sourceIdAt = (index: number) => input.messageIds?.[index] ?? null;
    const pinnedEntries: BudgetEntry[] = input.messages
      .slice(0, pinnedCount)
      .map((message, index) => ({ message, sourceId: sourceIdAt(index) }));
    const compactableEntries: BudgetEntry[] = input.messages
      .slice(pinnedCount)
      .map((message, index) => ({ message, sourceId: sourceIdAt(pinnedCount + index) }));
    const recallEnabled =
      input.contextRecallEnabled ??
      input.tools.some((tool) => tool.function.name === 'context_recall');
    const groups = groupMessagesForCompaction(compactableEntries);
    const selection = selectTrailingGroups(groups, config.recentTokens);
    const compactedMessages = selection.compacted.flatMap((group) => group.messages);
    const compactedSourceIds = selection.compacted
      .flatMap((group) => group.sourceIds)
      .filter((id): id is number => typeof id === 'number');
    const tailEntries: BudgetEntry[] = selection.tail.flatMap((group) =>
      group.messages.map((message, index) => ({
        message,
        sourceId: group.sourceIds[index] ?? null,
      })),
    );
    const tailMessages = tailEntries.map((entry) => entry.message);
    const compactedOnlySummaries =
      selection.compacted.length > 0 &&
      selection.compacted.every((group) => group.messages.every(isCompactionSummaryMessage));
    const compactedTokens = estimateMessagesTokens(compactedMessages);
    const minimumUsefulReduction =
      MESSAGE_OVERHEAD_TOKENS +
      estimateTextTokens(compactionWrapperText('planner', recallEnabled)) +
      8;
    let usage = emptyTaskUsage();
    let modelSummary: string | null = null;
    let acceptedModelCompaction = false;
    let workingEntries: BudgetEntry[];

    const tailTokens = estimateMessagesTokens(tailMessages);
    const potentialMaterialReduction =
      compactedTokens >
      config.summaryTokens + Math.max(8, Math.floor((compactedTokens + tailTokens) * 0.05));
    if (
      selection.compacted.length > 0 &&
      !compactedOnlySummaries &&
      compactedTokens > minimumUsefulReduction &&
      potentialMaterialReduction
    ) {
      const summarized = await this.summarizeMessages({
        runId: input.runId,
        agentId: input.agentId,
        taskId: null,
        attemptId: null,
        purpose: input.purpose,
        messages: compactedMessages,
        scope: 'planner',
        recallEnabled,
        messageBudgetTokens: config.summaryTokens,
      });
      usage = summarized.usage;
      const candidateSummaryMessage = buildCompactionSummaryMessage(
        'planner',
        summarized.summary,
        config.summaryTokens,
        recallEnabled,
      );
      const nonPinnedBefore = estimateMessagesTokens(
        compactableEntries.map((entry) => entry.message),
      );
      const nonPinnedAfter = estimateMessagesTokens([candidateSummaryMessage, ...tailMessages]);
      if (isMaterialReduction(nonPinnedBefore, nonPinnedAfter)) {
        acceptedModelCompaction = true;
        modelSummary = summarized.summary;
        const summaryRecord = this.store.appendConversationMessage({
          runId: input.runId,
          agentId: input.agentId,
          role: 'user',
          content: candidateSummaryMessage.content,
        });
        workingEntries = [
          ...pinnedEntries,
          { message: candidateSummaryMessage, sourceId: summaryRecord.id },
          ...tailEntries,
        ];
      } else {
        workingEntries = [
          ...pinnedEntries,
          ...compactableEntries.slice(0, compactableEntries.length - tailEntries.length),
          ...tailEntries,
        ];
      }
    } else {
      workingEntries = [
        ...pinnedEntries,
        ...compactableEntries.slice(0, compactableEntries.length - tailEntries.length),
        ...tailEntries,
      ];
    }

    const enforced = enforceEntriesToBudget(
      workingEntries,
      input.tools,
      config.maxTokens,
      pinnedCount,
    );
    const budgetTrimmed = enforced.trimmed;
    const finalEntries = enforced.entries;
    const finalMessages = finalEntries.map((entry) => entry.message);
    const finalMessageIds = finalEntries.map((entry) => entry.sourceId);
    const tokensAfter = toolsTokens + estimateMessagesTokens(finalMessages);
    this.assertRequestBudget({
      runId: input.runId,
      agentId: input.agentId,
      tokensAfter,
      maxTokens: config.maxTokens,
      stage: 'planner_request',
      reason: 'unable_to_fit_messages',
    });
    const trimmed = selection.tailTrimmed || budgetTrimmed;
    const modified = acceptedModelCompaction || trimmed;
    if (!modified) {
      return {
        messages: input.messages,
        messageIds: currentMessageIds(),
        compacted: false,
        compaction: null,
        usage,
        trimmed: false,
      };
    }
    let compaction: ContextCompactionRecord | null = null;
    if (tokensAfter < tokensBefore) {
      const trimSourceIds = [
        ...enforced.trimmedSourceIds,
        ...(selection.tailTrimmed ? selection.tailTrimmedSourceIds : []),
      ];
      const sourceMessageIds = acceptedModelCompaction
        ? [...new Set([...compactedSourceIds, ...trimSourceIds])]
        : [...new Set(trimSourceIds)];
      const modifiedMessageCount = acceptedModelCompaction
        ? compactedMessages.length
        : Math.max(
            sourceMessageIds.length,
            enforced.modifiedCount +
              (selection.tailTrimmed ? selection.tailTrimmedMessageCount : 0),
          );
      const summaryForRecord =
        modelSummary ??
        'Context was deterministically trimmed to fit the configured maximum context budget.';
      compaction = this.store.appendContextCompaction({
        runId: input.runId,
        agentId: input.agentId,
        scope: 'planner',
        summary: summaryForRecord,
        compactedMessageCount: modifiedMessageCount,
        sourceMessageIds,
        tokenCountBefore: tokensBefore,
        tokenCountAfter: tokensAfter,
        metadata: {
          purpose: input.purpose,
          kind: acceptedModelCompaction ? 'planner_request_summary' : 'budget_trim',
          pinnedMessages: pinnedCount,
          retainedMessages: finalMessages.length - pinnedCount,
          modifiedMessages: enforced.modifiedCount,
          tailTrimmedMessages: selection.tailTrimmedMessageCount,
          budgetTrimmed,
        },
      });
      this.store.appendEvent({
        runId: input.runId,
        type: 'context.compacted',
        agentId: input.agentId,
        payload: {
          compactionId: compaction.id,
          scope: 'planner',
          kind: acceptedModelCompaction ? 'summary' : 'budget_trim',
          purpose: input.purpose,
          compactedMessages: compaction.compactedMessageCount,
          retainedMessages: finalMessages.length - pinnedCount,
          tokensBefore,
          tokensAfter,
        },
      });
    }
    return {
      messages: finalMessages,
      messageIds: finalMessageIds,
      compacted: true,
      compaction,
      usage,
      trimmed,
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
    scope: 'task' | 'planner';
    recallEnabled: boolean;
    messageBudgetTokens: number;
  }): Promise<{ summary: string; usage: TaskUsage }> {
    const maxTokens = this.resolvedConfig.maxTokens;
    const transcript = formatTranscriptForSummary(input.messages) || '(no compactable content)';
    let remainingTranscript = transcript;
    const summaryTextLimit = summaryTextBudget(
      input.scope,
      Math.max(MESSAGE_OVERHEAD_TOKENS, input.messageBudgetTokens),
      input.recallEnabled,
    );
    let runningSummary = truncateToTokenBudget(input.priorSummary?.trim() ?? '', summaryTextLimit);
    let totalUsage = emptyTaskUsage();
    const fullSystemPrompt = summarySystemPrompt(summaryTextLimit);
    const systemBudget = Math.max(
      16,
      Math.min(estimateTextTokens(fullSystemPrompt), Math.floor(maxTokens * 0.25)),
    );
    const systemMessage: InferenceMessage = {
      role: 'system',
      content: truncateToTokenBudget(fullSystemPrompt, systemBudget),
    };
    const systemTokens = estimateMessageTokens(systemMessage);

    while (remainingTranscript.length > 0) {
      runningSummary = truncateToTokenBudget(runningSummary, summaryTextLimit);
      const promptSummary = truncateToTokenBudget(
        runningSummary,
        Math.max(0, Math.min(summaryTextLimit, Math.floor(maxTokens * 0.35))),
      );
      const previousText = promptSummary
        ? `Previous summary:\n${promptSummary}`
        : 'Previous summary: none.';
      const prefix = [previousText, '', 'New conversation/tool history to incorporate:', ''].join(
        '\n',
      );
      const prefixTokens = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(prefix);
      const availableChunkTokens = maxTokens - systemTokens - prefixTokens - 4;
      const chunkBudget = Math.max(1, Math.min(Math.floor(maxTokens * 0.55), availableChunkTokens));
      const consumed = consumeTextChunk(remainingTranscript, chunkBudget);
      remainingTranscript = consumed.rest;
      const requestMessages: InferenceMessage[] = [
        systemMessage,
        {
          role: 'user',
          content: `${prefix}${consumed.chunk}`,
        },
      ];
      const request: InferenceChatRequest = {
        messages: requestMessages,
        temperature: 0,
      };
      this.assertRequestBudget({
        runId: input.runId,
        agentId: input.agentId ?? null,
        taskId: input.taskId ?? null,
        tokensAfter: estimateRequestTokens(requestMessages, []),
        maxTokens,
        stage: 'context_summarization',
        reason: 'unable_to_fit_summary_request',
      });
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
      const responsePayload = {
        id: response.id,
        model: response.model,
        content: response.content,
        reasoning: response.reasoning,
        toolCalls: response.toolCalls,
        finishReason: response.finishReason,
        usage: response.usage,
      };
      const summaryText = response.content.trim();
      if (!summaryText) {
        const message = 'The context compaction summary was empty';
        this.store.finishInferenceRequest(requestRecord.id, {
          status: 'failed',
          response: responsePayload,
          model: response.model,
          finishReason: response.finishReason,
          usage,
          durationMs,
          error: message,
        });
        this.store.appendUsage({
          runId: input.runId,
          agentId: input.agentId ?? null,
          taskId: input.taskId ?? null,
          model: response.model,
          usage,
          requestDurationMs: durationMs,
        });
        this.store.appendEvent({
          runId: input.runId,
          type: 'context.compaction_failed',
          agentId: input.agentId ?? null,
          taskId: input.taskId ?? null,
          payload: {
            inferenceRequestId: requestRecord.id,
            purpose: input.purpose,
            code: 'CONTEXT_COMPACTION_EMPTY',
            error: message,
          },
        });
        throw new AppError(502, 'CONTEXT_COMPACTION_EMPTY', message);
      }
      this.store.finishInferenceRequest(requestRecord.id, {
        status: 'succeeded',
        response: responsePayload,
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
      runningSummary = truncateToTokenBudget(summaryText, summaryTextLimit);
    }
    return {
      summary: truncateToTokenBudget(runningSummary, summaryTextLimit),
      usage: totalUsage,
    };
  }
}

export function createContextManager(options: ContextManagerOptions): ContextManager {
  return new ContextManager(options);
}
