import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTemplateSummary, RunDetail } from '../../shared/types';

const getRunHistory = vi.hoisted(() => vi.fn());

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, getRunHistory } };
});

import { RunWorkspace } from './RunWorkspace';

const createdAt = '2026-12-21T00:00:00.000Z';

const templates: AgentTemplateSummary[] = [
  {
    key: 'planner',
    name: 'Planner',
    role: 'planner',
    description: 'Planner',
    locked: true,
    tools: [],
    permissions: [],
    maxTurns: 120,
    hash: 'p'.repeat(64),
    systemPrompt: 'Plan.',
  },
  {
    key: 'worker',
    name: 'Worker',
    role: 'worker',
    description: 'Worker',
    locked: false,
    tools: ['agent_message'],
    permissions: [],
    maxTurns: 80,
    hash: 'w'.repeat(64),
    systemPrompt: 'Work.',
  },
];

function detail(): RunDetail {
  const roster = [
    {
      id: 'planner-1',
      runId: 'run-1',
      templateKey: 'planner',
      name: 'Planner',
      role: 'planner',
      ordinal: 1,
      status: 'idle' as const,
      createdAt,
    },
    {
      id: 'worker-1',
      runId: 'run-1',
      templateKey: 'worker',
      name: 'Worker 1',
      role: 'worker',
      ordinal: 1,
      status: 'running' as const,
      createdAt,
    },
    {
      id: 'worker-2',
      runId: 'run-1',
      templateKey: 'worker',
      name: 'Worker 2',
      role: 'worker',
      ordinal: 2,
      status: 'idle' as const,
      createdAt,
    },
  ];
  const topology = [{ source: 'worker:1', target: 'worker:2' }];
  return {
    run: {
      id: 'run-1',
      projectId: 'project-1',
      status: 'executing',
      repository: null,
      planVersion: 0,
      approvedPlanVersion: null,
      designApprovedAt: null,
      remediationDecision: null,
      createdAt,
      updatedAt: createdAt,
      startedAt: createdAt,
      stoppedAt: null,
      completedAt: null,
      error: null,
    },
    roster,
    plan: null,
    workspace: null,
    tasks: [],
    worktrees: [],
    messages: [],
    events: [],
    questionAnswers: [],
    questionOverride: null,
    unresolvedQuestionIds: [],
    remediationExhaustion: null,
    effectiveIntegrationPolicy: null,
    integrationResult: null,
    gitOperations: [],
    confirmations: [],
    communicationTopology: topology,
    agentMessages: [
      {
        id: 3,
        runId: 'run-1',
        senderAgentId: 'worker-1',
        recipientAgentId: 'worker-2',
        taskId: null,
        attemptId: null,
        content: 'Check the topology edge.',
        createdAt,
        deliveredAt: createdAt,
      },
    ],
    configuration: {
      version: 1,
      agentCounts: { worker: 2 },
      appliedAgentCounts: { worker: 2 },
      templateHashes: { planner: 'p'.repeat(64), worker: 'w'.repeat(64) },
      communicationTopology: topology,
      appliedCommunicationTopology: topology,
      versions: [
        {
          version: 1,
          reason: 'run_created',
          agentCounts: { worker: 2 },
          templateHashes: { planner: 'p'.repeat(64), worker: 'w'.repeat(64) },
          communicationTopology: topology,
          createdAt,
        },
      ],
      canEdit: false,
    },
  };
}

describe('RunWorkspace topology graph', () => {
  it('shows active configured edges live and exposes edge messages on selection', async () => {
    getRunHistory.mockResolvedValue({
      runId: 'run-1',
      inferenceRequests: [],
      messages: [],
      agentMessages: [],
      toolCalls: [],
      terminalCommands: [],
      checkpoints: [],
      artifacts: [],
      compactions: [],
      workingNotes: [],
      usage: [],
    });
    const user = userEvent.setup();
    render(
      <RunWorkspace
        detail={detail()}
        templates={templates}
        busy={null}
        selectedAgentId="worker-1"
        onSelectAgent={vi.fn()}
        onStart={vi.fn()}
        onStartExecution={vi.fn()}
        onStop={vi.fn()}
        onResume={vi.fn()}
        onApprove={vi.fn()}
        onSendMessage={vi.fn().mockResolvedValue(undefined)}
        onGeneratePlan={vi.fn().mockResolvedValue(undefined)}
        onImportPlan={vi.fn()}
        onAnswerQuestion={vi.fn().mockResolvedValue(undefined)}
        onOverrideQuestions={vi.fn().mockResolvedValue(undefined)}
        onProceedWithoutAutoMerge={vi.fn().mockResolvedValue(undefined)}
        onCompleteRun={vi.fn().mockResolvedValue(undefined)}
        onRetryIntegration={vi.fn().mockResolvedValue(undefined)}
        onRequestCleanup={vi.fn().mockResolvedValue(undefined)}
        onConfirmCleanup={vi.fn().mockResolvedValue(undefined)}
        onCancelCleanup={vi.fn().mockResolvedValue(undefined)}
        onSaveConfiguration={vi.fn().mockResolvedValue(undefined)}
        onRefreshRun={vi.fn()}
      />,
    );

    const edge = screen.getByRole('button', {
      name: /Communication edge from Worker 1 to Worker 2, active, 1 message/,
    });
    await user.click(edge);

    expect(screen.getByText('Worker 1 → Worker 2')).toBeInTheDocument();
    expect(screen.getByText('Check the topology edge.')).toBeInTheDocument();
    expect(screen.getByText(/Configured directed edge · 1 message · active/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close edge' }));
    expect(screen.getByText('Selected agent', { exact: true })).toBeInTheDocument();
  });
});
