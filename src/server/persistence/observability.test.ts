import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunAgentSnapshot } from '../domain/templates';
import { openDatabase, type DatabaseConnection } from './database';
import { Store } from './store';

const PAT = 'github_pat_store_observability_secret_123456';

function agentSnapshot(): RunAgentSnapshot {
  return {
    id: randomUUID(),
    templateKey: 'worker',
    templateName: 'Worker',
    displayName: 'Worker 1',
    role: 'worker',
    ordinal: 1,
    systemPrompt: 'You are a worker.',
    tools: ['shell', 'tests_run'],
    permissions: [],
    maxTurns: 10,
    configHash: 'hash',
    sourcePath: 'agents/worker.md',
    status: 'idle',
  };
}

describe('Store execution observability', () => {
  let db: DatabaseConnection;
  let store: Store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
  });

  afterEach(() => {
    db.close();
  });

  function createRun() {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Observability project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    const agent = agentSnapshot();
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: { repository: null },
      roster: [agent],
    });
    return { project, run, agent };
  }

  it('persists redacted inference requests and responses', () => {
    const { run, agent } = createRun();

    const started = store.beginInferenceRequest({
      runId: run.id,
      agentId: agent.id,
      purpose: 'task',
      request: {
        messages: [
          {
            role: 'user',
            content: `Use ${PAT} and Authorization: Bearer supersecrettoken12345`,
          },
        ],
        toolChoice: 'auto',
      },
    });
    expect(JSON.stringify(started)).not.toContain(PAT);
    expect(JSON.stringify(started)).not.toContain('supersecrettoken12345');

    const finished = store.finishInferenceRequest(started.id, {
      status: 'succeeded',
      response: {
        content: `Response accidentally echoed ${PAT}`,
        toolCalls: [],
      },
      model: 'fake-model',
      finishReason: 'stop',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        reasoningTokens: 2,
        cachedTokens: 1,
        totalTokens: 15,
      },
      durationMs: 123,
    });

    expect(finished).toMatchObject({
      id: started.id,
      status: 'succeeded',
      model: 'fake-model',
      finishReason: 'stop',
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 2,
      cachedTokens: 1,
      totalTokens: 15,
      durationMs: 123,
      error: null,
    });
    expect(finished.completedAt).toBeTruthy();
    expect(JSON.stringify(finished)).not.toContain(PAT);
    expect(finished.response).toMatchObject({
      content: 'Response accidentally echoed [redacted]',
    });
    expect(store.listInferenceRequests(run.id)).toHaveLength(1);
    expect(store.listInferenceRequests(run.id, { agentId: agent.id })).toHaveLength(1);
    expect(store.listInferenceRequests(run.id, { agentId: randomUUID() })).toEqual([]);

    const failedRequest = store.beginInferenceRequest({
      runId: run.id,
      agentId: agent.id,
      purpose: 'task',
      request: { messages: [] },
    });
    const failed = store.finishInferenceRequest(failedRequest.id, {
      status: 'failed',
      error: `Request failed with Bearer anothersecret123456`,
      durationMs: 50,
    });
    expect(failed.status).toBe('failed');
    expect(failed.error).not.toContain('anothersecret123456');
    expect(failed.error).toContain('[redacted]');
  });

  it('persists conversations, tool calls, terminal output, checkpoints, and artifacts with redaction', () => {
    const { run, agent } = createRun();

    const message = store.appendConversationMessage({
      runId: run.id,
      agentId: agent.id,
      role: 'user',
      content: `Task prompt with ${PAT}`,
    });
    expect(message.content).not.toContain(PAT);
    expect(message.content).toContain('[redacted]');
    store.appendConversationMessage({
      runId: run.id,
      agentId: agent.id,
      role: 'assistant',
      content: 'Calling shell',
      toolCalls: [{ id: 'call-1', name: 'shell', arguments: { command: `echo ${PAT}` } }],
    });
    expect(store.listConversationMessages(run.id)).toHaveLength(2);
    expect(store.listConversationMessages(run.id, { agentId: agent.id })).toHaveLength(2);
    expect(store.listConversationMessages(run.id, { agentId: randomUUID() })).toEqual([]);

    const shellCall = store.beginToolCall({
      runId: run.id,
      agentId: agent.id,
      toolCallId: 'call-1',
      toolName: 'shell',
      arguments: { command: `echo ${PAT} && printf 'Bearer shellsecret123456'` },
    });
    expect(JSON.stringify(shellCall)).not.toContain(PAT);
    const shellFinished = store.finishToolCall(shellCall.id, {
      outcome: {
        ok: true,
        output: `stdout ${PAT}`,
        error: `stderr ${PAT}`,
        exitCode: 0,
      },
      durationMs: 42,
    });
    expect(shellFinished).toMatchObject({
      status: 'completed',
      ok: true,
      exitCode: 0,
      durationMs: 42,
    });
    expect(JSON.stringify(shellFinished)).not.toContain(PAT);
    expect(shellFinished.output).toContain('[redacted]');
    expect(shellFinished.error).toContain('[redacted]');

    const testCall = store.beginToolCall({
      runId: run.id,
      agentId: agent.id,
      toolCallId: 'call-2',
      toolName: 'tests_run',
      arguments: { command: 'npm test' },
    });
    store.finishToolCall(testCall.id, {
      outcome: {
        ok: false,
        output: '',
        error: 'failed',
        exitCode: 1,
        test: {
          command: 'npm test',
          exitCode: 1,
          stdout: `test out ${PAT}`,
          stderr: 'test err',
        },
      },
      durationMs: 90,
    });

    expect(store.listToolCalls(run.id)).toHaveLength(2);
    const terminal = store.listTerminalCommands(run.id);
    expect(terminal).toHaveLength(2);
    expect(terminal[0]).toMatchObject({
      toolName: 'shell',
      command: expect.stringContaining('[redacted]'),
      exitCode: 0,
      stdout: expect.stringContaining('[redacted]'),
      stderr: expect.stringContaining('[redacted]'),
      ok: true,
    });
    expect(terminal[1]).toMatchObject({
      toolName: 'tests_run',
      command: 'npm test',
      exitCode: 1,
      stdout: expect.stringContaining('[redacted]'),
      stderr: 'test err',
      ok: false,
    });

    const checkpoint = store.appendCheckpoint({
      runId: run.id,
      agentId: agent.id,
      label: 'after_tool_call',
      toolCallId: 'call-1',
      state: { turn: 1, messages: [{ role: 'tool', content: PAT }] },
    });
    expect(JSON.stringify(checkpoint)).not.toContain(PAT);
    expect(checkpoint).toMatchObject({
      label: 'after_tool_call',
      toolCallId: 'call-1',
      state: { turn: 1 },
    });
    expect(store.listCheckpoints(run.id)).toHaveLength(1);

    const artifact = store.appendArtifact({
      runId: run.id,
      agentId: agent.id,
      kind: 'completion',
      name: 'completion.json',
      mediaType: 'application/json',
      content: JSON.stringify({ secret: PAT }),
      metadata: { token: PAT },
    });
    expect(JSON.stringify(artifact)).not.toContain(PAT);
    expect(artifact.content).toContain('[redacted]');
    expect(store.listArtifacts(run.id)).toHaveLength(1);
    expect(store.listArtifacts(run.id, { agentId: randomUUID() })).toEqual([]);
  });

  it('streams appended events to subscribers with redaction and supports unsubscribe', () => {
    const { run } = createRun();
    const received: unknown[] = [];
    const unsubscribe = store.subscribeRunEvents(run.id, (event) => received.push(event));

    store.appendEvent({
      runId: run.id,
      type: 'test.observability',
      payload: { token: PAT, message: `echo ${PAT}` },
    });
    expect(received).toHaveLength(1);
    expect(JSON.stringify(received)).not.toContain(PAT);
    expect(JSON.stringify(received)).toContain('[redacted]');

    unsubscribe();
    store.appendEvent({
      runId: run.id,
      type: 'test.after_unsubscribe',
      payload: {},
    });
    expect(received).toHaveLength(1);
  });
  it('persists redacted agent messages with filters and delivery state', () => {
    const { run, agent } = createRun();
    const message = store.createAgentMessage({
      runId: run.id,
      senderAgentId: agent.id,
      recipientAgentId: agent.id,
      content: `Message with ${PAT}`,
    });

    expect(message.content).toContain('[redacted]');
    expect(message.content).not.toContain(PAT);
    expect(message.deliveredAt).toBeNull();
    expect(store.listAgentMessages(run.id)).toHaveLength(1);
    expect(store.listAgentMessages(run.id, { agentId: agent.id })).toHaveLength(1);
    expect(store.listAgentMessages(run.id, { agentId: randomUUID() })).toEqual([]);
    expect(store.listUndeliveredAgentMessages(run.id, agent.id)).toHaveLength(1);

    expect(store.markAgentMessagesDelivered([message.id])).toBe(1);
    expect(store.markAgentMessagesDelivered([message.id])).toBe(0);
    expect(store.listUndeliveredAgentMessages(run.id, agent.id)).toEqual([]);
    expect(store.listAgentMessages(run.id)[0]?.deliveredAt).toBeTruthy();
  });
});
