import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunReport } from '../../shared/types';

const apiMocks = vi.hoisted(() => ({
  getRunReport: vi.fn(),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...apiMocks } };
});

import { RunReportPanel } from './RunReportPanel';

const run = {
  id: 'run-1',
  projectId: 'project-1',
  status: 'waiting_for_user' as const,
  repository: null,
  planVersion: 1,
  approvedPlanVersion: 1,
  designApprovedAt: '2026-12-21T00:00:00.000Z',
  remediationDecision: null,
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
  startedAt: '2026-12-21T00:00:00.000Z',
  stoppedAt: null,
  completedAt: null,
  error: null,
};

const task = {
  id: 'task-1',
  runId: 'run-1',
  planVersion: 1,
  planTaskId: 'T-1',
  taskKind: 'plan' as const,
  remediationRound: 0,
  supersedesTaskId: null,
  title: 'Implement intake',
  description: 'Implement the feature.',
  role: 'worker',
  status: 'succeeded' as const,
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

function report(overrides: Partial<RunReport> = {}): RunReport {
  return {
    runId: 'run-1',
    projectId: 'project-1',
    generatedAt: '2026-12-21T01:00:00.000Z',
    run,
    plan: {
      version: 1,
      summary: 'Build the intake flow.',
      integrationPolicy: 'auto-merge',
      effectiveIntegrationPolicy: 'auto-merge',
    },
    completion: {
      canComplete: true,
      blockers: [],
      acceptedAt: null,
      note: null,
    },
    implementation: {
      totalTasks: 1,
      succeededTasks: 1,
      failedTasks: 0,
      blockedTasks: 0,
      tasks: [
        {
          task,
          attempts: [
            {
              id: 1,
              taskId: 'task-1',
              attemptNumber: 1,
              agentId: 'agent-1',
              status: 'succeeded',
              startedAt: '2026-12-21T00:00:00.000Z',
              endedAt: '2026-12-21T00:05:00.000Z',
              inferenceUsage: {
                inputTokens: 20,
                outputTokens: 10,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 30,
              },
              resultSummary: 'Implemented intake',
              evidence: [],
              error: null,
            },
          ],
          evidence: [
            {
              id: 1,
              taskId: 'task-1',
              taskAttemptId: 1,
              kind: 'summary',
              summary: 'Implemented intake',
              payload: { summary: 'Implemented intake' },
              createdAt: '2026-12-21T00:05:00.000Z',
            },
          ],
          completion: {
            summary: 'Implemented intake',
            acceptanceCriteria: [{ criterion: 'Works', evidence: 'Test passed' }],
            tests: [{ command: 'npm test', exitCode: 0, summary: 'passed' }],
            unresolvedIssues: [],
            review: null,
          },
          diffs: [
            {
              toolCallId: 'diff-1',
              capturedAt: '2026-12-21T00:04:00.000Z',
              diff: 'diff --git a/src/intake.ts b/src/intake.ts\n+export const x = 1;',
            },
          ],
        },
      ],
    },
    tests: [
      {
        taskId: 'task-1',
        planTaskId: 'T-1',
        attemptId: 1,
        attemptNumber: 1,
        command: 'npm test',
        exitCode: 0,
        stdout: '12 tests passed',
        stderr: null,
        createdAt: '2026-12-21T00:03:00.000Z',
      },
    ],
    reviews: [
      {
        taskId: 'task-2',
        planTaskId: 'T-2',
        attemptId: 2,
        attemptNumber: 1,
        remediationRound: 0,
        verdict: 'pass',
        findings: ['Meets the requirements'],
        requiredChanges: [],
        active: true,
        createdAt: '2026-12-21T00:06:00.000Z',
      },
    ],
    outstandingIssues: ['T-1: Clean up sample state later'],
    integration: {
      policy: 'auto-merge',
      autoMergeAllowed: true,
      status: 'pr_open',
      branch: 'spec-lathe/run-integration',
      baseBranch: 'main',
      headCommit: 'b'.repeat(40),
      prNumber: 7,
      prUrl: 'https://github.com/example/spec-lathe/pull/7',
      prState: 'open',
      mergeCommit: null,
      error: null,
      feedback: {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        reviews: [{ author: 'reviewer', state: 'APPROVED', body: 'Looks good to me' }],
        comments: [{ author: 'reviewer', body: 'Please double check the edge case' }],
      },
    },
    usage: {
      inputTokens: 20,
      outputTokens: 10,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 30,
      requestCount: 1,
      requestDurationMs: 42,
      models: ['fake-model'],
    },
    gitOperations: [],
    ...overrides,
  };
}

describe('RunReportPanel', () => {
  beforeEach(() => {
    apiMocks.getRunReport.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the final report with attempts, evidence, diffs, tests, reviews, PR feedback, and acceptance', async () => {
    apiMocks.getRunReport.mockResolvedValue(report());
    const onComplete = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <RunReportPanel
        runId="run-1"
        runStatus="waiting_for_user"
        latestEventSeq={3}
        disabled={false}
        completing={false}
        onComplete={onComplete}
      />,
    );

    expect(await screen.findByText(/v1 — Build the intake flow\./)).toBeInTheDocument();
    expect(apiMocks.getRunReport).toHaveBeenCalledWith('run-1');
    expect(screen.getAllByText('Implemented intake').length).toBeGreaterThan(0);
    expect(screen.getByText('Attempts (1)')).toBeInTheDocument();
    expect(screen.getByText('Evidence (1)')).toBeInTheDocument();
    expect(screen.getByText('Diff (1)')).toBeInTheDocument();
    expect(screen.getByText(/diff --git a\/src\/intake\.ts/)).toBeInTheDocument();
    expect(screen.getByText('Automated tests (1)')).toBeInTheDocument();
    expect(screen.getByText('12 tests passed')).toBeInTheDocument();
    expect(screen.getByText('Reviewer sign-off (1)')).toBeInTheDocument();
    expect(screen.getByText('Meets the requirements')).toBeInTheDocument();
    expect(screen.getByText('Outstanding issues (1)')).toBeInTheDocument();
    expect(screen.getByText('T-1: Clean up sample state later')).toBeInTheDocument();
    expect(screen.getByText('ci')).toBeInTheDocument();
    expect(screen.getByText('Looks good to me')).toBeInTheDocument();
    expect(screen.getByText('Please double check the edge case')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Acceptance note (optional)'), 'Accepted after review');
    await user.click(screen.getByRole('button', { name: 'Accept and complete run' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith('Accepted after review'));
  });

  it('shows blockers and disables acceptance when completion is not ready', async () => {
    apiMocks.getRunReport.mockResolvedValue(
      report({
        completion: {
          canComplete: false,
          blockers: ['Reviewer task T-2 returned verdict fail'],
          acceptedAt: null,
          note: null,
        },
      }),
    );

    render(
      <RunReportPanel
        runId="run-1"
        runStatus="waiting_for_user"
        latestEventSeq={3}
        disabled={false}
        completing={false}
        onComplete={vi.fn()}
      />,
    );

    expect(await screen.findByText('Completion blockers')).toBeInTheDocument();
    expect(screen.getByText('Reviewer task T-2 returned verdict fail')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept and complete run' })).toBeDisabled();
    expect(screen.getByLabelText('Acceptance note (optional)')).toBeDisabled();
  });

  it('reloads the report when run status changes without a new event sequence', async () => {
    apiMocks.getRunReport.mockResolvedValue(report());
    const props = {
      runId: 'run-1',
      latestEventSeq: 3,
      disabled: false,
      completing: false,
      onComplete: vi.fn(),
    };
    const { rerender } = render(<RunReportPanel {...props} runStatus="executing" />);

    await waitFor(() => expect(apiMocks.getRunReport).toHaveBeenCalledTimes(1));

    rerender(<RunReportPanel {...props} runStatus="waiting_for_user" />);

    await waitFor(() => expect(apiMocks.getRunReport).toHaveBeenCalledTimes(2));
  });

  it('offers an explicit retry when integration is blocked', async () => {
    const blockedReport = report({
      integration: {
        policy: 'auto-merge',
        autoMergeAllowed: true,
        status: 'blocked',
        branch: 'spec-lathe/run-integration',
        baseBranch: 'main',
        headCommit: null,
        prNumber: null,
        prUrl: null,
        prState: null,
        mergeCommit: null,
        error: 'Branch protection rejected the merge',
        feedback: null,
      },
    });
    apiMocks.getRunReport.mockResolvedValue(blockedReport);
    const onRetryIntegration = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <RunReportPanel
        runId="run-1"
        runStatus="waiting_for_user"
        latestEventSeq={3}
        disabled={false}
        completing={false}
        onComplete={vi.fn()}
        onRetryIntegration={onRetryIntegration}
      />,
    );

    expect(await screen.findByText('Branch protection rejected the merge')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry integration' }));

    expect(onRetryIntegration).toHaveBeenCalledOnce();
  });

  it('shows the recorded acceptance after completion', async () => {
    apiMocks.getRunReport.mockResolvedValue(
      report({
        run: {
          ...run,
          status: 'completed',
          completedAt: '2026-12-21T02:00:00.000Z',
        },
        completion: {
          canComplete: false,
          blockers: [],
          acceptedAt: '2026-12-21T02:00:00.000Z',
          note: 'Accepted after review',
        },
      }),
    );

    render(
      <RunReportPanel
        runId="run-1"
        runStatus="completed"
        latestEventSeq={4}
        disabled={false}
        completing={false}
        onComplete={vi.fn()}
      />,
    );

    expect(await screen.findByText(/Run accepted and completed/)).toHaveTextContent(
      'Accepted after review',
    );
    expect(
      screen.queryByRole('button', { name: 'Accept and complete run' }),
    ).not.toBeInTheDocument();
  });
});
