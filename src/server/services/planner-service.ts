import { z } from 'zod';
import { planContentSchema, type Plan, type PlanContent, type PlanIssue } from '../../shared/plan';
import type {
  AgentMessage,
  PlannerMessage,
  Project,
  QuestionAnswer,
  QuestionOverride,
  Run,
  RunAgent,
  RunDetail,
} from '../../shared/types';
import { conflict, notFound, unprocessable, AppError } from '../errors';
import { InferenceError } from '../inference/errors';
import type {
  InferenceChatRequest,
  InferenceChatResponse,
  InferenceClient,
  InferenceFunctionTool,
  InferenceMessage,
  InferenceToolCall,
} from '../inference/types';
import type { Store } from '../persistence/store';
import {
  formatRepositorySnapshot,
  plannerRepositoryToolDefinitions,
  type RepositoryInspector,
  type RepositoryToolOutcome,
} from './repository-inspector';
import {
  agentMessageArgumentsSchema,
  agentMessageToolDefinition,
  agentToolIsEnabled,
  formatCommunicationTopology,
  formatInboundAgentMessage,
  markAgentMessagesDelivered,
  sendAgentMessage,
} from './communication-topology';
import {
  ContextManager,
  contextNoteToolDefinition,
  contextRecallToolDefinition,
  estimateTextTokens,
  estimateToolsTokens,
  serializeValueWithinTokenBudget,
  truncateToTokenBudget,
  type PlannerContextResult,
} from './context-manager';
import type { RunService } from './run-service';

const CHAT_STATUSES = new Set(['planning', 'awaiting_answers', 'plan_review', 'stopped']);
const PLAN_GENERATION_STATUSES = new Set(['planning', 'awaiting_answers', 'plan_review']);
const MAX_PLAN_ATTEMPTS = 3;
const DEFAULT_PLANNER_MAX_TURNS = 30;
const PLAN_JSON_SCHEMA = z.toJSONSchema(planContentSchema);

interface PlannerContextBudgets {
  prdTokens: number;
  repositoryTokens: number;
  planTokens: number;
  questionTokens: number;
  historyTokens: number;
}

function formatRoster(roster: RunAgent[]): string {
  if (roster.length === 0) return '(empty)';
  return roster.map((agent) => `- ${agent.name} (role: ${agent.role})`).join('\n');
}

function formatProjectRepository(project: Project): string {
  if (!project.repoUrl) return 'Repository: not configured.';
  return [
    `Repository: ${project.repoUrl}`,
    `Base branch: ${project.baseBranch}`,
    `Access: ${project.repoAccess}`,
    `Credential reference: ${project.credentialRef ?? 'none'}`,
  ].join('\n');
}

function formatCurrentPlan(plan: Plan | null, maxTokens: number): string {
  if (!plan) return 'Current plan: none.';
  return [
    `Current plan: v${plan.version}`,
    `Summary: ${plan.summary}`,
    'Current plan JSON:',
    truncateToTokenBudget(JSON.stringify(plan, null, 2), maxTokens),
  ].join('\n');
}

function formatQuestionContext(
  plan: Plan | null,
  answers: QuestionAnswer[],
  override: QuestionOverride | null,
  maxTokens: number,
): string {
  if (!plan || plan.blockingQuestions.length === 0) {
    return 'Blocking questions: none.';
  }
  const answersById = new Map(answers.map((entry) => [entry.questionId, entry.answer]));
  const lines = [`Blocking questions for plan v${plan.version}:`];
  for (const question of plan.blockingQuestions) {
    const answer = answersById.get(question.id);
    const options = question.options.length > 0 ? ` Options: ${question.options.join(' | ')}` : '';
    const reason = question.reason ? ` Why it is blocking: ${question.reason}` : '';
    lines.push(
      `- ${question.id}: ${question.question}${reason}${options}`,
      `  ${answer ? `User answer: ${answer}` : 'Status: unresolved'}`,
    );
  }
  if (override) {
    lines.push(
      `User explicitly overrode unresolved blocking questions${override.reason ? `: ${override.reason}` : '.'}`,
    );
  }
  return truncateToTokenBudget(lines.join('\n'), maxTokens);
}

/**
 * Formats planner history within a token budget while preserving the newest
 * messages. Older messages are dropped first and the newest message is
 * truncated only when it alone exceeds the budget.
 */
function formatBoundedPlannerTranscript(input: {
  summary: string | null;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  maxTokens: number;
}): string {
  if (input.maxTokens <= 0) return '';
  const kept: string[] = [];
  let usedTokens = 0;
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index]!;
    const line = `${message.role === 'user' ? 'User' : 'Planner'}: ${message.content}`;
    const separatorTokens = kept.length > 0 ? estimateTextTokens('\n\n') : 0;
    const lineTokens = estimateTextTokens(line);
    if (kept.length === 0) {
      const fitted =
        lineTokens <= input.maxTokens ? line : truncateToTokenBudget(line, input.maxTokens);
      kept.unshift(fitted);
      usedTokens += estimateTextTokens(fitted);
      continue;
    }
    if (usedTokens + separatorTokens + lineTokens > input.maxTokens) break;
    kept.unshift(line);
    usedTokens += separatorTokens + lineTokens;
  }
  let transcript = kept.join('\n\n');
  if (input.summary) {
    const summaryHeader = 'Compacted conversation summary:\n';
    const separator = transcript ? '\n\n' : '';
    const remaining =
      input.maxTokens - estimateTextTokens(transcript) - estimateTextTokens(separator);
    if (remaining > 0) {
      const summaryBlock = truncateToTokenBudget(`${summaryHeader}${input.summary}`, remaining);
      transcript = `${summaryBlock}${separator}${transcript}`;
    }
  }
  if (!transcript) return truncateToTokenBudget('(no messages yet)', input.maxTokens);
  return truncateToTokenBudget(transcript, input.maxTokens);
}

function composePlanUserContent(prelude: string, transcript: string, footer: string): string {
  return [prelude, '', 'Planner conversation:', transcript, '', footer].join('\n');
}

/**
 * Ensures the non-history planner payload plus tools leaves room for at least
 * the requested history reserve, trimming the largest fixed text section if
 * needed.
 */
function fitFixedPlannerPayload(input: {
  sections: string[];
  toolsTokens: number;
  maxTokens: number;
  minHistoryReserve: number;
}): string[] {
  const sections = [...input.sections];
  const maxFixed = Math.max(1, input.maxTokens - input.minHistoryReserve);
  const fixedTotal = () =>
    input.toolsTokens + sections.reduce((total, section) => total + estimateTextTokens(section), 0);
  while (fixedTotal() > maxFixed) {
    const overflow = fixedTotal() - maxFixed;
    let largestIndex = -1;
    let largestTokens = 0;
    sections.forEach((section, index) => {
      const tokens = estimateTextTokens(section);
      if (tokens > largestTokens) {
        largestTokens = tokens;
        largestIndex = index;
      }
    });
    if (largestIndex < 0 || largestTokens <= 16) break;
    const target = Math.max(16, largestTokens - overflow);
    const next = truncateToTokenBudget(sections[largestIndex]!, target);
    if (estimateTextTokens(next) >= largestTokens) break;
    sections[largestIndex] = next;
  }
  return sections;
}

function issueLines(issues: PlanIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path ? ` at ${issue.path}` : '';
      return `- ${issue.code}${path}: ${issue.message}`;
    })
    .join('\n');
}

function repairPrompt(issues: PlanIssue[]): string {
  return [
    'The previous response could not be accepted. Fix every issue below and return the complete plan JSON object again.',
    issueLines(issues),
    'Return only one JSON object matching the plan schema. Do not include Markdown fences, prose, or commentary.',
  ].join('\n\n');
}

/**
 * Extracts the first complete JSON object from model output.
 *
 * The model is asked for a bare object, but models occasionally wrap the
 * payload in a fence or add a short sentence. This parser is deliberately
 * strict about the JSON itself; schema and semantic checks still run after it.
 */
export function extractJsonObject(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());

  const firstBrace = trimmed.indexOf('{');
  if (firstBrace >= 0) {
    const lastBrace = findMatchingBrace(trimmed, firstBrace);
    if (lastBrace >= 0) {
      candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try the next candidate.
    }
  }

  return null;
}

function findMatchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return -1;
}

function isStructuredOutputUnsupported(error: unknown): boolean {
  return (
    error instanceof InferenceError &&
    error.code === 'TENSORFOLD_HTTP_ERROR' &&
    /structured output|response_format|guided_/i.test(error.message)
  );
}

function inferenceErrorToAppError(error: unknown): unknown {
  if (!(error instanceof InferenceError)) return error;

  const unavailable =
    error.code === 'TENSORFOLD_UNAVAILABLE' || error.code === 'TENSORFOLD_TIMEOUT';
  return new AppError(unavailable ? 503 : 502, error.code, error.message, {
    inferenceCode: error.code,
    status: error.status,
    details: error.details,
  });
}

export class PlannerService {
  private readonly planGenerationLocks = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly runService: RunService,
    private readonly inference: InferenceClient,
    private readonly repositoryInspector?: RepositoryInspector,
    private readonly contextManager: ContextManager = new ContextManager({ store, inference }),
  ) {}

  async chat(runId: string, message: string): Promise<RunDetail> {
    const run = this.requireRun(runId);
    this.assertChatAllowed(run);
    const planner = this.requirePlanner(runId);
    const project = this.requireProject(run);
    this.assertPrdFits(project);
    const content = message.trim();
    if (!content) {
      throw unprocessable('EMPTY_MESSAGE', 'The planner message cannot be empty');
    }

    this.store.appendPlannerMessage({ runId, role: 'user', content });

    try {
      const budgets = this.plannerContextBudgets();
      const repositoryContext = truncateToTokenBudget(
        await this.repositoryContext(runId),
        budgets.repositoryTokens,
      );
      const tools = this.plannerTools(runId, planner.agent.id);
      const recallEnabled = tools.some((tool) => tool.function.name === 'context_recall');
      const noteEnabled = tools.some((tool) => tool.function.name === 'context_note');
      const contextFlags = { noteEnabled, recallEnabled };
      const rawSystemContent = this.buildChatSystemContent(
        run,
        project,
        planner,
        repositoryContext,
        budgets,
        contextFlags,
      );
      const toolsTokens = estimateToolsTokens(tools);
      const maxTokens = this.contextManager.config.maxTokens;
      const minHistoryReserve = Math.max(
        16,
        Math.min(budgets.historyTokens, Math.floor(maxTokens * 0.2)),
      );
      const [systemContent] = fitFixedPlannerPayload({
        sections: [rawSystemContent],
        toolsTokens,
        maxTokens,
        minHistoryReserve,
      });
      const fixedTokens = estimateTextTokens(systemContent!) + toolsTokens;
      const historyBudgetTokens = Math.max(
        0,
        Math.min(budgets.historyTokens, maxTokens - fixedTokens - 8),
      );
      const prepared = await this.contextManager.preparePlannerContext({
        runId,
        agentId: planner.agent.id,
        purpose: 'planner_chat',
        history: this.store.listPlannerMessages(runId),
        fixedTokens,
        historyBudgetTokens,
        contextRecallEnabled: recallEnabled,
      });
      const messages: InferenceMessage[] = [
        { role: 'system', content: systemContent! },
        ...(prepared.summaryMessage ? [prepared.summaryMessage] : []),
        ...prepared.recentPlannerMessages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
      ];
      const messageIds: (number | null)[] = messages.map(() => null);
      const conversation = { pending: [] as InferenceMessage[] };
      if (!this.plannerHasSystemMessage(runId, planner.agent.id)) {
        conversation.pending.push(messages[0]!);
      }
      const currentUserMessage = messages.at(-1);
      if (currentUserMessage) conversation.pending.push(currentUserMessage);
      const pinnedHeaderCount = messages.length;
      const pendingAgentMessages = this.appendPendingPlannerAgentMessages(
        runId,
        planner.agent.id,
        messages,
        conversation,
      );
      messageIds.push(...messages.slice(messageIds.length).map(() => null));
      const response = await this.requestWithPlannerTools({
        runId,
        agentId: planner.agent.id,
        purpose: 'planner_chat',
        messages,
        messageIds,
        conversation,
        pendingAgentMessages,
        tools,
        turns: { count: 0 },
        maxTurns: this.plannerMaxTurns(runId, planner.agent.id),
        temperature: 0.2,
        pinnedHeaderCount,
        contextRecallEnabled: recallEnabled,
        refreshPrompt: (current) => {
          if (current[0]?.role === 'system') {
            const [refreshedSystem] = fitFixedPlannerPayload({
              sections: [
                this.buildChatSystemContent(
                  run,
                  project,
                  planner,
                  repositoryContext,
                  budgets,
                  contextFlags,
                ),
              ],
              toolsTokens,
              maxTokens,
              minHistoryReserve,
            });
            current[0] = { role: 'system', content: refreshedSystem! };
          }
        },
        toolRoundEventType: 'planner.chat.tool_round',
        maxTurnsMessage: 'The planner exceeded the configured turn limit during chat',
      });
      let answer = response.content.trim();
      if (!answer) {
        throw new AppError(502, 'PLANNER_EMPTY_RESPONSE', 'The planner returned an empty response');
      }
      if (response.finishReason === 'length') {
        answer = `${answer}\n\n[Response truncated at the model output token limit.]`;
      }

      this.store.appendPlannerMessage({ runId, role: 'assistant', content: answer });
      this.appendUsageEvent(runId, planner.agent.id, 'planner.chat.completed', response);
      return this.runService.getRunDetail(runId);
    } catch (error) {
      this.store.appendEvent({
        runId,
        type: 'planner.chat.failed',
        agentId: planner.agent.id,
        payload: {
          code:
            error instanceof InferenceError
              ? error.code
              : error instanceof AppError
                ? error.code
                : 'PLANNER_CHAT_FAILED',
        },
      });
      throw inferenceErrorToAppError(error);
    }
  }

  async generatePlan(runId: string): Promise<RunDetail> {
    const run = this.requireRun(runId);
    this.assertPlanGenerationAllowed(run);
    if (this.planGenerationLocks.has(runId)) {
      throw conflict(
        'PLAN_GENERATION_IN_PROGRESS',
        'The planner is already generating a plan for this run',
      );
    }

    this.planGenerationLocks.add(runId);
    try {
      return await this.generatePlanUnlocked(runId, run);
    } finally {
      this.planGenerationLocks.delete(runId);
    }
  }

  private async generatePlanUnlocked(runId: string, run: Run): Promise<RunDetail> {
    const planner = this.requirePlanner(runId);
    const project = this.requireProject(run);
    this.assertPrdFits(project);

    const budgets = this.plannerContextBudgets();
    const repositoryContext = truncateToTokenBudget(
      await this.repositoryContext(runId),
      budgets.repositoryTokens,
    );
    const tools = this.plannerTools(runId, planner.agent.id);
    const recallEnabled = tools.some((tool) => tool.function.name === 'context_recall');
    const noteEnabled = tools.some((tool) => tool.function.name === 'context_note');
    const contextFlags = { noteEnabled, recallEnabled };
    const toolsTokens = estimateToolsTokens(tools);
    const maxTokens = this.contextManager.config.maxTokens;
    const minHistoryReserve = Math.max(
      16,
      Math.min(budgets.historyTokens, Math.floor(maxTokens * 0.2)),
    );
    const rawPlanSystem = this.buildPlanSystemContent(planner, contextFlags);
    const rawPlanPrelude = this.buildPlanPrelude({
      runId,
      plannerAgentId: planner.agent.id,
      project,
      repositoryContext,
      budgets,
    });
    const planFooter = 'Produce the complete plan JSON now.';
    const [planSystemContent, planPrelude] = fitFixedPlannerPayload({
      sections: [rawPlanSystem, rawPlanPrelude],
      toolsTokens,
      maxTokens,
      minHistoryReserve,
    });
    const fixedTokens =
      estimateTextTokens(planSystemContent!) +
      estimateTextTokens(composePlanUserContent(planPrelude!, '', planFooter)) +
      toolsTokens;
    const historyBudgetTokens = Math.max(
      0,
      Math.min(budgets.historyTokens, maxTokens - fixedTokens - 8),
    );
    let prepared: PlannerContextResult;
    try {
      prepared = await this.contextManager.preparePlannerContext({
        runId,
        agentId: planner.agent.id,
        purpose: 'planner_plan',
        history: this.store.listPlannerMessages(runId),
        fixedTokens,
        historyBudgetTokens,
        contextRecallEnabled: recallEnabled,
      });
    } catch (error) {
      this.store.appendEvent({
        runId,
        type: 'planner.plan.failed',
        agentId: planner.agent.id,
        payload: {
          attempts: 0,
          stage: 'context_preparation',
          code:
            error instanceof InferenceError
              ? error.code
              : error instanceof AppError
                ? error.code
                : 'PLANNER_PLAN_CONTEXT_FAILED',
        },
      });
      throw inferenceErrorToAppError(error);
    }
    const userContent = composePlanUserContent(
      planPrelude!,
      formatBoundedPlannerTranscript({
        summary: prepared.summary,
        messages: prepared.recentPlannerMessages,
        maxTokens: historyBudgetTokens,
      }),
      planFooter,
    );
    const messages: InferenceMessage[] = [
      { role: 'system', content: planSystemContent! },
      { role: 'user', content: userContent },
    ];
    const messageIds: (number | null)[] = messages.map(() => null);
    const conversation = { pending: [] as InferenceMessage[] };
    if (!this.plannerHasSystemMessage(runId, planner.agent.id)) {
      conversation.pending.push(messages[0]!);
    }
    const pinnedHeaderCount = messages.length;
    const pendingAgentMessages = this.appendPendingPlannerAgentMessages(
      runId,
      planner.agent.id,
      messages,
      conversation,
    );
    messageIds.push(...messages.slice(messageIds.length).map(() => null));
    const turns = { count: 0 };
    const maxTurns = this.plannerMaxTurns(runId, planner.agent.id);
    let nativeStructuredOutput = await this.detectNativeStructuredOutput();
    let attempt = 0;
    let lastIssues: PlanIssue[] = [];

    this.store.appendEvent({
      runId,
      type: 'planner.plan.started',
      agentId: planner.agent.id,
      payload: {
        nativeStructuredOutput,
        toolDrivenInspection: tools.length > 0 && !nativeStructuredOutput,
      },
    });

    while (attempt < MAX_PLAN_ATTEMPTS) {
      let response: InferenceChatResponse;

      try {
        response = await this.requestWithPlannerTools({
          runId,
          agentId: planner.agent.id,
          purpose: 'planner_plan',
          messages,
          messageIds,
          conversation,
          pendingAgentMessages,
          // Some OpenAI-compatible servers reject tools alongside a strict
          // response_format, and models bound to a fixed JSON schema may never
          // emit tool calls. Tool-driven inspection runs on the prompt-fallback
          // path, which is the normal path for the currently served model.
          tools: nativeStructuredOutput ? [] : tools,
          turns,
          maxTurns,
          temperature: 0,
          pinnedHeaderCount,
          contextRecallEnabled: recallEnabled,
          ...(nativeStructuredOutput
            ? {
                responseFormat: {
                  name: 'spec_lathe_plan',
                  description: 'A Spec Lathe design and task plan',
                  schema: PLAN_JSON_SCHEMA,
                  strict: true,
                },
              }
            : {}),
          refreshPrompt: (current) => {
            const refreshedPrelude = this.buildPlanPrelude({
              runId,
              plannerAgentId: planner.agent.id,
              project,
              repositoryContext,
              budgets,
            });
            const [refreshedSystem, fittedPrelude] = fitFixedPlannerPayload({
              sections: [this.buildPlanSystemContent(planner, contextFlags), refreshedPrelude],
              toolsTokens,
              maxTokens,
              minHistoryReserve,
            });
            if (current[0]?.role === 'system') {
              current[0] = { role: 'system', content: refreshedSystem! };
            }
            if (current[1]?.role === 'user') {
              current[1] = {
                role: 'user',
                content: composePlanUserContent(
                  fittedPrelude!,
                  formatBoundedPlannerTranscript({
                    summary: prepared.summary,
                    messages: prepared.recentPlannerMessages,
                    maxTokens: historyBudgetTokens,
                  }),
                  planFooter,
                ),
              };
            }
          },
          toolRoundEventType: 'planner.plan.tool_round',
          maxTurnsMessage: 'The planner exceeded the configured turn limit while drafting a plan',
        });
      } catch (error) {
        if (nativeStructuredOutput && isStructuredOutputUnsupported(error)) {
          nativeStructuredOutput = false;
          this.store.appendEvent({
            runId,
            type: 'planner.plan.native_output_unsupported',
            agentId: planner.agent.id,
            payload: { message: error instanceof Error ? error.message : String(error) },
          });
          continue;
        }

        this.store.appendEvent({
          runId,
          type: 'planner.plan.failed',
          agentId: planner.agent.id,
          payload: {
            attempts: attempt,
            code:
              error instanceof InferenceError
                ? error.code
                : error instanceof AppError
                  ? error.code
                  : 'INFERENCE_FAILED',
          },
        });
        throw inferenceErrorToAppError(error);
      }

      attempt += 1;
      const candidate = extractJsonObject(response.content);
      let validation: { plan?: PlanContent; issues: PlanIssue[] };

      if (candidate === null) {
        validation = {
          issues: [
            {
              code: 'INVALID_JSON',
              message: 'The response did not contain a parseable JSON object',
            },
          ],
        };
      } else {
        validation = this.runService.validatePlanForRun(runId, candidate);
      }

      const issues = [...validation.issues];
      if (response.finishReason === 'length') {
        issues.unshift({
          code: 'OUTPUT_TRUNCATED',
          message: 'The response hit the output token limit before the plan was complete',
        });
      }

      this.store.appendEvent({
        runId,
        type: 'planner.plan.attempt',
        agentId: planner.agent.id,
        payload: {
          attempt,
          nativeStructuredOutput,
          finishReason: response.finishReason,
          usage: response.usage,
          issues,
        },
      });

      if (validation.plan && issues.length === 0) {
        const detail = this.runService.submitPlan(runId, validation.plan);
        const version = detail.run.planVersion;
        const blockingCount = validation.plan.blockingQuestions.length;
        this.store.appendPlannerMessage({
          runId,
          role: 'assistant',
          content:
            detail.run.status === 'awaiting_answers'
              ? `I drafted plan v${version} with ${blockingCount} blocking question${blockingCount === 1 ? '' : 's'} that need answers before approval. ${validation.plan.summary}`
              : `I drafted plan v${version} for review. ${validation.plan.summary}`,
        });
        this.store.appendEvent({
          runId,
          type: 'planner.plan.generated',
          agentId: planner.agent.id,
          payload: {
            version,
            status: detail.run.status,
            attempt,
            nativeStructuredOutput,
            blockingQuestionCount: blockingCount,
            assumptionCount: validation.plan.assumptions.length,
            usage: response.usage,
          },
        });
        return this.runService.getRunDetail(runId);
      }

      lastIssues = issues;
      // requestWithPlannerTools already appended the assistant response to the
      // model messages; persist only the new repair instruction as a turn.
      const repairMessage: InferenceMessage = { role: 'user', content: repairPrompt(issues) };
      messages.push(repairMessage);
      conversation.pending.push(repairMessage);
    }

    this.store.appendEvent({
      runId,
      type: 'planner.plan.failed',
      agentId: planner.agent.id,
      payload: { attempts: attempt, issues: lastIssues },
    });
    throw unprocessable('PLAN_GENERATION_FAILED', 'The planner could not produce a valid plan', {
      attempts: attempt,
      issues: lastIssues,
    });
  }

  private plannerContextBudgets(): PlannerContextBudgets {
    const maxTokens = this.contextManager.config.maxTokens;
    return {
      prdTokens: Math.max(1, Math.floor(maxTokens * 0.28)),
      repositoryTokens: Math.max(1, Math.floor(maxTokens * 0.1)),
      planTokens: Math.max(1, Math.floor(maxTokens * 0.12)),
      questionTokens: Math.max(1, Math.floor(maxTokens * 0.04)),
      historyTokens: Math.max(1, Math.floor(maxTokens * 0.2)),
    };
  }

  private buildChatSystemContent(
    run: Run,
    project: Project,
    planner: { agent: RunAgent; prompt: string },
    repositoryContext: string,
    budgets: PlannerContextBudgets,
    contextFlags: { noteEnabled: boolean; recallEnabled: boolean },
  ): string {
    const plan = this.store.getPlan(run.id);
    const lines = [
      planner.prompt,
      '',
      '## Chat mode',
      'You are speaking with the user in the planner chat. Answer in natural language or Markdown.',
      'Keep chat replies concise and conversational. Do not produce the full design document or task breakdown in chat.',
      'Do not emit a plan JSON object in chat. A separate "Draft plan" action generates the plan artifact from this conversation.',
      'If the user asks for a plan, briefly summarize the intended shape and tell them to use Draft plan.',
      'Ask only questions that materially change scope, architecture, acceptance criteria, credentials, or the definition of done.',
      'Batch blocking questions and avoid asking anything answerable from the PRD, repository inspection, or tools. Record non-blocking assumptions instead of asking.',
      'Structured blocking questions and assumptions live in the plan artifact; use Draft plan to capture them and to redraft after answers.',
      'You can call the read-only repository tools repo_list, repo_read, and repo_search when they are provided to inspect files beyond the bounded snapshot.',
      'The repository inspection below is read-only and bounded. Use it and the tools to ground answers in the current repository; do not claim to have inspected files you did not read.',
      'Earliest planner messages may be replaced by a compaction summary when the context grows large. Original messages and tool results remain durably stored.',
    ];
    if (contextFlags.noteEnabled) {
      lines.push(
        'Use context_note to save persistent working notes that survive compaction and future chats.',
      );
    }
    if (contextFlags.recallEnabled) {
      lines.push(
        'Use context_recall to retrieve relevant notes, earlier messages, tool calls, or evidence when needed.',
      );
    }
    lines.push(
      '',
      `Project: ${project.name}`,
      formatProjectRepository(project),
      '',
      repositoryContext,
      '',
      'PRD:',
      '<prd>',
      truncateToTokenBudget(project.prdMarkdown, budgets.prdTokens),
      '</prd>',
      '',
      'Configured roster:',
      formatRoster(this.store.listRunAgents(run.id).filter((agent) => agent.status !== 'retired')),
      '',
      'Communication topology:',
      formatCommunicationTopology(this.store, run.id),
      '',
      formatCurrentPlan(plan, budgets.planTokens),
      '',
      formatQuestionContext(
        plan,
        plan ? this.store.listQuestionAnswers(run.id, plan.version) : [],
        plan ? this.store.getQuestionOverride(run.id, plan.version) : null,
        budgets.questionTokens,
      ),
      '',
      this.contextManager.formatWorkingNotesForPrompt(run.id, planner.agent.id),
    );
    return lines.join('\n');
  }

  private buildPlanSystemContent(
    planner: { agent: RunAgent; prompt: string },
    contextFlags: { noteEnabled: boolean; recallEnabled: boolean },
  ): string {
    const lines = [
      planner.prompt,
      '',
      '## Plan artifact mode',
      'You are producing the complete plan artifact in a separate synthesis step. Return only one JSON object that matches the schema below.',
      'Do not include Markdown fences, prose, or commentary. Put the design document inside designMarkdown as a Markdown string.',
      'Every requirement needs a stable ID and each non-deferred requirement must map to at least one task. Every task needs a role that exists in the configured roster, a dependency list, and objective acceptance criteria. Include at least one task with role "reviewer" for independent sign-off; plans without a reviewer task are rejected.',
      'Set integrationPolicy to "review" when the PRD requires human review before merging; otherwise use "auto-merge". Never propose force-push or automatic branch deletion.',
      'Use blockingQuestions only for questions whose answers materially change architecture, scope, acceptance criteria, credentials, or the definition of done. Minimize and batch them; first use the PRD, conversation, repository inspection, and tools to resolve what you can. Each blocking question needs a stable id, question, optional reason, and optional options. If blockingQuestions is non-empty the run moves to awaiting_answers and approval/execution are blocked until every question is answered or explicitly overridden, so still return the best complete tentative plan and design.',
      'Record non-blocking assumptions in assumptions. Summarize key assumptions and any open blocking questions in designMarkdown as well.',
      'Use the conversation and repository inspection as design context, and incorporate any recorded question answers or override, but produce a complete plan, not a patch or a description of a plan.',
      'You can call the read-only repository tools repo_list, repo_read, and repo_search when they are provided to inspect files beyond the bounded snapshot before returning the plan.',
      'The repository inspection is read-only and bounded. Do not claim to have inspected files you did not read.',
      'For existing repositories, use the inspection and tools to avoid re-planning functionality that already exists and to map new work to the actual structure.',
      'Keep the design concise (aim for under 1,500 words) and use the minimum number of tasks that satisfies the PRD. Do not repeat the PRD verbatim inside designMarkdown.',
      'A compaction summary may replace earlier planner messages.',
    ];
    if (contextFlags.noteEnabled) {
      lines.push('Use context_note to save durable notes across chats and compaction.');
    }
    if (contextFlags.recallEnabled) {
      lines.push(
        'Use context_recall when you need durable notes or historical details compacted away.',
      );
    }
    lines.push('', 'Plan JSON Schema:', JSON.stringify(PLAN_JSON_SCHEMA, null, 2));
    return lines.join('\n');
  }

  private buildPlanPrelude(input: {
    runId: string;
    plannerAgentId: string;
    project: Project;
    repositoryContext: string;
    budgets: PlannerContextBudgets;
  }): string {
    const plan = this.store.getPlan(input.runId);
    return [
      `Project: ${input.project.name}`,
      formatProjectRepository(input.project),
      '',
      input.repositoryContext,
      '',
      'PRD:',
      '<prd>',
      truncateToTokenBudget(input.project.prdMarkdown, input.budgets.prdTokens),
      '</prd>',
      '',
      'Configured roster:',
      formatRoster(
        this.store.listRunAgents(input.runId).filter((agent) => agent.status !== 'retired'),
      ),
      '',
      'Communication topology:',
      formatCommunicationTopology(this.store, input.runId),
      '',
      formatCurrentPlan(plan, input.budgets.planTokens),
      '',
      formatQuestionContext(
        plan,
        plan ? this.store.listQuestionAnswers(input.runId, plan.version) : [],
        plan ? this.store.getQuestionOverride(input.runId, plan.version) : null,
        input.budgets.questionTokens,
      ),
      '',
      this.contextManager.formatWorkingNotesForPrompt(input.runId, input.plannerAgentId),
    ].join('\n');
  }

  private plannerRepositoryTools(): InferenceFunctionTool[] {
    return typeof this.repositoryInspector?.runTool === 'function'
      ? plannerRepositoryToolDefinitions()
      : [];
  }

  private plannerTools(runId: string, agentId: string): InferenceFunctionTool[] {
    const tools = this.plannerRepositoryTools();
    const config = this.store.getRunAgentConfig(runId, agentId);
    if (config && agentToolIsEnabled(config.tools, 'agent_message')) {
      tools.push(agentMessageToolDefinition);
    }
    if (config && agentToolIsEnabled(config.tools, 'context_note')) {
      tools.push(contextNoteToolDefinition);
    }
    if (config && agentToolIsEnabled(config.tools, 'context_recall')) {
      tools.push(contextRecallToolDefinition);
    }
    return tools;
  }

  private serializePlannerToolOutcome(outcome: RepositoryToolOutcome): string {
    return serializeValueWithinTokenBudget(
      {
        ok: outcome.ok,
        output: outcome.output,
        error: outcome.error,
      },
      this.contextManager.config.toolOutputTokens,
    );
  }

  private appendPendingPlannerAgentMessages(
    runId: string,
    plannerAgentId: string,
    messages: InferenceMessage[],
    conversation: { pending: InferenceMessage[] },
  ): AgentMessage[] {
    const pending = this.store.listUndeliveredAgentMessages(runId, plannerAgentId);
    if (pending.length === 0) return [];
    for (const message of pending) {
      const inbound: InferenceMessage = {
        role: 'user',
        content: formatInboundAgentMessage(this.store, message),
      };
      messages.push(inbound);
      conversation.pending.push(inbound);
    }
    return pending;
  }

  private plannerMaxTurns(runId: string, agentId: string): number {
    const config = this.store.getRunAgentConfig(runId, agentId);
    return Math.max(1, config?.maxTurns ?? DEFAULT_PLANNER_MAX_TURNS);
  }

  private async executePlannerTool(
    runId: string,
    agentId: string,
    call: InferenceToolCall,
  ): Promise<RepositoryToolOutcome> {
    const tools = this.plannerTools(runId, agentId);
    let outcome: RepositoryToolOutcome;

    if (!tools.some((tool) => tool.function.name === call.name)) {
      outcome = { ok: false, error: `Tool not available: ${call.name}` };
    } else if (call.argumentsError) {
      outcome = { ok: false, error: `Invalid tool arguments: ${call.argumentsError}` };
    } else if (call.name === 'agent_message') {
      const parsed = agentMessageArgumentsSchema.safeParse(call.arguments);
      const sender = this.store.listRunAgents(runId).find((agent) => agent.id === agentId);
      if (!parsed.success) {
        outcome = { ok: false, error: 'agent_message requires a recipient and non-empty message' };
      } else if (!sender) {
        outcome = { ok: false, error: 'Planner agent not found in this run' };
      } else {
        const result = sendAgentMessage({
          store: this.store,
          runId,
          sender,
          recipientRef: parsed.data.recipient,
          content: parsed.data.message,
        });
        outcome = result.ok
          ? {
              ok: true,
              output: `Message #${result.message.id} sent to ${result.message.recipientAgentId}.`,
            }
          : { ok: false, error: result.error };
      }
    } else if (call.name === 'context_note') {
      outcome = this.contextManager.executeContextNoteTool({
        runId,
        agentId,
        arguments: call.arguments,
      });
    } else if (call.name === 'context_recall') {
      outcome = this.contextManager.executeContextRecallTool({
        runId,
        agentId,
        includePlannerMessages: true,
        runWide: true,
        arguments: call.arguments,
      });
    } else {
      try {
        outcome = await this.repositoryInspector!.runTool!(runId, call.name, call.arguments);
      } catch (error) {
        outcome = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    this.store.appendEvent({
      runId,
      type: 'planner.repository.tool',
      agentId,
      payload: {
        tool: call.name,
        arguments: outcome.ok ? call.arguments : null,
        ok: outcome.ok,
        error: outcome.error ?? null,
      },
    });
    return outcome;
  }

  private plannerHasSystemMessage(runId: string, agentId: string): boolean {
    return this.store
      .listConversationMessages(runId, { agentId })
      .some((message) => message.role === 'system');
  }

  private persistPendingPlannerMessages(
    input: {
      runId: string;
      agentId: string;
      messages: InferenceMessage[];
      messageIds: (number | null)[];
      conversation: { pending: InferenceMessage[] };
    },
    inferenceRequestId: number | null,
  ): number[] {
    const pending = input.conversation.pending.splice(0);
    const ids: number[] = [];
    for (const message of pending) {
      const record = this.store.appendConversationMessage({
        runId: input.runId,
        agentId: input.agentId,
        inferenceRequestId,
        role: message.role,
        content: message.content,
        name: message.name ?? null,
        toolCallId: message.toolCallId ?? null,
        toolCalls: message.toolCalls ?? [],
      });
      ids.push(record.id);
      const index = input.messages.indexOf(message);
      if (index >= 0) input.messageIds[index] = record.id;
    }
    return ids;
  }

  private async requestWithPlannerTools(input: {
    runId: string;
    agentId: string;
    purpose: string;
    messages: InferenceMessage[];
    messageIds: (number | null)[];
    conversation: { pending: InferenceMessage[] };
    pendingAgentMessages: AgentMessage[];
    tools: InferenceFunctionTool[];
    turns: { count: number };
    maxTurns: number;
    temperature: number;
    responseFormat?: InferenceChatRequest['responseFormat'];
    refreshPrompt?: (messages: InferenceMessage[]) => void;
    pinnedHeaderCount: number;
    contextRecallEnabled: boolean;
    toolRoundEventType: string;
    maxTurnsMessage: string;
  }): Promise<InferenceChatResponse> {
    while (true) {
      if (input.turns.count >= input.maxTurns) {
        throw new AppError(
          422,
          'PLANNER_MAX_TURNS',
          `${input.maxTurnsMessage} (limit: ${input.maxTurns} turns)`,
        );
      }

      // Persist pending messages before compaction so conversation history
      // keeps original message rows before any compaction summary row.
      const pendingIds = this.persistPendingPlannerMessages(input, null);
      input.refreshPrompt?.(input.messages);
      const compaction = await this.contextManager.maybeCompactPlannerRequestContext({
        runId: input.runId,
        agentId: input.agentId,
        purpose: input.purpose === 'planner_plan' ? 'planner_plan' : 'planner_chat',
        messages: input.messages,
        messageIds: input.messageIds,
        pinnedCount: input.pinnedHeaderCount,
        tools: input.tools,
        contextRecallEnabled: input.contextRecallEnabled,
      });
      if (compaction.compacted) {
        input.messages.splice(0, input.messages.length, ...compaction.messages);
        input.messageIds.splice(0, input.messageIds.length, ...compaction.messageIds);
      }
      const request: InferenceChatRequest = {
        messages: [...input.messages],
        temperature: input.temperature,
        ...(input.tools.length > 0 ? { tools: input.tools, toolChoice: 'auto' as const } : {}),
        ...(input.responseFormat ? { responseFormat: input.responseFormat } : {}),
      };
      const requestRecord = this.store.beginInferenceRequest({
        runId: input.runId,
        agentId: input.agentId,
        purpose: input.purpose,
        request,
      });
      if (pendingIds.length > 0) {
        this.store.updateConversationMessagesInferenceRequest(pendingIds, requestRecord.id);
      }
      const startedAt = Date.now();
      let response: InferenceChatResponse;
      try {
        response = await this.inference.chat(request);
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const message = error instanceof Error ? error.message : String(error);
        this.store.finishInferenceRequest(requestRecord.id, {
          status: 'failed',
          durationMs,
          error: message,
        });
        this.store.appendEvent({
          runId: input.runId,
          type: 'planner.inference.failed',
          agentId: input.agentId,
          payload: { inferenceRequestId: requestRecord.id, purpose: input.purpose, error: message },
        });
        throw error;
      }
      const durationMs = Date.now() - startedAt;
      input.turns.count += 1;
      const taskUsage = {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        reasoningTokens: response.usage.reasoningTokens ?? 0,
        cachedTokens: response.usage.cachedInputTokens ?? 0,
        totalTokens: response.usage.totalTokens,
      };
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
        usage: taskUsage,
        durationMs,
      });
      this.store.appendUsage({
        runId: input.runId,
        agentId: input.agentId,
        taskId: null,
        model: response.model,
        usage: taskUsage,
        requestDurationMs: durationMs,
      });
      this.store.appendEvent({
        runId: input.runId,
        type: 'planner.inference.completed',
        agentId: input.agentId,
        payload: {
          inferenceRequestId: requestRecord.id,
          purpose: input.purpose,
          model: response.model,
          finishReason: response.finishReason,
          usage: taskUsage,
          durationMs,
        },
      });

      const assistantMessage: InferenceMessage = {
        role: 'assistant',
        content: response.content,
        toolCalls: response.toolCalls,
      };
      input.messages.push(assistantMessage);
      input.messageIds.push(null);
      input.conversation.pending.push(assistantMessage);
      this.persistPendingPlannerMessages(input, requestRecord.id);
      if (input.pendingAgentMessages.length > 0) {
        markAgentMessagesDelivered({
          store: this.store,
          runId: input.runId,
          recipientAgentId: input.agentId,
          messages: input.pendingAgentMessages.splice(0),
        });
      }
      if (response.toolCalls.length === 0) return response;

      const toolResults: { name: string; ok: boolean; error: string | null }[] = [];
      for (const call of response.toolCalls) {
        const toolStartedAt = Date.now();
        const toolRecord = this.store.beginToolCall({
          runId: input.runId,
          agentId: input.agentId,
          toolCallId: call.id,
          toolName: call.name,
          arguments: call.arguments,
        });
        const outcome = await this.executePlannerTool(input.runId, input.agentId, call);
        const toolDurationMs = Date.now() - toolStartedAt;
        this.store.finishToolCall(toolRecord.id, {
          outcome,
          durationMs: toolDurationMs,
        });
        this.store.appendEvent({
          runId: input.runId,
          type: 'agent.tool.completed',
          agentId: input.agentId,
          payload: {
            toolRecordId: toolRecord.id,
            toolCallId: call.id,
            toolName: call.name,
            ok: outcome.ok,
            exitCode: null,
            purpose: input.purpose,
            durationMs: toolDurationMs,
          },
        });
        toolResults.push({ name: call.name, ok: outcome.ok, error: outcome.error ?? null });
        const toolMessage: InferenceMessage = {
          role: 'tool',
          name: call.name,
          toolCallId: call.id,
          content: this.serializePlannerToolOutcome(outcome),
        };
        input.messages.push(toolMessage);
        input.messageIds.push(null);
        input.conversation.pending.push(toolMessage);
        this.persistPendingPlannerMessages(input, requestRecord.id);
        const checkpoint = this.store.appendCheckpoint({
          runId: input.runId,
          agentId: input.agentId,
          label: 'after_tool_call',
          toolCallId: call.id,
          state: {
            turn: input.turns.count,
            purpose: input.purpose,
            messages: input.messages,
          },
        });
        this.store.appendEvent({
          runId: input.runId,
          type: 'run.checkpoint.created',
          agentId: input.agentId,
          payload: {
            checkpointId: checkpoint.id,
            label: checkpoint.label,
            toolCallId: call.id,
            purpose: input.purpose,
          },
        });
      }

      this.store.appendEvent({
        runId: input.runId,
        type: input.toolRoundEventType,
        agentId: input.agentId,
        payload: {
          turn: input.turns.count,
          toolCalls: toolResults,
          usage: response.usage,
        },
      });
    }
  }

  private async detectNativeStructuredOutput(): Promise<boolean> {
    try {
      const models = await this.inference.listModels();
      const selected = this.inference.defaultModel
        ? models.find((model) => model.id === this.inference.defaultModel)
        : models[0];
      return selected?.capabilities?.structures === true;
    } catch {
      return false;
    }
  }

  private appendUsageEvent(
    runId: string,
    agentId: string,
    type: string,
    response: InferenceChatResponse,
  ): void {
    this.store.appendEvent({
      runId,
      type,
      agentId,
      payload: {
        model: response.model,
        finishReason: response.finishReason,
        usage: response.usage,
      },
    });
  }

  private async repositoryContext(runId: string): Promise<string> {
    if (!this.repositoryInspector) {
      return 'Repository inspection: unavailable because no VM-backed workspace inspector is configured.';
    }

    try {
      const result = await this.repositoryInspector.inspect(runId);
      if (result.snapshot) return formatRepositorySnapshot(result.snapshot);
      return `Repository inspection: unavailable (${result.error ?? 'unknown error'}).`;
    } catch (error) {
      return `Repository inspection: unavailable (${error instanceof Error ? error.message : String(error)}).`;
    }
  }

  private requireRun(runId: string): Run {
    const run = this.store.getRun(runId);
    if (!run) throw notFound('RUN_NOT_FOUND', `Run not found: ${runId}`);
    return run;
  }

  private requirePlanner(runId: string): { agent: RunAgent; prompt: string } {
    const roster = this.store.listRunAgents(runId);
    const agent = roster.find((candidate) => candidate.role === 'planner') ?? roster[0];
    if (!agent) {
      throw new AppError(500, 'PLANNER_MISSING', 'The run has no planner agent');
    }
    const prompt = this.store.getRunAgentPrompt(runId, agent.id);
    if (!prompt) {
      throw new AppError(500, 'PLANNER_PROMPT_MISSING', 'The run planner has no system prompt');
    }
    return { agent, prompt };
  }

  private requireProject(run: Run): Project {
    const project = this.store.getProject(run.projectId);
    if (!project) throw notFound('PROJECT_NOT_FOUND', `Project not found: ${run.projectId}`);
    return project;
  }

  private assertPrdFits(project: Project): void {
    const maxTokens = this.plannerContextBudgets().prdTokens;
    const prdTokens = estimateTextTokens(project.prdMarkdown);
    if (prdTokens > maxTokens) {
      throw unprocessable(
        'PRD_TOO_LARGE_FOR_PLANNER',
        `The PRD is too large for the planner context (about ${prdTokens} tokens; maximum ${maxTokens} tokens)`,
      );
    }
  }

  private assertChatAllowed(run: Run): void {
    if (run.status === 'draft') {
      throw conflict('RUN_NOT_PLANNING', 'Start the run before chatting with the planner');
    }
    if (run.status === 'approved') {
      throw conflict(
        'PLAN_ALREADY_APPROVED',
        'The design is approved. Start a new run to change it.',
      );
    }
    if (!CHAT_STATUSES.has(run.status)) {
      throw conflict(
        'RUN_NOT_CHATTABLE',
        run.status === 'executing' || run.status === 'waiting_for_user'
          ? 'Stop the run before giving the planner new instructions'
          : `The run cannot chat from status ${run.status}`,
      );
    }
  }

  private assertPlanGenerationAllowed(run: Run): void {
    if (!PLAN_GENERATION_STATUSES.has(run.status)) {
      throw conflict(
        'PLAN_NOT_ACCEPTING',
        run.status === 'stopped'
          ? 'Resume the run before drafting a plan'
          : `The run cannot generate a plan from status ${run.status}`,
      );
    }
  }
}
