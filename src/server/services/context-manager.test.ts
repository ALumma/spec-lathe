import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunAgentSnapshot } from '../domain/templates';
import type {
  InferenceChatRequest,
  InferenceChatResponse,
  InferenceClient,
  InferenceHealth,
  InferenceModel,
} from '../inference/types';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import {
  ContextManager,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTextTokens,
  loadContextManagementConfig,
  truncateToTokenBudget,
} from './context-manager';

const SECRET = 'github_pat_context_manager_secret_123456';

function agentSnapshot(role = 'worker'): RunAgentSnapshot {
  return {
    id: randomUUID(),
    templateKey: role,
    templateName: role,
    displayName: `${role} 1`,
    role,
    ordinal: 1,
    systemPrompt: `You are a ${role}.`,
    tools: ['shell'],
    permissions: [],
    maxTurns: 10,
    configHash: 'hash',
    sourcePath: `agents/${role}.md`,
    status: 'idle',
  };
}

function chatResponse(content: string): InferenceChatResponse {
  return {
    id: randomUUID(),
    model: 'fake-model',
    content,
    reasoning: null,
    toolCalls: [],
    finishReason: 'stop',
    usage: {
      inputTokens: 12,
      outputTokens: 6,
      totalTokens: 18,
    },
  };
}

class FakeInferenceClient implements InferenceClient {
  readonly baseUrl = 'http://fake.local/v1';
  readonly defaultModel = 'fake-model';
  readonly requests: InferenceChatRequest[] = [];
  readonly responses: Array<InferenceChatResponse | Error> = [];

  async health(): Promise<InferenceHealth> {
    return { status: 'ok' };
  }

  async listModels(): Promise<InferenceModel[]> {
    return [{ id: 'fake-model', capabilities: { structures: false } }];
  }

  async chat(request: InferenceChatRequest): Promise<InferenceChatResponse> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (!next) throw new Error('No fake inference response queued');
    if (next instanceof Error) throw next;
    return next;
  }
}

describe('context management', () => {
  let db: DatabaseConnection;
  let store: Store;
  let inference: FakeInferenceClient;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    inference = new FakeInferenceClient();
  });

  afterEach(() => {
    db.close();
  });

  function createRun() {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Context project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    const worker = agentSnapshot('worker');
    const planner = agentSnapshot('planner');
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: { repository: null },
      roster: [worker, planner],
    });
    return { project, run, worker, planner };
  }

  it('estimates and truncates context by tokens rather than fixed character caps', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('a'.repeat(40))).toBe(10);
    expect(estimateMessageTokens({ role: 'user', content: 'a'.repeat(40) })).toBeGreaterThan(
      estimateTextTokens('a'.repeat(40)),
    );

    const long = 'word '.repeat(500);
    const truncated = truncateToTokenBudget(long, 50);
    expect(estimateTextTokens(truncated)).toBeLessThanOrEqual(50);
    expect(truncated).toContain('truncated to fit context token budget');
    expect(truncateToTokenBudget('short', 50)).toBe('short');

    const messages = [
      { role: 'system' as const, content: 'system prompt' },
      { role: 'user' as const, content: 'a'.repeat(400) },
    ];
    const tools = [
      {
        type: 'function' as const,
        function: {
          name: 'shell',
          description: 'run shell',
          parameters: { type: 'object', properties: {} },
        },
      },
    ];
    expect(estimateRequestTokens(messages, tools)).toBeGreaterThan(
      estimateRequestTokens(messages, []),
    );
  });

  it('loads context management configuration from environment overrides', () => {
    const config = loadContextManagementConfig({
      SPEC_LATHE_CONTEXT_MAX_TOKENS: '12000',
      SPEC_LATHE_CONTEXT_TRIGGER_TOKENS: '9000',
      SPEC_LATHE_CONTEXT_RECENT_TOKENS: '3000',
      SPEC_LATHE_CONTEXT_SUMMARY_TOKENS: '500',
      SPEC_LATHE_CONTEXT_TOOL_OUTPUT_TOKENS: '700',
      SPEC_LATHE_CONTEXT_NOTES_TOKENS: '300',
    });
    expect(config).toEqual({
      maxTokens: 12000,
      compactionTriggerTokens: 9000,
      recentTokens: 3000,
      summaryTokens: 500,
      toolOutputTokens: 700,
      notesTokens: 300,
    });
    expect(() => loadContextManagementConfig({ SPEC_LATHE_CONTEXT_MAX_TOKENS: 'nope' })).toThrow(
      /positive integer/,
    );
  });

  it('persists redacted compaction records and working notes with upsert semantics', () => {
    const { run, worker } = createRun();
    const compaction = store.appendContextCompaction({
      runId: run.id,
      agentId: worker.id,
      scope: 'task',
      summary: `Summary containing ${SECRET}`,
      compactedMessageCount: 2,
      sourceMessageIds: [4, 5],
      tokenCountBefore: 500,
      tokenCountAfter: 120,
      metadata: { purpose: 'task', token: SECRET },
    });
    expect(compaction.summary).toContain('[redacted]');
    expect(JSON.stringify(compaction)).not.toContain(SECRET);
    expect(compaction.sourceMessageIds).toEqual([4, 5]);
    expect(store.listContextCompactions(run.id)).toHaveLength(1);
    expect(store.listContextCompactions(run.id, { agentId: worker.id })).toHaveLength(1);
    expect(store.listContextCompactions(run.id, { agentId: randomUUID() })).toEqual([]);
    expect(store.getLatestContextCompaction(run.id, 'task')?.id).toBe(compaction.id);
    expect(store.getLatestContextCompaction(run.id, 'planner')).toBeNull();

    const created = store.upsertWorkingNote({
      runId: run.id,
      agentId: worker.id,
      key: 'plan',
      content: `Remember ${SECRET}`,
      tags: ['alpha', SECRET],
    });
    expect(created.content).toContain('[redacted]');
    expect(JSON.stringify(created)).not.toContain(SECRET);
    expect(created.tags[1]).toBe('[redacted]');

    const updated = store.upsertWorkingNote({
      runId: run.id,
      agentId: worker.id,
      key: 'plan',
      content: 'Remember the updated marker',
      tags: ['beta'],
    });
    expect(updated.id).toBe(created.id);
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.content).toBe('Remember the updated marker');
    expect(updated.tags).toEqual(['beta']);
    expect(store.listWorkingNotes(run.id, { agentId: worker.id })).toHaveLength(1);
    expect(store.getWorkingNote(run.id, worker.id, 'plan')?.content).toBe(
      'Remember the updated marker',
    );

    const other = store.upsertWorkingNote({
      runId: run.id,
      agentId: null,
      key: 'plan',
      content: 'Run-level note',
    });
    expect(other.agentId).toBeNull();
    expect(store.listWorkingNotes(run.id)).toHaveLength(2);
    expect(store.deleteWorkingNote(run.id, worker.id, 'plan')).toBe(true);
    expect(store.deleteWorkingNote(run.id, worker.id, 'plan')).toBe(false);
    expect(store.listWorkingNotes(run.id)).toHaveLength(1);
  });

  it('creates, updates, redacts, and recalls persistent working notes', () => {
    const { run, worker } = createRun();
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 500,
        recentTokens: 100,
        summaryTokens: 50,
        toolOutputTokens: 120,
        notesTokens: 80,
      },
    });

    const invalid = manager.executeContextNoteTool({
      runId: run.id,
      agentId: worker.id,
      arguments: {},
    });
    expect(invalid.ok).toBe(false);

    const saved = manager.executeContextNoteTool({
      runId: run.id,
      agentId: worker.id,
      taskId: null,
      attemptId: null,
      sessionId: null,
      arguments: { key: 'findings', content: `Found ${SECRET}`, tags: ['security'] },
    });
    expect(saved.ok).toBe(true);
    expect(store.getWorkingNote(run.id, worker.id, 'findings')?.content).toContain('[redacted]');
    expect(store.listEvents(run.id).some((event) => event.type === 'context.note.saved')).toBe(
      true,
    );

    const prompt = manager.formatWorkingNotesForPrompt(run.id, worker.id);
    expect(prompt).toContain('findings');
    expect(prompt).toContain('[redacted]');
    expect(prompt).not.toContain(SECRET);
    expect(manager.formatWorkingNotesForPrompt(run.id, randomUUID())).toContain('(none yet)');

    store.appendConversationMessage({
      runId: run.id,
      agentId: worker.id,
      role: 'assistant',
      content: 'Investigated the parity bug and recorded the decision.',
    });
    store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'Planner remark about findings.',
    });

    const notesOnly = manager.executeContextRecallTool({
      runId: run.id,
      agentId: worker.id,
      arguments: { query: 'security', scope: 'notes', limit: 5 },
    });
    expect(notesOnly.ok).toBe(true);
    expect(notesOnly.output).toContain('findings');
    expect(notesOnly.output).not.toContain(SECRET);
    expect(estimateTextTokens(notesOnly.output)).toBeLessThanOrEqual(120);

    const history = manager.executeContextRecallTool({
      runId: run.id,
      agentId: worker.id,
      arguments: { query: 'parity bug', scope: 'history', limit: 5 },
    });
    expect(history.ok).toBe(true);
    const parsedHistory = JSON.parse(history.output ?? '{}') as {
      notes: unknown[];
      history: Array<{ kind: string; excerpt: string }>;
    };
    expect(parsedHistory.notes).toEqual([]);
    expect(parsedHistory.history.some((entry) => entry.excerpt.includes('parity bug'))).toBe(true);

    const plannerRecall = manager.executeContextRecallTool({
      runId: run.id,
      agentId: worker.id,
      includePlannerMessages: true,
      arguments: { query: 'Planner remark', scope: 'history', limit: 5 },
    });
    expect(plannerRecall.ok).toBe(true);
    expect(plannerRecall.output).toContain('Planner remark');
    expect(store.listEvents(run.id).some((event) => event.type === 'context.recalled')).toBe(true);
  });

  it('compacts task context with a persisted summary while retaining recent messages', async () => {
    const { run, worker } = createRun();
    const tasks = store.createSyntheticTasks([
      {
        runId: run.id,
        planVersion: 1,
        planTaskId: 'T-REM-1',
        taskKind: 'remediation',
        remediationRound: 1,
        supersedesTaskId: null,
        title: 'Remediate',
        description: 'Apply fixes',
        role: 'worker',
        dependsOn: [],
        requirementIds: [],
        acceptanceCriteria: ['Done'],
        fileScopes: [],
      },
    ]);
    const task = tasks[0]!;
    const attempt = store.createTaskAttempt({ taskId: task.id, agentId: worker.id });
    const session = store.startAgentSession({ agentId: worker.id, taskId: task.id });
    const initialUser = store.appendConversationMessage({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      role: 'user',
      content: 'Initial task instructions '.repeat(80),
    });
    const oldAssistant = store.appendConversationMessage({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'call-1',
          name: 'shell',
          argumentsText: JSON.stringify({ command: 'echo old' }),
          arguments: { command: 'echo old' },
          argumentsError: null,
        },
      ],
    });
    const oldTool = store.appendConversationMessage({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      role: 'tool',
      name: 'shell',
      toolCallId: 'call-1',
      content: 'Old tool output '.repeat(120),
    });
    const recentAssistant = store.appendConversationMessage({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      role: 'assistant',
      content: 'Recent assistant reply.',
    });

    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 120,
        recentTokens: 25,
        summaryTokens: 50,
        toolOutputTokens: 200,
        notesTokens: 60,
      },
    });
    const tools = [
      {
        type: 'function' as const,
        function: {
          name: 'shell',
          description: 'Run a command',
          parameters: { type: 'object', properties: {} },
        },
      },
    ];
    const messages = [
      { role: 'system' as const, content: 'You are a worker.' },
      { role: 'user' as const, content: initialUser.content ?? '' },
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [
          {
            id: 'call-1',
            name: 'shell',
            argumentsText: JSON.stringify({ command: 'echo old' }),
            arguments: { command: 'echo old' },
            argumentsError: null,
          },
        ],
      },
      {
        role: 'tool' as const,
        name: 'shell',
        toolCallId: 'call-1',
        content: oldTool.content ?? '',
      },
      { role: 'assistant' as const, content: recentAssistant.content ?? '' },
    ];
    const messageIds = [null, initialUser.id, oldAssistant.id, oldTool.id, recentAssistant.id];

    inference.responses.push(chatResponse('Task summary about old work.'));

    const result = await manager.maybeCompactTaskContext({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      messages,
      messageIds,
      tools,
    });

    expect(result.compacted).toBe(true);
    expect(result.messages[0]?.role).toBe('system');
    expect(result.messages[1]?.role).toBe('user');
    expect(result.messages[1]?.content).toContain('Task summary about old work.');
    expect(result.messages.at(-1)?.content).toBe('Recent assistant reply.');
    expect(result.usage.totalTokens).toBe(18);
    expect(result.compaction).toMatchObject({
      scope: 'task',
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      summary: 'Task summary about old work.',
      compactedMessageCount: 3,
    });
    expect(result.compaction!.sourceMessageIds).toEqual([
      initialUser.id,
      oldAssistant.id,
      oldTool.id,
    ]);
    expect(result.compaction!.tokenCountBefore).toBeGreaterThan(result.compaction!.tokenCountAfter);
    expect(store.listInferenceRequests(run.id).map((request) => request.purpose)).toEqual([
      'context_compaction',
    ]);
    expect(store.listUsageLedger(run.id)).toHaveLength(1);
    expect(store.listEvents(run.id).some((event) => event.type === 'context.compacted')).toBe(true);
    // The original conversation rows remain durable alongside the new summary.
    expect(store.listConversationMessages(run.id)).toHaveLength(5);
    expect(store.listConversationMessages(run.id)[0]?.content).toContain(
      'Initial task instructions',
    );
  });

  it('compacts planner history once and reuses the compaction summary until new history requires it', async () => {
    const { run, planner } = createRun();
    const m1 = store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: `a${'a'.repeat(399)}`,
    });
    const m2 = store.appendPlannerMessage({
      runId: run.id,
      role: 'assistant',
      content: `b${'b'.repeat(399)}`,
    });
    const m3 = store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'short current question',
    });
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 50,
        recentTokens: 30,
        summaryTokens: 60,
        toolOutputTokens: 200,
        notesTokens: 60,
      },
    });
    inference.responses.push(chatResponse('Planner summary of early turns.'));

    const first = await manager.preparePlannerContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_chat',
      history: store.listPlannerMessages(run.id),
      fixedTokens: 100,
      historyBudgetTokens: 500,
    });
    expect(first.compacted).toBe(true);
    expect(first.summary).toBe('Planner summary of early turns.');
    expect(first.summaryMessage?.content).toContain('Planner summary of early turns.');
    expect(first.recentPlannerMessages.map((message) => message.id)).toEqual([m3.id]);
    expect(first.compaction).toMatchObject({
      scope: 'planner',
      agentId: planner.id,
      compactedMessageCount: 2,
      sourceMessageIds: [m1.id, m2.id],
    });
    expect(first.compaction?.metadata).toMatchObject({
      purpose: 'planner_chat',
      throughMessageId: m2.id,
    });
    expect(inference.requests).toHaveLength(1);
    expect(
      store
        .listConversationMessages(run.id, { agentId: planner.id })
        .some((message) => message.content?.includes('Planner summary of early turns.')),
    ).toBe(true);

    store.appendPlannerMessage({
      runId: run.id,
      role: 'assistant',
      content: 'short reply',
    });
    const second = await manager.preparePlannerContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_plan',
      history: store.listPlannerMessages(run.id),
      fixedTokens: 100,
      historyBudgetTokens: 500,
    });
    expect(second.compacted).toBe(false);
    expect(second.summary).toBe('Planner summary of early turns.');
    expect(second.compaction).toBeNull();
    expect(inference.requests).toHaveLength(1);
    expect(second.tokensAfter).toBeLessThanOrEqual(second.tokensBefore);
  });
});
