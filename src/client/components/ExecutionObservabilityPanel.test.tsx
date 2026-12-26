import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunExecutionHistory, RunTask } from '../../shared/types';

const apiMocks = vi.hoisted(() => ({
  getRunHistory: vi.fn(),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...apiMocks } };
});

import { ExecutionObservabilityPanel } from './ExecutionObservabilityPanel';

const task: RunTask = {
  id: 'task-1',
  runId: 'run-1',
  planVersion: 1,
  planTaskId: 'T-1',
  taskKind: 'plan',
  remediationRound: 0,
  supersedesTaskId: null,
  title: 'Implement intake',
  description: 'Implement the feature.',
  role: 'worker',
  status: 'running',
  assignedAgentId: 'agent-1',
  dependsOn: [],
  requirementIds: ['R-1'],
  acceptanceCriteria: ['Works'],
  fileScopes: ['src'],
  attemptCount: 1,
  maxAttempts: 3,
  branch: 'task-branch',
  worktreePath: '/vm/task',
  baseCommit: 'a'.repeat(40),
  error: null,
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

const history: RunExecutionHistory = {
  runId: 'run-1',
  inferenceRequests: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      purpose: 'task',
      model: 'fake-model',
      request: { messages: [] },
      response: { content: 'Working' },
      status: 'succeeded',
      finishReason: 'stop',
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 15,
      durationMs: 42,
      error: null,
      createdAt: '2026-12-21T00:00:00.000Z',
      completedAt: '2026-12-21T00:00:01.000Z',
    },
  ],
  messages: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      sessionId: 'session-1',
      inferenceRequestId: 1,
      role: 'assistant',
      content: 'Selected agent message',
      name: null,
      toolCallId: null,
      toolCalls: [],
      createdAt: '2026-12-21T00:00:00.000Z',
    },
    {
      id: 2,
      runId: 'run-1',
      agentId: 'agent-2',
      taskId: 'task-2',
      attemptId: 2,
      sessionId: 'session-2',
      inferenceRequestId: null,
      role: 'assistant',
      content: 'Other agent message',
      name: null,
      toolCallId: null,
      toolCalls: [],
      createdAt: '2026-12-21T00:00:00.000Z',
    },
  ],
  agentMessages: [],
  toolCalls: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      toolCallId: 'call-1',
      toolName: 'shell',
      arguments: { command: 'npm test' },
      status: 'completed',
      ok: true,
      result: { ok: true, output: 'passed' },
      output: 'passed',
      error: null,
      exitCode: 0,
      commit: null,
      durationMs: 100,
      startedAt: '2026-12-21T00:00:00.000Z',
      completedAt: '2026-12-21T00:00:01.000Z',
    },
  ],
  terminalCommands: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      toolCallId: 'call-1',
      toolName: 'shell',
      command: 'npm test',
      exitCode: 0,
      stdout: 'passed',
      stderr: '',
      ok: true,
      startedAt: '2026-12-21T00:00:00.000Z',
      completedAt: '2026-12-21T00:00:01.000Z',
    },
  ],
  checkpoints: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      sessionId: 'session-1',
      label: 'after_tool_call',
      toolCallId: 'call-1',
      state: { turn: 1 },
      createdAt: '2026-12-21T00:00:01.000Z',
    },
  ],
  artifacts: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      kind: 'completion',
      name: 'task-T-1-completion.json',
      mediaType: 'application/json',
      path: null,
      content: '{"summary":"done"}',
      metadata: {},
      createdAt: '2026-12-21T00:00:02.000Z',
    },
  ],
  compactions: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      sessionId: 'session-1',
      scope: 'task',
      summary: 'Compacted summary for the selected agent.',
      compactedMessageCount: 3,
      sourceMessageIds: [1, 2, 3],
      tokenCountBefore: 500,
      tokenCountAfter: 120,
      metadata: {},
      createdAt: '2026-12-21T00:00:02.000Z',
    },
    {
      id: 2,
      runId: 'run-1',
      agentId: 'agent-2',
      taskId: 'task-2',
      attemptId: 2,
      sessionId: 'session-2',
      scope: 'task',
      summary: 'Compacted summary for the other agent.',
      compactedMessageCount: 2,
      sourceMessageIds: [4, 5],
      tokenCountBefore: 400,
      tokenCountAfter: 100,
      metadata: {},
      createdAt: '2026-12-21T00:00:03.000Z',
    },
  ],
  workingNotes: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      attemptId: 1,
      sessionId: 'session-1',
      key: 'implementation-notes',
      content: 'Selected agent persistent note.',
      tags: ['notes'],
      createdAt: '2026-12-21T00:00:02.000Z',
      updatedAt: '2026-12-21T00:00:02.000Z',
    },
    {
      id: 2,
      runId: 'run-1',
      agentId: 'agent-2',
      taskId: 'task-2',
      attemptId: 2,
      sessionId: 'session-2',
      key: 'other-notes',
      content: 'Other agent persistent note.',
      tags: [],
      createdAt: '2026-12-21T00:00:03.000Z',
      updatedAt: '2026-12-21T00:00:03.000Z',
    },
  ],
  usage: [
    {
      id: 1,
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      model: 'fake-model',
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 15,
      requestDurationMs: 42,
      createdAt: '2026-12-21T00:00:00.000Z',
    },
    {
      id: 2,
      runId: 'run-1',
      agentId: 'agent-2',
      taskId: 'task-2',
      model: 'fake-model',
      inputTokens: 50,
      outputTokens: 50,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 100,
      requestDurationMs: 90,
      createdAt: '2026-12-21T00:00:01.000Z',
    },
  ],
};

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

describe('ExecutionObservabilityPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeEventSource.instances = [];
    apiMocks.getRunHistory.mockResolvedValue(history);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders task board, selected-agent history, artifacts, and refreshes', async () => {
    const user = userEvent.setup();
    render(
      <ExecutionObservabilityPanel
        runId="run-1"
        selectedAgentId="agent-1"
        latestEventSeq={5}
        tasks={[task]}
      />,
    );

    expect(await screen.findByText('Selected agent message')).toBeInTheDocument();
    expect(screen.queryByText('Other agent message')).not.toBeInTheDocument();
    expect(screen.getByText('Task board')).toBeInTheDocument();
    expect(screen.getByText('T-1: Implement intake')).toBeInTheDocument();
    expect(screen.getByText('Inference requests (1)')).toBeInTheDocument();
    expect(screen.getByText('Tool calls (1)')).toBeInTheDocument();
    expect(screen.getByText('Terminal (1)')).toBeInTheDocument();
    expect(screen.getByText('Checkpoints (1)')).toBeInTheDocument();
    expect(screen.getByText('Artifacts (1)')).toBeInTheDocument();
    expect(screen.getByText('Context compactions (1)')).toBeInTheDocument();
    expect(screen.getByText('Working notes (1)')).toBeInTheDocument();
    expect(screen.getByText('implementation-notes')).toBeInTheDocument();
    expect(screen.getByText('Selected agent persistent note.')).toBeInTheDocument();
    expect(screen.queryByText('Compacted summary for the other agent.')).not.toBeInTheDocument();
    expect(screen.queryByText('Other agent persistent note.')).not.toBeInTheDocument();
    expect(screen.getByText('task-T-1-completion.json')).toBeInTheDocument();
    expect(screen.getByText('15 tokens')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Refresh history' }));
    await waitFor(() => expect(apiMocks.getRunHistory).toHaveBeenCalledTimes(2));
  });

  it('refreshes history and notifies the parent run-detail refresh on SSE events', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const onRefresh = vi.fn();
    render(
      <ExecutionObservabilityPanel
        runId="run-1"
        selectedAgentId="agent-1"
        latestEventSeq={5}
        tasks={[task]}
        onRefresh={onRefresh}
      />,
    );

    expect(await screen.findByText('Selected agent message')).toBeInTheDocument();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]?.url).toBe('/api/runs/run-1/events/stream?after=5');
    expect(apiMocks.getRunHistory).toHaveBeenCalledTimes(1);

    FakeEventSource.instances[0]!.emit({ seq: 6, type: 'run.task.integrated' });

    await waitFor(() => expect(apiMocks.getRunHistory).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  });
});
