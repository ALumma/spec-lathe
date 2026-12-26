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
import { InferenceError } from '../inference/errors';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import {
  ContextManager,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTextTokens,
  loadContextManagementConfig,
  serializeValueWithinTokenBudget,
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

  function createAttemptContext(runId: string, agentId: string) {
    const tasks = store.createSyntheticTasks([
      {
        runId,
        planVersion: 1,
        planTaskId: `T-REM-${randomUUID().slice(0, 8)}`,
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
    const attempt = store.createTaskAttempt({ taskId: task.id, agentId });
    const session = store.startAgentSession({ agentId, taskId: task.id });
    return { task, attempt, session };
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
        compactionTriggerTokens: 200,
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

  it('validates context config relationships and derives defaults from maxTokens', () => {
    const derived = loadContextManagementConfig({ SPEC_LATHE_CONTEXT_MAX_TOKENS: '32000' });
    expect(derived.maxTokens).toBe(32000);
    expect(derived.compactionTriggerTokens).toBe(24000);
    expect(derived.recentTokens).toBe(8000);
    expect(derived.summaryTokens + derived.recentTokens).toBeLessThan(
      derived.compactionTriggerTokens,
    );
    expect(derived.toolOutputTokens).toBeLessThanOrEqual(derived.maxTokens);

    expect(() =>
      loadContextManagementConfig({}, { maxTokens: 32000, compactionTriggerTokens: 40000 }),
    ).toThrow(/compactionTriggerTokens must be less than or equal to maxTokens/);
    expect(() =>
      loadContextManagementConfig(
        {},
        { maxTokens: 2000, compactionTriggerTokens: 100, recentTokens: 100 },
      ),
    ).toThrow(/recentTokens must be less than compactionTriggerTokens/);
    expect(() =>
      loadContextManagementConfig(
        {},
        {
          maxTokens: 2000,
          compactionTriggerTokens: 100,
          recentTokens: 30,
          summaryTokens: 70,
        },
      ),
    ).toThrow(/summaryTokens \+ recentTokens must be less than compactionTriggerTokens/);
    expect(() => loadContextManagementConfig({}, { maxTokens: 2000, summaryTokens: 16 })).toThrow(
      /summaryTokens must be at least 32 tokens/,
    );
  });

  it('redacts secrets in working-note keys for writes, lookups, and deletion', () => {
    const { run, worker } = createRun();
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 500,
        recentTokens: 100,
        summaryTokens: 50,
        toolOutputTokens: 100,
        notesTokens: 60,
      },
    });
    const key = `credential-${SECRET}`;
    const saved = manager.executeContextNoteTool({
      runId: run.id,
      agentId: worker.id,
      arguments: { key, content: 'Store the credential note safely.' },
    });
    expect(saved.ok).toBe(true);
    expect(saved.output).not.toContain(SECRET);
    const notes = store.listWorkingNotes(run.id, { agentId: worker.id });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.key).not.toContain(SECRET);
    expect(notes[0]!.key).toContain('[redacted]');
    expect(JSON.stringify(notes)).not.toContain(SECRET);
    expect(manager.formatWorkingNotesForPrompt(run.id, worker.id)).not.toContain(SECRET);
    expect(store.getWorkingNote(run.id, worker.id, key)?.id).toBe(notes[0]!.id);

    const updated = manager.executeContextNoteTool({
      runId: run.id,
      agentId: worker.id,
      arguments: { key, content: 'Updated note.' },
    });
    expect(updated.ok).toBe(true);
    expect(store.listWorkingNotes(run.id, { agentId: worker.id })).toHaveLength(1);
    expect(store.getWorkingNote(run.id, worker.id, key)?.content).toBe('Updated note.');
    expect(store.deleteWorkingNote(run.id, worker.id, key)).toBe(true);
    expect(store.listWorkingNotes(run.id, { agentId: worker.id })).toEqual([]);
  });

  it('enforces notes, summary wrapper, and final serialized tool-output budgets', async () => {
    const { run, worker } = createRun();
    const { task, attempt, session } = createAttemptContext(run.id, worker.id);
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 500,
        recentTokens: 100,
        summaryTokens: 40,
        toolOutputTokens: 80,
        notesTokens: 20,
      },
    });
    store.upsertWorkingNote({
      runId: run.id,
      agentId: worker.id,
      key: 'large-note',
      content: 'note content '.repeat(200),
    });
    const notesPrompt = manager.formatWorkingNotesForPrompt(run.id, worker.id);
    expect(estimateTextTokens(notesPrompt)).toBeLessThanOrEqual(20);

    const longSummary = 'Summary with "quotes", backslashes \\, and \n newlines. '.repeat(80);
    inference.responses.push(chatResponse(longSummary));
    const managerWithMessages = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 120,
        recentTokens: 20,
        summaryTokens: 40,
        toolOutputTokens: 80,
        notesTokens: 20,
      },
    });
    const result = await managerWithMessages.maybeCompactTaskContext({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      messages: [
        { role: 'system', content: 'You are a worker.' },
        { role: 'user', content: 'Old instructions '.repeat(120) },
        { role: 'assistant', content: 'Recent reply.' },
      ],
      messageIds: [null, null, null],
      tools: [],
    });
    expect(result.compacted).toBe(true);
    expect(result.summaryMessage).not.toBeNull();
    expect(estimateMessageTokens(result.summaryMessage!)).toBeLessThanOrEqual(40);
    expect(estimateTextTokens(result.compaction!.summary)).toBeLessThanOrEqual(40);

    const value = {
      ok: true,
      output: 'quoted "output" \\ path\n'.repeat(300),
      test: {
        command: 'npm test',
        exitCode: 0,
        stdout: 'x'.repeat(2000),
        stderr: 'y'.repeat(2000),
      },
    };
    const serialized = serializeValueWithinTokenBudget(value, 80);
    expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(80);
    expect(() => JSON.parse(serialized)).not.toThrow();
  });

  it('enforces maxTokens for a single oversized prompt and records a budget trim', async () => {
    const { run, worker } = createRun();
    const { task, attempt, session } = createAttemptContext(run.id, worker.id);
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 400,
        compactionTriggerTokens: 300,
        recentTokens: 40,
        summaryTokens: 40,
        toolOutputTokens: 80,
        notesTokens: 40,
      },
    });
    const result = await manager.maybeCompactTaskContext({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      messages: [
        { role: 'system', content: 'You are a worker.' },
        { role: 'user', content: 'x'.repeat(8000) },
      ],
      messageIds: [null, null],
      tools: [],
    });
    expect(result.compacted).toBe(true);
    expect(inference.requests).toHaveLength(0);
    expect(result.compaction).toMatchObject({
      scope: 'task',
      metadata: expect.objectContaining({ kind: 'budget_trim' }),
    });
    expect(estimateRequestTokens(result.messages, [])).toBeLessThanOrEqual(400);
    expect(result.messages[1]?.content).toContain('truncated to fit context token budget');
  });

  it('avoids re-summarizing a prior summary in a loop for oversized tool-call groups', async () => {
    const { run, worker } = createRun();
    const { task, attempt, session } = createAttemptContext(run.id, worker.id);
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 500,
        recentTokens: 100,
        summaryTokens: 80,
        toolOutputTokens: 300,
        notesTokens: 40,
      },
    });
    const toolCalls = Array.from({ length: 12 }, (_, index) => ({
      id: `call-${index}`,
      name: 'shell',
      argumentsText: JSON.stringify({ command: `echo ${index}` }),
      arguments: { command: `echo ${index}` },
      argumentsError: null,
    }));
    const messages = [
      { role: 'system' as const, content: 'You are a worker.' },
      {
        role: 'user' as const,
        content:
          '[Context compaction summary]\nEarlier messages were compacted.\n\nPrior summary text.',
      },
      { role: 'assistant' as const, content: '', toolCalls },
      ...toolCalls.map((call) => ({
        role: 'tool' as const,
        name: 'shell',
        toolCallId: call.id,
        content: 'x'.repeat(2000),
      })),
    ];
    const ids = messages.map(() => null);
    const first = await manager.maybeCompactTaskContext({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      messages,
      messageIds: ids,
      tools: [],
    });
    expect(inference.requests).toHaveLength(0);
    expect(estimateRequestTokens(first.messages, [])).toBeLessThanOrEqual(2000);
    const compactionsAfterFirst = store.listContextCompactions(run.id).length;

    const second = await manager.maybeCompactTaskContext({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      messages: first.messages,
      messageIds: first.messageIds,
      tools: [],
    });
    expect(inference.requests).toHaveLength(0);
    expect(store.listContextCompactions(run.id).length).toBe(compactionsAfterFirst);
    expect(estimateRequestTokens(second.messages, [])).toBeLessThanOrEqual(2000);
    if (first.compacted) {
      expect(second.compacted).toBe(false);
    }
  });

  it('emits a failure event and failed request state for an empty compaction summary', async () => {
    const { run, worker } = createRun();
    const { task, attempt, session } = createAttemptContext(run.id, worker.id);
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 120,
        recentTokens: 20,
        summaryTokens: 40,
        toolOutputTokens: 80,
        notesTokens: 40,
      },
    });
    inference.responses.push(chatResponse('   '));
    await expect(
      manager.maybeCompactTaskContext({
        runId: run.id,
        agentId: worker.id,
        taskId: task.id,
        attemptId: attempt.id,
        sessionId: session.id,
        messages: [
          { role: 'system', content: 'You are a worker.' },
          { role: 'user', content: 'Old instructions '.repeat(120) },
          { role: 'assistant', content: 'Recent reply.' },
        ],
        messageIds: [null, null, null],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: 'CONTEXT_COMPACTION_EMPTY' });
    const requests = store.listInferenceRequests(run.id);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      purpose: 'context_compaction',
      status: 'failed',
      error: 'The context compaction summary was empty',
    });
    const event = store
      .listEvents(run.id)
      .find((entry) => entry.type === 'context.compaction_failed');
    expect(event?.payload).toMatchObject({
      code: 'CONTEXT_COMPACTION_EMPTY',
      inferenceRequestId: requests[0]!.id,
    });
  });

  it('maps compaction inference failures through context preparation', async () => {
    const { run, worker } = createRun();
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 120,
        recentTokens: 20,
        summaryTokens: 40,
        toolOutputTokens: 80,
        notesTokens: 40,
      },
    });
    const m1 = store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'old '.repeat(120),
    });
    store.appendPlannerMessage({ runId: run.id, role: 'assistant', content: 'ok' });
    inference.responses.push(
      new InferenceError('TensorFold unavailable', { code: 'TENSORFOLD_UNAVAILABLE' }),
    );
    await expect(
      manager.preparePlannerContext({
        runId: run.id,
        agentId: worker.id,
        purpose: 'planner_plan',
        history: store.listPlannerMessages(run.id),
        fixedTokens: 100,
        historyBudgetTokens: 500,
      }),
    ).rejects.toMatchObject({ code: 'TENSORFOLD_UNAVAILABLE' });
    const requests = store.listInferenceRequests(run.id);
    expect(requests[0]).toMatchObject({ purpose: 'context_compaction', status: 'failed' });
    expect(
      store.listEvents(run.id).some((event) => event.type === 'context.compaction_failed'),
    ).toBe(true);
    expect(m1.id).toBeTypeOf('number');
  });

  it('supports planner run-wide recall without duplicates while task agents stay scoped', () => {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Recall project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    const workerOne = agentSnapshot('worker');
    const workerTwo = { ...agentSnapshot('worker'), ordinal: 2, displayName: 'worker 2' };
    const planner = agentSnapshot('planner');
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: { repository: null },
      roster: [workerOne, workerTwo, planner],
    });
    const { task } = createAttemptContext(run.id, workerOne.id);
    store.appendTaskEvidence({
      taskId: task.id,
      taskAttemptId: null,
      kind: 'summary',
      summary: 'Worker one found the blue widget evidence.',
      payload: {},
    });
    store.beginToolCall({
      runId: run.id,
      agentId: workerOne.id,
      taskId: task.id,
      toolCallId: 'call-widget',
      toolName: 'shell',
      arguments: { command: 'echo widget' },
    });
    const toolCall = store.listToolCalls(run.id)[0]!;
    store.finishToolCall(toolCall.id, {
      outcome: { ok: true, output: 'widget tool output' },
    });
    store.upsertWorkingNote({
      runId: run.id,
      agentId: workerOne.id,
      key: 'widget-note',
      content: 'Worker one widget note.',
    });
    store.upsertWorkingNote({
      runId: run.id,
      agentId: workerTwo.id,
      key: 'other-note',
      content: 'Worker two widget note.',
    });
    store.appendConversationMessage({
      runId: run.id,
      agentId: workerOne.id,
      role: 'assistant',
      content: 'Worker one widget message.',
    });
    store.appendConversationMessage({
      runId: run.id,
      agentId: workerTwo.id,
      role: 'assistant',
      content: 'Worker two widget message.',
    });
    store.createAgentMessage({
      runId: run.id,
      senderAgentId: workerOne.id,
      recipientAgentId: workerTwo.id,
      content: 'Worker message about the widget.',
    });
    store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'Planner widget question.',
    });
    store.appendConversationMessage({
      runId: run.id,
      agentId: planner.id,
      role: 'user',
      content: 'Planner widget question.',
    });

    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 4000,
        compactionTriggerTokens: 2000,
        recentTokens: 100,
        summaryTokens: 80,
        toolOutputTokens: 600,
        notesTokens: 100,
      },
    });
    const taskScoped = manager.executeContextRecallTool({
      runId: run.id,
      agentId: workerOne.id,
      arguments: { query: 'widget', scope: 'all', limit: 25 },
    });
    expect(taskScoped.ok).toBe(true);
    const taskResult = JSON.parse(taskScoped.output ?? '{}') as {
      notes: Array<{ key: string }>;
      history: Array<{ kind: string; excerpt: string; agentId: string | null }>;
    };
    expect(taskResult.notes.map((note) => note.key)).toEqual(['widget-note']);
    expect(taskResult.history.some((entry) => entry.excerpt.includes('Worker two'))).toBe(false);
    expect(taskResult.history.some((entry) => entry.excerpt.includes('Worker one widget'))).toBe(
      true,
    );
    expect(taskResult.history.some((entry) => entry.kind === 'evidence')).toBe(true);
    expect(taskResult.history.some((entry) => entry.kind === 'tool_call')).toBe(true);

    const plannerRecall = manager.executeContextRecallTool({
      runId: run.id,
      agentId: planner.id,
      includePlannerMessages: true,
      runWide: true,
      arguments: { query: 'widget', scope: 'all', limit: 25 },
    });
    expect(plannerRecall.ok).toBe(true);
    const plannerResult = JSON.parse(plannerRecall.output ?? '{}') as {
      notes: Array<{ key: string }>;
      history: Array<{ kind: string; excerpt: string; agentId: string | null }>;
    };
    expect(plannerResult.notes.map((note) => note.key).sort()).toEqual([
      'other-note',
      'widget-note',
    ]);
    expect(plannerResult.history.some((entry) => entry.kind === 'evidence')).toBe(true);
    expect(plannerResult.history.some((entry) => entry.kind === 'tool_call')).toBe(true);
    expect(
      plannerResult.history.some((entry) => entry.excerpt.includes('Worker two widget message')),
    ).toBe(true);
    expect(
      plannerResult.history.some((entry) =>
        entry.excerpt.includes('Worker message about the widget'),
      ),
    ).toBe(true);
    const plannerMessageHits = plannerResult.history.filter(
      (entry) =>
        entry.kind === 'planner_message' && entry.excerpt.includes('Planner widget question'),
    );
    expect(plannerMessageHits).toHaveLength(1);
    expect(
      plannerResult.history.some(
        (entry) => entry.kind === 'message' && entry.agentId === planner.id,
      ),
    ).toBe(false);
  });

  it('retains the newest planner messages when history exceeds the budget', async () => {
    const { run, planner } = createRun();
    const oldUser = store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'old question '.repeat(200),
    });
    const oldAssistant = store.appendPlannerMessage({
      runId: run.id,
      role: 'assistant',
      content: 'old answer '.repeat(200),
    });
    const newestUser = store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'newest question',
    });
    const newestAssistant = store.appendPlannerMessage({
      runId: run.id,
      role: 'assistant',
      content: 'newest answer',
    });
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 2000,
        compactionTriggerTokens: 200,
        recentTokens: 30,
        summaryTokens: 32,
        toolOutputTokens: 100,
        notesTokens: 40,
      },
    });
    inference.responses.push(chatResponse('S'), chatResponse('S'));
    const result = await manager.preparePlannerContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_plan',
      history: store.listPlannerMessages(run.id),
      fixedTokens: 1000,
      historyBudgetTokens: 50,
    });
    expect(result.compacted).toBe(true);
    expect(result.summary).toBe('S');
    expect(result.recentPlannerMessages.map((message) => message.id)).toEqual([
      newestUser.id,
      newestAssistant.id,
    ]);
    expect(result.recentPlannerMessages.map((message) => message.id)).not.toContain(oldUser.id);
    expect(result.recentPlannerMessages.map((message) => message.id)).not.toContain(
      oldAssistant.id,
    );
    expect(result.tokensAfter).toBeLessThanOrEqual(1050);
  });

  it('bounds planner request context including pending agent messages', async () => {
    const { run, planner } = createRun();
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 400,
        compactionTriggerTokens: 300,
        recentTokens: 30,
        summaryTokens: 40,
        toolOutputTokens: 80,
        notesTokens: 20,
      },
    });
    const result = await manager.maybeCompactPlannerRequestContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_chat',
      messages: [
        { role: 'system', content: 'You are the planner.' },
        { role: 'user', content: 'Current chat header.' },
        { role: 'user', content: 'Inbound agent message: '.repeat(300) },
      ],
      pinnedCount: 2,
      tools: [],
      contextRecallEnabled: false,
    });
    expect(result.compacted).toBe(true);
    expect(result.compaction).toMatchObject({
      scope: 'planner',
      metadata: expect.objectContaining({ kind: 'budget_trim' }),
    });
    expect(estimateRequestTokens(result.messages, [])).toBeLessThanOrEqual(400);
    expect(result.messages[0]).toEqual({ role: 'system', content: 'You are the planner.' });
    expect(result.messages[1]).toEqual({ role: 'user', content: 'Current chat header.' });
    expect(inference.requests).toHaveLength(0);
  });

  it('trims oversized tool-call arguments and results within the hard maxTokens bound', async () => {
    const { run, worker } = createRun();
    const { task, attempt, session } = createAttemptContext(run.id, worker.id);
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 300,
        compactionTriggerTokens: 200,
        recentTokens: 30,
        summaryTokens: 32,
        toolOutputTokens: 50,
        notesTokens: 20,
      },
    });
    const hugeArguments = { path: 'README.md', content: 'z'.repeat(4000) };
    const assistantMessage = {
      role: 'assistant' as const,
      content: '',
      toolCalls: [
        {
          id: 'call-write',
          name: 'repo_write',
          argumentsText: JSON.stringify(hugeArguments),
          arguments: hugeArguments,
          argumentsError: null,
        },
      ],
    };
    const result = await manager.maybeCompactTaskContext({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      messages: [
        { role: 'system', content: 'You are a worker.' },
        assistantMessage,
        {
          role: 'tool',
          name: 'repo_write',
          toolCallId: 'call-write',
          content: 'w'.repeat(2000),
        },
      ],
      messageIds: [null, null, null],
      tools: [],
    });
    expect(result.compacted).toBe(true);
    expect(result.compaction).toMatchObject({
      scope: 'task',
      metadata: expect.objectContaining({ kind: 'budget_trim' }),
    });
    expect(result.compaction!.tokenCountAfter).toBeLessThanOrEqual(300);
    expect(estimateRequestTokens(result.messages, [])).toBeLessThanOrEqual(300);
    expect(result.compaction!.compactedMessageCount).toBeGreaterThan(0);
    const trimmedAssistant = result.messages.find((message) => message.role === 'assistant');
    expect(trimmedAssistant?.toolCalls?.[0]?.argumentsText?.length).toBeLessThan(
      assistantMessage.toolCalls[0]!.argumentsText.length,
    );
    expect(() => JSON.parse(trimmedAssistant!.toolCalls![0]!.argumentsText)).not.toThrow();
  });

  it('fails visibly when active tool schemas cannot fit the maxTokens budget', async () => {
    const { run, worker, planner } = createRun();
    const { task, attempt, session } = createAttemptContext(run.id, worker.id);
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 128,
        compactionTriggerTokens: 96,
        recentTokens: 32,
        summaryTokens: 32,
        toolOutputTokens: 5,
        notesTokens: 10,
      },
    });
    const hugeTools = [
      {
        type: 'function' as const,
        function: {
          name: 'huge_tool',
          description: 'x'.repeat(1000),
          parameters: { type: 'object', properties: {} },
        },
      },
    ];
    await expect(
      manager.maybeCompactTaskContext({
        runId: run.id,
        agentId: worker.id,
        taskId: task.id,
        attemptId: attempt.id,
        sessionId: session.id,
        messages: [{ role: 'system', content: 'system' }],
        messageIds: [null],
        tools: hugeTools,
      }),
    ).rejects.toMatchObject({
      code: 'CONTEXT_BUDGET_EXCEEDED',
      details: expect.objectContaining({ reason: 'tool_schema_exceeds_budget' }),
    });
    await expect(
      manager.maybeCompactPlannerRequestContext({
        runId: run.id,
        agentId: planner.id,
        purpose: 'planner_chat',
        messages: [
          { role: 'system', content: 'system' },
          { role: 'user', content: 'user' },
        ],
        pinnedCount: 2,
        tools: hugeTools,
      }),
    ).rejects.toMatchObject({
      code: 'CONTEXT_BUDGET_EXCEEDED',
      details: expect.objectContaining({ reason: 'tool_schema_exceeds_budget' }),
    });
    const exceededEvents = store
      .listEvents(run.id)
      .filter((event) => event.type === 'context.budget_exceeded');
    expect(exceededEvents.map((event) => (event.payload as { stage?: string }).stage)).toEqual(
      expect.arrayContaining(['task_tools', 'planner_request_tools']),
    );
  });

  it('serializes valid JSON within very small tool-output budgets', () => {
    const outcome = {
      ok: true,
      output: 'x'.repeat(200),
      exitCode: 0,
      test: {
        command: 'npm test',
        exitCode: 0,
        stdout: 'y'.repeat(200),
        stderr: 'z'.repeat(200),
      },
    };
    for (const budget of [1, 2, 5, 10, 25]) {
      const serialized = serializeValueWithinTokenBudget(outcome, budget);
      expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(budget);
      expect(() => JSON.parse(serialized)).not.toThrow();
    }
    const derived = loadContextManagementConfig({ SPEC_LATHE_CONTEXT_MAX_TOKENS: '128' });
    const serialized = serializeValueWithinTokenBudget(outcome, derived.toolOutputTokens);
    expect(estimateTextTokens(serialized)).toBeLessThanOrEqual(derived.toolOutputTokens);
    expect(() => JSON.parse(serialized)).not.toThrow();

    const completionOutcome = {
      ok: true,
      completion: {
        summary: 'Implemented the task. '.repeat(200),
        acceptanceCriteria: [
          { criterion: 'Criterion one', evidence: 'Evidence '.repeat(200) },
          { criterion: 'Criterion two', evidence: 'More evidence '.repeat(200) },
        ],
        tests: [{ command: 'npm test', exitCode: 0, summary: 'Tests passed. '.repeat(100) }],
        unresolvedIssues: ['Issue '.repeat(100)],
        review: {
          verdict: 'pass',
          findings: ['Finding '.repeat(100)],
          requiredChanges: [],
        },
      },
    };
    for (const budget of [1, 5, 20, 50]) {
      const completionSerialized = serializeValueWithinTokenBudget(completionOutcome, budget);
      expect(estimateTextTokens(completionSerialized)).toBeLessThanOrEqual(budget);
      expect(() => JSON.parse(completionSerialized)).not.toThrow();
    }
  });

  it('records planner history fallback trims with source IDs and advances dropped history', async () => {
    const { run, planner } = createRun();
    const oldMessage = store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'old',
    });
    const newestMessage = store.appendPlannerMessage({
      runId: run.id,
      role: 'user',
      content: 'n'.repeat(4000),
    });
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 4000,
        compactionTriggerTokens: 200,
        recentTokens: 30,
        summaryTokens: 40,
        toolOutputTokens: 100,
        notesTokens: 40,
      },
    });
    const first = await manager.preparePlannerContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_plan',
      history: store.listPlannerMessages(run.id),
      fixedTokens: 1000,
      historyBudgetTokens: 100,
    });
    expect(first.compacted).toBe(true);
    expect(first.compaction).toMatchObject({
      scope: 'planner',
      compactedMessageCount: 2,
      sourceMessageIds: [oldMessage.id, newestMessage.id],
      metadata: expect.objectContaining({
        kind: 'planner_history_trim',
        droppedMessageIds: [oldMessage.id],
        trimmedMessageIds: [newestMessage.id],
        throughMessageId: oldMessage.id,
        historyBudgetTokens: 100,
      }),
    });
    expect(first.compaction!.tokenCountBefore).toBeGreaterThan(first.compaction!.tokenCountAfter);
    expect(first.tokensAfter).toBeLessThanOrEqual(1100);
    expect(first.recentPlannerMessages.map((message) => message.id)).toEqual([newestMessage.id]);
    expect(
      store
        .listEvents(run.id)
        .some(
          (event) =>
            event.type === 'context.compacted' &&
            (event.payload as { compactionId?: number }).compactionId === first.compaction!.id,
        ),
    ).toBe(true);
    expect(inference.requests).toHaveLength(0);

    const second = await manager.preparePlannerContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_plan',
      history: store.listPlannerMessages(run.id),
      fixedTokens: 1000,
      historyBudgetTokens: 100,
    });
    expect(second.compacted).toBe(true);
    expect(second.compaction?.metadata).toMatchObject({
      kind: 'planner_history_trim',
      droppedMessageIds: [],
      trimmedMessageIds: [newestMessage.id],
      throughMessageId: oldMessage.id,
    });
    const recordsAfterSecond = store.listContextCompactions(run.id).length;
    const third = await manager.preparePlannerContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_plan',
      history: store.listPlannerMessages(run.id),
      fixedTokens: 1000,
      historyBudgetTokens: 100,
    });
    expect(third.compacted).toBe(true);
    expect(third.recentPlannerMessages.map((message) => message.id)).toEqual([newestMessage.id]);
    expect(store.listContextCompactions(run.id).length).toBe(recordsAfterSecond);
  });

  it('records source IDs and trim counts for planner request compactions', async () => {
    const { run, planner } = createRun();
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 300,
        compactionTriggerTokens: 200,
        recentTokens: 30,
        summaryTokens: 32,
        toolOutputTokens: 50,
        notesTokens: 20,
      },
    });
    const pendingRecord = store.appendConversationMessage({
      runId: run.id,
      agentId: planner.id,
      role: 'user',
      content: 'pending '.repeat(600),
    });
    const trimmed = await manager.maybeCompactPlannerRequestContext({
      runId: run.id,
      agentId: planner.id,
      purpose: 'planner_chat',
      messages: [
        { role: 'system', content: 'You are the planner.' },
        { role: 'user', content: 'Current chat header.' },
        { role: 'user', content: pendingRecord.content ?? '' },
      ],
      messageIds: [101, 102, pendingRecord.id],
      pinnedCount: 2,
      tools: [],
      contextRecallEnabled: false,
    });
    expect(trimmed.compacted).toBe(true);
    expect(trimmed.compaction).toMatchObject({
      scope: 'planner',
      compactedMessageCount: 1,
      sourceMessageIds: [pendingRecord.id],
      metadata: expect.objectContaining({ kind: 'budget_trim' }),
    });
    expect(trimmed.compaction!.tokenCountAfter).toBeLessThanOrEqual(300);
    expect(estimateRequestTokens(trimmed.messages, [])).toBeLessThanOrEqual(300);
    expect(trimmed.messageIds).toEqual([101, 102, pendingRecord.id]);

    const summaryRun = createRun();
    const summaryManager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 1000,
        compactionTriggerTokens: 200,
        recentTokens: 20,
        summaryTokens: 60,
        toolOutputTokens: 120,
        notesTokens: 40,
      },
    });
    inference.responses.push(chatResponse('S'));
    const summarized = await summaryManager.maybeCompactPlannerRequestContext({
      runId: summaryRun.run.id,
      agentId: summaryRun.planner.id,
      purpose: 'planner_chat',
      messages: [
        { role: 'system', content: 'You are the planner.' },
        { role: 'user', content: 'Header.' },
        { role: 'assistant', content: 'old '.repeat(200) },
        { role: 'assistant', content: 'older '.repeat(200) },
        { role: 'assistant', content: 'tail' },
      ],
      messageIds: [201, 202, 203, 204, 205],
      pinnedCount: 2,
      tools: [],
      contextRecallEnabled: false,
    });
    expect(summarized.compacted).toBe(true);
    expect(summarized.compaction).toMatchObject({
      scope: 'planner',
      compactedMessageCount: 2,
      sourceMessageIds: [203, 204],
      metadata: expect.objectContaining({ kind: 'planner_request_summary' }),
    });
    expect(summarized.messageIds[0]).toBe(201);
    expect(summarized.messageIds[1]).toBe(202);
    expect(typeof summarized.messageIds[2]).toBe('number');
    expect(summarized.messageIds[3]).toBe(205);
  });

  it('keeps every chunked summarization request within maxTokens', async () => {
    const { run, worker } = createRun();
    const { task, attempt, session } = createAttemptContext(run.id, worker.id);
    const manager = new ContextManager({
      store,
      inference,
      config: {
        maxTokens: 600,
        compactionTriggerTokens: 200,
        recentTokens: 10,
        summaryTokens: 32,
        toolOutputTokens: 50,
        notesTokens: 20,
      },
    });
    inference.responses.push(chatResponse('A'.repeat(4000)));
    for (let index = 0; index < 20; index += 1) {
      inference.responses.push(chatResponse('S'));
    }
    const result = await manager.maybeCompactTaskContext({
      runId: run.id,
      agentId: worker.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: session.id,
      messages: [
        { role: 'system', content: 'You are a worker.' },
        { role: 'user', content: 'old '.repeat(2000) },
        { role: 'assistant', content: 'recent reply' },
      ],
      messageIds: [null, null, null],
      tools: [],
    });
    expect(result.compacted).toBe(true);
    expect(inference.requests.length).toBeGreaterThan(2);
    for (const request of inference.requests) {
      expect(estimateRequestTokens(request.messages, request.tools ?? [])).toBeLessThanOrEqual(600);
    }
    const secondRequest = inference.requests[1]!;
    expect(secondRequest.messages[1]?.content).not.toContain('A'.repeat(1000));
    expect(result.compaction!.tokenCountAfter).toBeLessThanOrEqual(600);
  });
});
