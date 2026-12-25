import { posix } from 'node:path';
import { z } from 'zod';
import type { Plan } from '../../shared/plan';
import type {
  AgentMessage,
  AgentSession,
  ConversationMessageRecord,
  RunAgent,
  RunAgentConfig,
  RunTask,
  RunWorktree,
  TaskAttempt,
  TaskUsage,
} from '../../shared/types';
import { AppError, conflict, notFound } from '../errors';
import type {
  InferenceChatResponse,
  InferenceClient,
  InferenceFunctionTool,
  InferenceMessage,
  InferenceToolCall,
  InferenceUsage,
} from '../inference/types';
import type { Store } from '../persistence/store';
import { redactText } from '../redaction';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';
import { agentSlotKey } from '../../shared/topology';
import {
  agentMessageArgumentsSchema,
  agentMessageToolDefinition,
  agentToolIsEnabled,
  formatInboundAgentMessage,
  markAgentMessagesDelivered,
  resolveAllowedRecipients,
  sendAgentMessage,
} from './communication-topology';
import {
  ContextManager,
  contextNoteToolDefinition,
  contextRecallToolDefinition,
  estimateMessagesTokens,
  truncateToTokenBudget,
  type ContextManagementConfig,
} from './context-manager';
import {
  buildRunEnvironmentPrelude,
  hydrateEnvironmentSecrets,
  resolveAppliedEnvironment,
} from './environment-config-service';

export interface TaskWorktreeProvisioner {
  createTaskWorktree(runId: string, taskId: string): Promise<RunWorktree>;
}

export interface AgentRuntimeOptions {
  store: Store;
  inference: InferenceClient;
  vm: VmCommandExecutor;
  worktrees: TaskWorktreeProvisioner;
  contextManager?: ContextManager;
  contextConfig?: Partial<ContextManagementConfig>;
}

export interface RunTaskOptions {
  agentId?: string;
}

export interface TaskRuntimeResult {
  task: RunTask;
  attempt: TaskAttempt;
  session: AgentSession;
  summary: string;
  commit: string | null;
}

const TOOL_TIMEOUT_MS = 10 * 60_000;
const MAX_NO_TOOL_NUDGES = 2;
const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/i;

const reviewSchema = z
  .object({
    verdict: z.enum(['pass', 'fail']),
    findings: z.array(z.string().trim().min(1)).default([]),
    requiredChanges: z.array(z.string().trim().min(1)).default([]),
  })
  .superRefine((value, context) => {
    if (value.verdict === 'fail' && value.requiredChanges.length === 0) {
      context.addIssue({
        code: 'custom',
        message: 'A failed review must list at least one required change',
        path: ['requiredChanges'],
      });
    }
  });

const completionSchema = z.object({
  summary: z.string().trim().min(1).max(20_000),
  acceptanceCriteria: z
    .array(
      z.object({
        criterion: z.string().trim().min(1),
        evidence: z.string().trim().min(1),
      }),
    )
    .min(1),
  tests: z
    .array(
      z.object({
        command: z.string().trim().min(1),
        exitCode: z.number().int(),
        summary: z.string().trim().default(''),
      }),
    )
    .default([]),
  unresolvedIssues: z.array(z.string().trim().min(1)).default([]),
  review: reviewSchema.optional(),
});

export type TaskCompletion = z.infer<typeof completionSchema>;

const pathArgument = z.string().trim().min(1).max(1_000);
const repoReadArguments = z.object({ path: pathArgument });
const repoWriteArguments = z.object({ path: pathArgument, content: z.string().max(200_000) });
const gitCommitArguments = z.object({ message: z.string().trim().min(1).max(500) });
const commandArguments = z.object({ command: z.string().trim().min(1).max(2_000) });

const TOOL_DEFINITIONS: Record<string, InferenceFunctionTool> = {
  repo_read: {
    type: 'function',
    function: {
      name: 'repo_read',
      description: 'Read a file inside the task worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the worktree root.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  repo_write: {
    type: 'function',
    function: {
      name: 'repo_write',
      description: 'Write a file inside the task worktree. The parent directory must exist.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the worktree root.' },
          content: { type: 'string', description: 'Full file content to write.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  git_status: {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Show the working tree status for the task worktree.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  git_diff: {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Show the diff of the task worktree against HEAD.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  git_commit: {
    type: 'function',
    function: {
      name: 'git_commit',
      description: 'Stage all changes and commit them on the task branch.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Commit message.' },
        },
        required: ['message'],
        additionalProperties: false,
      },
    },
  },
  tests_run: {
    type: 'function',
    function: {
      name: 'tests_run',
      description: 'Run a test or verification command in the task worktree and capture evidence.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to run in the worktree root.' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
  shell: {
    type: 'function',
    function: {
      name: 'shell',
      description: 'Run a non-destructive shell command in the task worktree.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to run in the worktree root.' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
  agent_message: agentMessageToolDefinition,
  context_note: contextNoteToolDefinition,
  context_recall: contextRecallToolDefinition,
  task_complete: {
    type: 'function',
    function: {
      name: 'task_complete',
      description:
        'Finish the task with a summary, evidence for every acceptance criterion, test results, and unresolved issues.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          acceptanceCriteria: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                criterion: { type: 'string' },
                evidence: { type: 'string' },
              },
              required: ['criterion', 'evidence'],
              additionalProperties: false,
            },
          },
          tests: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                command: { type: 'string' },
                exitCode: { type: 'integer' },
                summary: { type: 'string' },
              },
              required: ['command', 'exitCode'],
              additionalProperties: false,
            },
          },
          unresolvedIssues: {
            type: 'array',
            items: { type: 'string' },
          },
          review: {
            type: 'object',
            description: 'Required for reviewer tasks; other roles should omit it.',
            properties: {
              verdict: { type: 'string', enum: ['pass', 'fail'] },
              findings: { type: 'array', items: { type: 'string' } },
              requiredChanges: { type: 'array', items: { type: 'string' } },
            },
            required: ['verdict'],
            additionalProperties: false,
          },
        },
        required: ['summary', 'acceptanceCriteria'],
        additionalProperties: false,
      },
    },
  },
};

const TOOL_REQUIREMENTS: Record<string, string[]> = {
  repo_read: ['repo_read'],
  repo_write: ['repo_write'],
  git_status: ['shell', 'git_commit', 'repo_read'],
  git_diff: ['shell', 'git_commit', 'repo_read'],
  git_commit: ['git_commit', 'repo_write'],
  tests_run: ['tests_run', 'shell'],
  shell: ['shell'],
  agent_message: ['agent_message'],
  context_note: [],
  context_recall: [],
  task_complete: [],
};

const FORBIDDEN_COMMANDS: RegExp[] = [
  /(^|\s)git\s+push\b/i,
  /(^|\s)git\s+reset\s+--hard\b/i,
  /(^|\s)git\s+rebase\b/i,
  /(^|\s)git\s+branch\s+-[dD]\b/,
  /(^|\s)git\s+worktree\s+remove\b/i,
  /(^|\s)git\s+clean\s+-[a-z]*f/i,
  /(^|\s)sudo\b/i,
  /(^|\s)(shutdown|reboot|halt)\b/i,
  /rm\s+-rf\s+\/(\s|$)/i,
];

interface ToolOutcome {
  ok: boolean;
  output?: string;
  error?: string;
  exitCode?: number;
  commit?: string;
  completion?: TaskCompletion;
  test?: { command: string; exitCode: number; stdout: string; stderr: string };
}

interface RuntimeState {
  usage: TaskUsage;
  evidence: unknown[];
  commit: string | null;
  testRuns: { command: string; exitCode: number }[];
}

interface LoopContext {
  runId: string;
  executionGeneration: number;
  task: RunTask;
  plan: Plan;
  agent: RunAgentConfig;
  worktree: RunWorktree;
  attempt: TaskAttempt;
  session: AgentSession;
  tools: InferenceFunctionTool[];
  allowedRecipients: RunAgent[];
  injectedAgentMessageIds: Set<number>;
  messageIds: (number | null)[];
  state: RuntimeState;
}

function zeroUsage(): TaskUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
  };
}

function addUsage(total: TaskUsage, usage: InferenceUsage): TaskUsage {
  const cachedTokens = usage.cachedInputTokens ?? 0;
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    reasoningTokens: total.reasoningTokens + (usage.reasoningTokens ?? 0),
    cachedTokens: total.cachedTokens + cachedTokens,
    totalTokens: total.totalTokens + usage.totalTokens,
  };
}

function redactToolOutcome(outcome: ToolOutcome): ToolOutcome {
  return {
    ...outcome,
    output: outcome.output === undefined ? undefined : redactText(outcome.output),
    error: outcome.error === undefined ? undefined : redactText(outcome.error),
    test: outcome.test
      ? {
          ...outcome.test,
          stdout: redactText(outcome.test.stdout),
          stderr: redactText(outcome.test.stderr),
        }
      : undefined,
  };
}

function serializeOutcome(outcome: ToolOutcome, toolOutputTokens: number): string {
  return JSON.stringify({
    ...outcome,
    output:
      outcome.output === undefined
        ? undefined
        : truncateToTokenBudget(outcome.output, toolOutputTokens),
    error:
      outcome.error === undefined
        ? undefined
        : truncateToTokenBudget(outcome.error, toolOutputTokens),
    test: outcome.test
      ? {
          ...outcome.test,
          stdout: truncateToTokenBudget(outcome.test.stdout, toolOutputTokens),
          stderr: truncateToTokenBudget(outcome.test.stderr, toolOutputTokens),
        }
      : undefined,
  });
}

function normalizeRelativePath(raw: string): string {
  const value = raw.trim();
  if (!value || value.includes('\0') || posix.isAbsolute(value)) {
    throw new AppError(422, 'TOOL_PATH_INVALID', 'The path must be relative to the worktree');
  }
  const normalized = posix.normalize(value);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new AppError(422, 'TOOL_PATH_ESCAPE', 'The path escapes the task worktree');
  }
  return normalized;
}

function isForbiddenCommand(command: string): boolean {
  return FORBIDDEN_COMMANDS.some((pattern) => pattern.test(command));
}

function normalizeCriterion(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeToolName(name: string): string {
  return name.replaceAll('.', '_');
}

export function availableTools(agentTools: string[]): InferenceFunctionTool[] {
  // Template tool lists historically used dotted names (repo.read). Inference
  // function names must match [A-Za-z0-9_-]+, so normalize both sides.
  const normalizedAgentTools = new Set(agentTools.map(normalizeToolName));
  return Object.entries(TOOL_DEFINITIONS)
    .filter(([name]) => {
      const required = TOOL_REQUIREMENTS[name] ?? [];
      return required.length === 0 || required.some((tool) => normalizedAgentTools.has(tool));
    })
    .map(([, definition]) => definition);
}

function buildSystemPrompt(
  agent: RunAgentConfig,
  worktree: RunWorktree,
  allowedRecipients: readonly RunAgent[],
  workingNotes: string,
): string {
  const lines = [
    agent.systemPrompt,
    '',
    'You are executing exactly one approved task in Spec Lathe.',
    `Task worktree: ${worktree.path}`,
    `Task branch: ${worktree.branch}`,
    'Operate only inside the worktree. Use the provided tools and keep changes limited to the task scope.',
    'Do not push, merge, rebase, reset --hard, or delete branches.',
    'Commit your changes with git_commit and call task_complete with evidence for every acceptance criterion.',
    'Copy each acceptance criterion verbatim into task_complete.acceptanceCriteria[].criterion.',
    'In task_complete.tests, include only commands actually executed with tests_run, copy each command verbatim with its real exitCode, and do not append status text or summarize other shell commands.',
    'Your conversation may be compacted automatically as it grows. Original messages, tool calls, and results remain durably stored.',
    'Use context_note to save durable persistent working notes keyed by name; notes survive compaction, later turns, and future tasks in this run.',
    'Use context_recall to retrieve relevant working notes and earlier messages, tool calls, agent messages, or evidence when details may have been compacted or you need to check history.',
    '',
    workingNotes,
  ];
  if (agentToolIsEnabled(agent.tools, 'agent_message')) {
    lines.push('', 'Communication topology:');
    if (allowedRecipients.length > 0) {
      lines.push(
        'You may use agent_message only with these permitted recipients. Messages to any other agent are rejected:',
        ...allowedRecipients.map(
          (recipient) =>
            `- ${recipient.name} (id: ${recipient.id}, role: ${recipient.role}, slot: ${agentSlotKey(recipient)})`,
        ),
      );
    } else {
      lines.push(
        'No outgoing agent_message recipients are permitted for this agent; agent_message calls will be rejected.',
      );
    }
    lines.push('Do not use agent_message to contact the user.');
  }
  if (agent.role === 'tester') {
    lines.push(
      'As a tester, run at least one test with tests_run. task_complete is rejected while the latest result for any test command is failing or no test evidence exists.',
    );
  }
  if (agent.role === 'reviewer') {
    lines.push(
      'As a reviewer, include review { verdict: "pass" | "fail", findings, requiredChanges } in task_complete. A fail verdict must include requiredChanges.',
    );
  }
  return lines.join('\n');
}

function buildUserPrompt(input: {
  projectName: string;
  prdMarkdown: string;
  plan: Plan;
  task: RunTask;
  dependencies: RunTask[];
  dependencyResults?: Record<string, { summary: string | null; commit: string | null }>;
  prdTokens?: number;
  designTokens?: number;
}): string {
  const criteria = input.task.acceptanceCriteria.map((criterion) => `- ${criterion}`).join('\n');
  const scopes = input.task.fileScopes.length
    ? input.task.fileScopes.map((scope) => `- ${scope}`).join('\n')
    : '- No declared file scopes';
  const dependencies = input.dependencies.length
    ? input.dependencies
        .map((task) => {
          const result = input.dependencyResults?.[task.planTaskId];
          const summary = result?.summary
            ? ` — ${truncateToTokenBudget(result.summary.replace(/\s+/g, ' '), 500)}`
            : '';
          const commit = result?.commit ? ` [commit ${result.commit}]` : '';
          return `- ${task.planTaskId} (${task.status}): ${task.title}${summary}${commit}`;
        })
        .join('\n')
    : '- No dependencies';

  return [
    `Project: ${input.projectName}`,
    '',
    'PRD:',
    input.prdTokens === undefined
      ? input.prdMarkdown
      : truncateToTokenBudget(input.prdMarkdown, input.prdTokens),
    '',
    `Plan summary: ${input.plan.summary}`,
    '',
    'Design:',
    input.designTokens === undefined
      ? input.plan.designMarkdown
      : truncateToTokenBudget(input.plan.designMarkdown, input.designTokens),
    '',
    `Task ${input.task.planTaskId}: ${input.task.title}`,
    input.task.description,
    '',
    'Acceptance criteria:',
    criteria,
    '',
    'File scopes:',
    scopes,
    '',
    'Dependencies:',
    dependencies,
  ].join('\n');
}

/**
 * Runs one persisted task through a fake or real inference client and a real
 * tool loop. Git integration, pushes, and merges stay outside this runtime.
 */
export class AgentRuntime {
  private readonly contextManager: ContextManager;

  constructor(private readonly options: AgentRuntimeOptions) {
    this.contextManager =
      options.contextManager ??
      new ContextManager({
        store: options.store,
        inference: options.inference,
        config: options.contextConfig,
      });
  }

  async runTask(
    runId: string,
    taskId: string,
    options: RunTaskOptions = {},
  ): Promise<TaskRuntimeResult> {
    const run = this.options.store.getRun(runId);
    if (!run) throw notFound('RUN_NOT_FOUND', `Run not found: ${runId}`);
    const task = this.options.store.getTask(taskId);
    if (!task || task.runId !== runId) {
      throw notFound('TASK_NOT_FOUND', `Task ${taskId} was not found in run ${runId}`);
    }
    if (run.status !== 'executing') {
      throw conflict(
        'RUN_NOT_EXECUTING',
        `Run ${runId} is ${run.status}; tasks can only run while executing`,
      );
    }
    const executionGeneration = this.options.store.getRunExecutionGeneration(runId);
    if (task.status !== 'queued' && task.status !== 'failed') {
      throw conflict(
        'TASK_NOT_RUNNABLE',
        `Task ${task.planTaskId} cannot run from status ${task.status}`,
      );
    }
    const dependencies = this.options.store
      .listRunTasks(runId)
      .filter((candidate) => task.dependsOn.includes(candidate.planTaskId));
    const unmet = dependencies.filter((dependency) => dependency.status !== 'succeeded');
    if (unmet.length > 0) {
      throw conflict(
        'TASK_DEPENDENCIES_NOT_READY',
        `Task ${task.planTaskId} is waiting on ${unmet.map((dep) => dep.planTaskId).join(', ')}`,
      );
    }

    const plan = this.options.store.getPlan(runId);
    if (!plan) throw conflict('PLAN_MISSING', `Run ${runId} has no plan to execute`);
    const project = this.options.store.getProject(run.projectId);
    if (!project) throw notFound('PROJECT_NOT_FOUND', `Project not found for run ${runId}`);

    // Hydration must succeed before claiming an attempt, agent, or worktree. A
    // missing or unreadable VM secret is a run-level configuration error, not
    // a task attempt failure, so the task stays queued for retry after resume.
    const appliedEnvironment = resolveAppliedEnvironment(this.options.store, runId);
    let hydrationFailure: unknown = null;
    try {
      await hydrateEnvironmentSecrets(this.options.vm, appliedEnvironment);
    } catch (error) {
      hydrationFailure = error;
    }
    const currentRun = this.options.store.getRun(runId);
    if (
      !currentRun ||
      currentRun.status !== 'executing' ||
      this.options.store.getRunExecutionGeneration(runId) !== executionGeneration
    ) {
      throw new AppError(
        409,
        'RUN_STOPPED',
        'Execution was stopped before the task attempt started',
      );
    }
    if (hydrationFailure) {
      throw hydrationFailure;
    }

    const agent = this.selectAgent(runId, task, options.agentId);
    if (agent.role === 'planner') {
      throw conflict('PLANNER_TASK_FORBIDDEN', 'The planner cannot execute tasks');
    }
    const tools = availableTools(agent.tools);
    const allowedRecipients = resolveAllowedRecipients(this.options.store, runId, agent);

    // A crash after this claim leaves the task, attempt, agent, and session
    // running. Startup reconciliation must reset those rows before retrying.
    const attempt = this.options.store.createTaskAttempt({ taskId, agentId: agent.id });
    const session = this.options.store.startAgentSession({ agentId: agent.id, taskId });
    const state: RuntimeState = {
      usage: zeroUsage(),
      evidence: [],
      commit: null,
      testRuns: [],
    };

    let worktree: RunWorktree;
    try {
      worktree = await this.options.worktrees.createTaskWorktree(runId, taskId);
    } catch (error) {
      this.recordFailure(task, attempt, session, agent, state, error);
      throw error;
    }

    const context: LoopContext = {
      runId,
      executionGeneration,
      task,
      plan,
      agent,
      worktree,
      attempt,
      session,
      tools,
      allowedRecipients,
      injectedAgentMessageIds: new Set<number>(),
      messageIds: [],
      state,
    };

    let completion: TaskCompletion;
    try {
      completion = await this.executeLoop(context, project.name, project.prdMarkdown);
    } catch (error) {
      if (error instanceof AppError && error.code === 'RUN_STOPPED') {
        this.recordStop(task, attempt, session, agent, state);
        throw error;
      }
      this.recordFailure(task, attempt, session, agent, state, error);
      throw error;
    }

    const completionArtifact = this.options.store.appendArtifact({
      runId,
      agentId: agent.id,
      taskId,
      attemptId: attempt.id,
      kind: 'completion',
      name: `task-${task.planTaskId}-completion.json`,
      mediaType: 'application/json',
      content: JSON.stringify(completion, null, 2),
      metadata: {
        summary: completion.summary,
        commit: state.commit,
        tests: completion.tests.length,
        unresolvedIssues: completion.unresolvedIssues,
      },
    });
    this.options.store.appendEvent({
      runId,
      type: 'run.artifact.created',
      agentId: agent.id,
      taskId,
      payload: {
        artifactId: completionArtifact.id,
        kind: completionArtifact.kind,
        name: completionArtifact.name,
        attemptNumber: attempt.attemptNumber,
      },
    });

    const finishedAttempt = this.options.store.finishTaskAttempt(attempt.id, {
      status: 'succeeded',
      usage: state.usage,
      resultSummary: completion.summary,
      evidence: state.evidence,
      error: null,
    });
    const finishedSession = this.options.store.finishAgentSession(session.id, 'completed');
    const finishedTask = this.options.store.setTaskStatus(taskId, 'succeeded');
    this.options.store.setRunAgentStatus(agent.id, 'idle');

    return {
      task: finishedTask,
      attempt: finishedAttempt,
      session: finishedSession,
      summary: completion.summary,
      commit: state.commit,
    };
  }

  private selectAgent(runId: string, task: RunTask, agentId?: string): RunAgentConfig {
    const agents = this.options.store.listRunAgents(runId);
    const candidate = agentId
      ? agents.find((agent) => agent.id === agentId)
      : agents.find((agent) => agent.role === task.role && agent.status === 'idle');
    if (!candidate) {
      throw conflict(
        'AGENT_UNAVAILABLE',
        `No idle agent is available for role ${task.role} in run ${runId}`,
      );
    }
    if (candidate.role !== task.role) {
      throw conflict(
        'AGENT_ROLE_MISMATCH',
        `Agent ${candidate.id} has role ${candidate.role}, not ${task.role}`,
      );
    }
    if (candidate.status !== 'idle') {
      throw conflict('AGENT_BUSY', `Agent ${candidate.id} is not idle`);
    }
    const config = this.options.store.getRunAgentConfig(runId, candidate.id);
    if (!config) throw notFound('AGENT_NOT_FOUND', `Agent ${candidate.id} was not found`);
    return config;
  }

  private persistMessage(
    context: LoopContext,
    message: InferenceMessage,
    inferenceRequestId: number | null = null,
  ): ConversationMessageRecord {
    return this.options.store.appendConversationMessage({
      runId: context.runId,
      agentId: context.agent.id,
      taskId: context.task.id,
      attemptId: context.attempt.id,
      sessionId: context.session.id,
      inferenceRequestId,
      role: message.role,
      content: message.content,
      name: message.name ?? null,
      toolCallId: message.toolCallId ?? null,
      toolCalls: message.toolCalls ?? [],
    });
  }

  private refreshSystemPrompt(context: LoopContext, messages: InferenceMessage[]): void {
    const systemMessage = messages[0];
    if (!systemMessage || systemMessage.role !== 'system') return;
    messages[0] = {
      role: 'system',
      content: buildSystemPrompt(
        context.agent,
        context.worktree,
        context.allowedRecipients,
        this.contextManager.formatWorkingNotesForPrompt(context.runId, context.agent.id),
      ),
    };
  }

  private assertRunExecuting(runId: string, executionGeneration: number, message: string): void {
    const run = this.options.store.getRun(runId);
    if (
      !run ||
      run.status !== 'executing' ||
      this.options.store.getRunExecutionGeneration(runId) !== executionGeneration
    ) {
      throw new AppError(409, 'RUN_STOPPED', message);
    }
  }

  private deliverInboundAgentMessages(
    context: LoopContext,
    messages: InferenceMessage[],
  ): AgentMessage[] {
    const pending = this.options.store
      .listUndeliveredAgentMessages(context.runId, context.agent.id)
      .filter((message) => !context.injectedAgentMessageIds.has(message.id));
    if (pending.length === 0) return [];
    for (const message of pending) {
      context.injectedAgentMessageIds.add(message.id);
      const inbound: InferenceMessage = {
        role: 'user',
        content: formatInboundAgentMessage(this.options.store, message),
      };
      messages.push(inbound);
      const record = this.persistMessage(context, inbound);
      context.messageIds.push(record.id);
    }
    return pending;
  }

  private async executeLoop(
    context: LoopContext,
    projectName: string,
    prdMarkdown: string,
  ): Promise<TaskCompletion> {
    const dependencies = this.options.store
      .listRunTasks(context.runId)
      .filter((task) => context.task.dependsOn.includes(task.planTaskId));
    const dependencyResults: Record<string, { summary: string | null; commit: string | null }> = {};
    for (const dependency of dependencies) {
      const succeededAttempt = this.options.store
        .listTaskAttempts(dependency.id)
        .filter((attempt) => attempt.status === 'succeeded')
        .at(-1);
      const commitEvidence = this.options.store
        .listTaskEvidence(dependency.id)
        .filter((entry) => entry.kind === 'commit')
        .at(-1);
      const commitPayload = commitEvidence?.payload as { commit?: unknown } | undefined;
      dependencyResults[dependency.planTaskId] = {
        summary: succeededAttempt?.resultSummary ?? null,
        commit: typeof commitPayload?.commit === 'string' ? commitPayload.commit : null,
      };
    }
    const messages: InferenceMessage[] = [
      {
        role: 'system',
        content: buildSystemPrompt(
          context.agent,
          context.worktree,
          context.allowedRecipients,
          this.contextManager.formatWorkingNotesForPrompt(context.runId, context.agent.id),
        ),
      },
      {
        role: 'user',
        content: buildUserPrompt({
          projectName,
          prdMarkdown,
          plan: context.plan,
          task: context.task,
          dependencies,
          dependencyResults,
          prdTokens: Math.max(256, Math.floor(this.contextManager.config.maxTokens * 0.35)),
          designTokens: Math.max(256, Math.floor(this.contextManager.config.maxTokens * 0.2)),
        }),
      },
    ];
    for (const message of messages) {
      const record = this.persistMessage(context, message);
      context.messageIds.push(record.id);
    }

    const maxTurns = Math.max(1, context.agent.maxTurns);
    let noToolNudges = 0;
    for (let turn = 0; turn < maxTurns; turn += 1) {
      this.assertRunExecuting(
        context.runId,
        context.executionGeneration,
        'Execution was stopped before the next turn',
      );
      this.refreshSystemPrompt(context, messages);
      const deliveredThisTurn = this.deliverInboundAgentMessages(context, messages);
      const compaction = await this.contextManager.maybeCompactTaskContext({
        runId: context.runId,
        agentId: context.agent.id,
        taskId: context.task.id,
        attemptId: context.attempt.id,
        sessionId: context.session.id,
        messages,
        messageIds: context.messageIds,
        tools: context.tools,
      });
      if (compaction.compacted) {
        messages.splice(0, messages.length, ...compaction.messages);
        context.messageIds.splice(0, context.messageIds.length, ...compaction.messageIds);
        context.state.usage = {
          inputTokens: context.state.usage.inputTokens + compaction.usage.inputTokens,
          outputTokens: context.state.usage.outputTokens + compaction.usage.outputTokens,
          reasoningTokens: context.state.usage.reasoningTokens + compaction.usage.reasoningTokens,
          cachedTokens: context.state.usage.cachedTokens + compaction.usage.cachedTokens,
          totalTokens: context.state.usage.totalTokens + compaction.usage.totalTokens,
        };
        this.refreshSystemPrompt(context, messages);
      }
      this.assertRunExecuting(
        context.runId,
        context.executionGeneration,
        'Execution was stopped during context compaction',
      );
      const request = {
        messages: [...messages],
        tools: context.tools,
        toolChoice: 'auto' as const,
      };
      const requestRecord = this.options.store.beginInferenceRequest({
        runId: context.runId,
        agentId: context.agent.id,
        taskId: context.task.id,
        attemptId: context.attempt.id,
        purpose: 'task',
        request,
      });
      const startedAt = Date.now();
      let response: InferenceChatResponse;
      try {
        response = await this.options.inference.chat(request);
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const message = errorMessage(error);
        this.options.store.finishInferenceRequest(requestRecord.id, {
          status: 'failed',
          durationMs,
          error: message,
        });
        this.options.store.appendEvent({
          runId: context.runId,
          type: 'agent.inference.failed',
          agentId: context.agent.id,
          taskId: context.task.id,
          payload: {
            inferenceRequestId: requestRecord.id,
            attemptNumber: context.attempt.attemptNumber,
            error: message,
            durationMs,
          },
        });
        throw error;
      }
      const durationMs = Date.now() - startedAt;
      const taskUsage: TaskUsage = {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        reasoningTokens: response.usage.reasoningTokens ?? 0,
        cachedTokens: response.usage.cachedInputTokens ?? 0,
        totalTokens: response.usage.totalTokens,
      };
      context.state.usage = addUsage(context.state.usage, response.usage);
      this.options.store.finishInferenceRequest(requestRecord.id, {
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
      this.options.store.appendUsage({
        runId: context.runId,
        agentId: context.agent.id,
        taskId: context.task.id,
        model: response.model,
        usage: taskUsage,
        requestDurationMs: durationMs,
      });
      this.options.store.appendEvent({
        runId: context.runId,
        type: 'agent.inference.completed',
        agentId: context.agent.id,
        taskId: context.task.id,
        payload: {
          inferenceRequestId: requestRecord.id,
          attemptNumber: context.attempt.attemptNumber,
          model: response.model,
          finishReason: response.finishReason,
          usage: taskUsage,
          durationMs,
        },
      });
      this.options.store.touchAgentSession(context.session.id);

      const assistantMessage: InferenceMessage = {
        role: 'assistant',
        content: response.content,
        toolCalls: response.toolCalls,
      };
      messages.push(assistantMessage);
      const assistantRecord = this.persistMessage(context, assistantMessage, requestRecord.id);
      context.messageIds.push(assistantRecord.id);
      if (deliveredThisTurn.length > 0) {
        markAgentMessagesDelivered({
          store: this.options.store,
          runId: context.runId,
          recipientAgentId: context.agent.id,
          taskId: context.task.id,
          attemptId: context.attempt.id,
          messages: deliveredThisTurn,
        });
      }

      if (response.toolCalls.length === 0) {
        if (noToolNudges >= MAX_NO_TOOL_NUDGES) {
          throw new AppError(
            422,
            'AGENT_NO_TOOL_CALL',
            'The agent returned no tool calls before completing the task',
          );
        }
        noToolNudges += 1;
        const nudge: InferenceMessage = {
          role: 'user',
          content:
            'You must call one of the provided tools. Continue the task with tool calls and finish with task_complete; do not reply with prose only.',
        };
        messages.push(nudge);
        const nudgeRecord = this.persistMessage(context, nudge, requestRecord.id);
        context.messageIds.push(nudgeRecord.id);
        continue;
      }

      for (const call of response.toolCalls) {
        this.assertRunExecuting(
          context.runId,
          context.executionGeneration,
          'Execution was stopped before dispatching tool calls',
        );
        const toolStartedAt = Date.now();
        const toolRecord = this.options.store.beginToolCall({
          runId: context.runId,
          agentId: context.agent.id,
          taskId: context.task.id,
          attemptId: context.attempt.id,
          toolCallId: call.id,
          toolName: call.name,
          arguments: call.arguments,
        });
        const outcome = await this.executeTool(call, context);
        const toolDurationMs = Date.now() - toolStartedAt;
        const finishedTool = this.options.store.finishToolCall(toolRecord.id, {
          outcome,
          durationMs: toolDurationMs,
        });
        this.options.store.appendEvent({
          runId: context.runId,
          type: 'agent.tool.completed',
          agentId: context.agent.id,
          taskId: context.task.id,
          payload: {
            toolRecordId: finishedTool.id,
            toolCallId: call.id,
            toolName: call.name,
            ok: outcome.ok,
            exitCode: outcome.exitCode ?? outcome.test?.exitCode ?? null,
            attemptNumber: context.attempt.attemptNumber,
            durationMs: toolDurationMs,
          },
        });
        const toolMessage: InferenceMessage = {
          role: 'tool',
          name: call.name,
          toolCallId: call.id,
          content: serializeOutcome(outcome, this.contextManager.config.toolOutputTokens),
        };
        messages.push(toolMessage);
        const toolRecordMessage = this.persistMessage(context, toolMessage, requestRecord.id);
        context.messageIds.push(toolRecordMessage.id);

        const checkpoint = this.options.store.appendCheckpoint({
          runId: context.runId,
          agentId: context.agent.id,
          taskId: context.task.id,
          attemptId: context.attempt.id,
          sessionId: context.session.id,
          label: 'after_tool_call',
          toolCallId: call.id,
          state: {
            turn: turn + 1,
            messages,
            usage: context.state.usage,
            commit: context.state.commit,
          },
        });
        this.options.store.appendEvent({
          runId: context.runId,
          type: 'run.checkpoint.created',
          agentId: context.agent.id,
          taskId: context.task.id,
          payload: {
            checkpointId: checkpoint.id,
            label: checkpoint.label,
            toolCallId: call.id,
            attemptNumber: context.attempt.attemptNumber,
          },
        });

        if (call.name === 'task_complete' && outcome.completion) {
          return outcome.completion;
        }
      }
    }

    throw new AppError(
      422,
      'AGENT_MAX_TURNS',
      `Agent ${context.agent.id} exceeded ${maxTurns} turns without completing the task`,
    );
  }

  private async executeTool(call: InferenceToolCall, context: LoopContext): Promise<ToolOutcome> {
    if (!context.tools.some((tool) => tool.function.name === call.name)) {
      const outcome = { ok: false, error: `Tool not available: ${call.name}` };
      this.recordToolOutcome(call, context, outcome);
      return outcome;
    }
    if (call.argumentsError) {
      const outcome = { ok: false, error: `Invalid tool arguments: ${call.argumentsError}` };
      this.recordToolOutcome(call, context, outcome);
      return outcome;
    }

    let outcome: ToolOutcome;
    try {
      outcome = redactToolOutcome(await this.dispatchTool(call, context));
    } catch (error) {
      outcome = { ok: false, error: redactText(errorMessage(error)) };
    }

    this.recordToolOutcome(call, context, outcome);
    return outcome;
  }

  private recordToolOutcome(
    call: InferenceToolCall,
    context: LoopContext,
    outcome: ToolOutcome,
  ): void {
    this.options.store.appendTaskEvidence({
      taskId: context.task.id,
      taskAttemptId: context.attempt.id,
      kind: 'tool',
      summary: `${call.name} ${outcome.ok ? 'ok' : 'failed'}`,
      payload: {
        name: call.name,
        arguments: call.arguments,
        ok: outcome.ok,
        error: outcome.error ?? null,
        output:
          outcome.output === undefined
            ? null
            : truncateToTokenBudget(outcome.output, this.contextManager.config.toolOutputTokens),
      },
    });
    context.state.evidence.push({
      tool: call.name,
      ok: outcome.ok,
      error: outcome.error ?? null,
    });

    if (outcome.test) {
      context.state.testRuns.push({
        command: outcome.test.command,
        exitCode: outcome.test.exitCode,
      });
      this.options.store.appendTaskEvidence({
        taskId: context.task.id,
        taskAttemptId: context.attempt.id,
        kind: 'test',
        summary: `${outcome.test.command} exited ${outcome.test.exitCode}`,
        payload: {
          command: outcome.test.command,
          exitCode: outcome.test.exitCode,
          stdout: truncateToTokenBudget(
            outcome.test.stdout,
            this.contextManager.config.toolOutputTokens,
          ),
          stderr: truncateToTokenBudget(
            outcome.test.stderr,
            this.contextManager.config.toolOutputTokens,
          ),
        },
      });
    }
    if (outcome.commit) {
      context.state.commit = outcome.commit;
      this.options.store.appendTaskEvidence({
        taskId: context.task.id,
        taskAttemptId: context.attempt.id,
        kind: 'commit',
        summary: `Committed ${outcome.commit}`,
        payload: { commit: outcome.commit },
      });
    }
    if (outcome.completion) {
      this.options.store.appendTaskEvidence({
        taskId: context.task.id,
        taskAttemptId: context.attempt.id,
        kind: 'summary',
        summary: outcome.completion.summary,
        payload: outcome.completion,
      });
      if (outcome.completion.review && context.agent.role === 'reviewer') {
        this.options.store.appendTaskEvidence({
          taskId: context.task.id,
          taskAttemptId: context.attempt.id,
          kind: 'review',
          summary: `Review verdict: ${outcome.completion.review.verdict}`,
          payload: outcome.completion.review,
        });
      }
    }
  }

  private async dispatchTool(call: InferenceToolCall, context: LoopContext): Promise<ToolOutcome> {
    switch (call.name) {
      case 'repo_read':
        return this.repoRead(context.worktree, call.arguments);
      case 'repo_write':
        return this.repoWrite(context.worktree, call.arguments);
      case 'git_status':
        return this.gitStatus(context.worktree);
      case 'git_diff':
        return this.gitDiff(context.worktree);
      case 'git_commit':
        return this.gitCommit(context.worktree, call.arguments);
      case 'tests_run':
        return this.runCommand(context.worktree, call.arguments, 'tests_run', context.runId);
      case 'shell':
        return this.runCommand(context.worktree, call.arguments, 'shell', context.runId);
      case 'agent_message':
        return this.sendAgentMessageTool(context, call.arguments);
      case 'context_note':
        return this.contextManager.executeContextNoteTool({
          runId: context.runId,
          agentId: context.agent.id,
          taskId: context.task.id,
          attemptId: context.attempt.id,
          sessionId: context.session.id,
          arguments: call.arguments,
        });
      case 'context_recall':
        return this.contextManager.executeContextRecallTool({
          runId: context.runId,
          agentId: context.agent.id,
          arguments: call.arguments,
        });
      case 'task_complete':
        return this.completeTask(context, call.arguments);
      default:
        return { ok: false, error: `Unknown tool: ${call.name}` };
    }
  }

  private async repoRead(worktree: RunWorktree, rawArguments: unknown): Promise<ToolOutcome> {
    const parsed = repoReadArguments.safeParse(rawArguments);
    if (!parsed.success) return { ok: false, error: 'repo_read requires a relative path' };
    const path = normalizeRelativePath(parsed.data.path);
    const script = [
      'set -e',
      `base=$(cd ${shellQuote(worktree.path)} && pwd -P)`,
      `target=$(cd ${shellQuote(worktree.path)} && realpath -q -- ${shellQuote(path)})`,
      `case "$target" in "$base"/*) ;; *) echo PATH_ESCAPE; exit 5 ;; esac`,
      'cat "$target"',
    ].join('\n');
    const result = await this.options.vm.run(script, { timeoutMs: TOOL_TIMEOUT_MS });
    if (result.exitCode !== 0) {
      return {
        ok: false,
        error:
          result.stdout.trim() || result.stderr.trim() || `read failed with ${result.exitCode}`,
      };
    }
    return { ok: true, output: result.stdout };
  }

  private async repoWrite(worktree: RunWorktree, rawArguments: unknown): Promise<ToolOutcome> {
    const parsed = repoWriteArguments.safeParse(rawArguments);
    if (!parsed.success) {
      return { ok: false, error: 'repo_write requires a relative path and string content' };
    }
    const path = normalizeRelativePath(parsed.data.path);
    const script = [
      'set -e',
      `base=$(cd ${shellQuote(worktree.path)} && pwd -P)`,
      `target="$base"/${shellQuote(path)}`,
      'parent=$(dirname "$target")',
      `if [ ! -d "$parent" ]; then echo PATH_PARENT_MISSING; exit 4; fi`,
      `resolved=$(cd "$parent" && pwd -P)`,
      `case "$resolved" in "$base"|"$base"/*) ;; *) echo PATH_ESCAPE; exit 5 ;; esac`,
      `if [ -L "$target" ]; then echo PATH_SYMLINK; exit 6; fi`,
      `printf '%s' ${shellQuote(parsed.data.content)} > "$target"`,
    ].join('\n');
    const result = await this.options.vm.run(script, { timeoutMs: TOOL_TIMEOUT_MS });
    if (result.exitCode !== 0) {
      return {
        ok: false,
        error:
          result.stdout.trim() || result.stderr.trim() || `write failed with ${result.exitCode}`,
      };
    }
    return { ok: true, output: `Wrote ${path}` };
  }

  private async gitStatus(worktree: RunWorktree): Promise<ToolOutcome> {
    const result = await this.options.vm.run(
      `cd ${shellQuote(worktree.path)} && git status --porcelain`,
      { timeoutMs: TOOL_TIMEOUT_MS },
    );
    if (result.exitCode !== 0) {
      return { ok: false, error: result.stderr.trim() || 'git status failed' };
    }
    return { ok: true, output: result.stdout || '(clean)' };
  }

  private async gitDiff(worktree: RunWorktree): Promise<ToolOutcome> {
    const result = await this.options.vm.run(
      `cd ${shellQuote(worktree.path)} && git diff HEAD -- .`,
      { timeoutMs: TOOL_TIMEOUT_MS },
    );
    if (result.exitCode !== 0) {
      return { ok: false, error: result.stderr.trim() || 'git diff failed' };
    }
    return { ok: true, output: result.stdout || '(no changes)' };
  }

  private async gitCommit(worktree: RunWorktree, rawArguments: unknown): Promise<ToolOutcome> {
    const parsed = gitCommitArguments.safeParse(rawArguments);
    if (!parsed.success) return { ok: false, error: 'git_commit requires a commit message' };
    const script = [
      'set -e',
      `cd ${shellQuote(worktree.path)}`,
      'git add -A',
      'if git diff --cached --quiet; then echo NOTHING_TO_COMMIT; exit 7; fi',
      `git commit -m ${shellQuote(parsed.data.message)}`,
      'git rev-parse HEAD',
    ].join('\n');
    const result = await this.options.vm.run(script, { timeoutMs: TOOL_TIMEOUT_MS });
    const commit = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    if (result.exitCode !== 0 || !commit || !COMMIT_PATTERN.test(commit)) {
      return {
        ok: false,
        error:
          result.stdout.trim() || result.stderr.trim() || `commit failed with ${result.exitCode}`,
      };
    }
    return { ok: true, commit, output: `Committed ${commit}` };
  }

  private async runCommand(
    worktree: RunWorktree,
    rawArguments: unknown,
    toolName: string,
    runId: string,
  ): Promise<ToolOutcome> {
    const parsed = commandArguments.safeParse(rawArguments);
    if (!parsed.success) return { ok: false, error: `${toolName} requires a command` };
    if (isForbiddenCommand(parsed.data.command)) {
      return {
        ok: false,
        error: `COMMAND_BLOCKED: ${toolName} refuses destructive or integration commands`,
      };
    }
    const environmentPrelude = buildRunEnvironmentPrelude(this.options.store, runId);
    const script = [environmentPrelude, `cd ${shellQuote(worktree.path)} && ${parsed.data.command}`]
      .filter(Boolean)
      .join('\n');
    const result = await this.options.vm.run(script, { timeoutMs: TOOL_TIMEOUT_MS });
    const outcome: ToolOutcome = {
      ok: result.exitCode === 0,
      output: result.stdout,
      error: result.stderr || undefined,
      exitCode: result.exitCode,
    };
    if (toolName === 'tests_run') {
      outcome.test = {
        command: parsed.data.command,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    return outcome;
  }

  private sendAgentMessageTool(context: LoopContext, rawArguments: unknown): ToolOutcome {
    const parsed = agentMessageArgumentsSchema.safeParse(rawArguments);
    if (!parsed.success) {
      return { ok: false, error: 'agent_message requires a recipient and non-empty message' };
    }
    const result = sendAgentMessage({
      store: this.options.store,
      runId: context.runId,
      sender: context.agent,
      recipientRef: parsed.data.recipient,
      content: parsed.data.message,
      taskId: context.task.id,
      attemptId: context.attempt.id,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return {
      ok: true,
      output: `Message #${result.message.id} sent to ${result.message.recipientAgentId}.`,
    };
  }

  private completeTask(context: LoopContext, rawArguments: unknown): ToolOutcome {
    const parsed = completionSchema.safeParse(rawArguments);
    if (!parsed.success) {
      return {
        ok: false,
        error: `task_complete payload is invalid: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      };
    }
    const task = context.task;
    const completion = parsed.data;
    const reported = new Set(
      completion.acceptanceCriteria.map((item) => normalizeCriterion(item.criterion)),
    );
    const missing = task.acceptanceCriteria.filter(
      (criterion) => !reported.has(normalizeCriterion(criterion)),
    );
    if (missing.length > 0) {
      return {
        ok: false,
        error: `Missing acceptance-criteria evidence: ${missing.join('; ')}`,
      };
    }

    const recorded = context.state.testRuns;
    const unmatched = completion.tests.filter(
      (test) =>
        !recorded.some((run) => run.command === test.command && run.exitCode === test.exitCode),
    );
    if (unmatched.length > 0) {
      return {
        ok: false,
        error: `Reported test results must come from tests_run: ${unmatched
          .map((test) => `${test.command} (exit ${test.exitCode})`)
          .join('; ')}`,
      };
    }

    if (task.role === 'tester') {
      if (recorded.length === 0) {
        return {
          ok: false,
          error: 'Tester tasks must run at least one test with tests_run before completing',
        };
      }
      const latestByCommand = new Map<string, number>();
      for (const run of recorded) latestByCommand.set(run.command, run.exitCode);
      const failing = [...latestByCommand.entries()].filter(([, exitCode]) => exitCode !== 0);
      if (failing.length > 0) {
        return {
          ok: false,
          error: `Tester tasks cannot complete while tests are failing: ${failing
            .map(([command, exitCode]) => `${command} (exit ${exitCode})`)
            .join('; ')}`,
        };
      }
      if (completion.tests.length === 0) {
        return {
          ok: false,
          error: 'Tester task_complete must include at least one passing test result',
        };
      }
    }

    if (task.role === 'reviewer' && !completion.review) {
      return {
        ok: false,
        error: 'Reviewer task_complete must include a structured review verdict',
      };
    }

    return { ok: true, completion };
  }

  private recordStop(
    task: RunTask,
    attempt: TaskAttempt,
    session: AgentSession,
    agent: RunAgentConfig,
    state: RuntimeState,
  ): void {
    const message = 'Execution stopped by user';
    this.options.store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: attempt.id,
      kind: 'stopped',
      summary: message,
      payload: { stopped: true },
    });
    this.options.store.finishTaskAttempt(attempt.id, {
      status: 'stopped',
      usage: state.usage,
      resultSummary: null,
      evidence: state.evidence,
      error: message,
    });
    this.options.store.finishAgentSession(session.id, 'stopped');
    this.options.store.setTaskStatus(task.id, 'queued', null);
    this.options.store.setRunAgentStatus(agent.id, 'idle');
    this.options.store.appendEvent({
      runId: task.runId,
      taskId: task.id,
      type: 'run.task.stopped',
      payload: { planTaskId: task.planTaskId, attemptNumber: attempt.attemptNumber },
    });
  }

  private recordFailure(
    task: RunTask,
    attempt: TaskAttempt,
    session: AgentSession,
    agent: RunAgentConfig,
    state: RuntimeState,
    error: unknown,
  ): void {
    const message = errorMessage(error);
    this.options.store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: attempt.id,
      kind: 'error',
      summary: message,
      payload: { error: message },
    });
    this.options.store.finishTaskAttempt(attempt.id, {
      status: 'failed',
      usage: state.usage,
      resultSummary: null,
      evidence: state.evidence,
      error: message,
    });
    this.options.store.finishAgentSession(session.id, 'failed');
    this.options.store.setTaskStatus(task.id, 'failed', message);
    this.options.store.setRunAgentStatus(agent.id, 'idle');
  }
}
