import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { RunIntegrationResult } from '../../shared/types';
import { IntegrationResultPanel } from './IntegrationResultPanel';

describe('IntegrationResultPanel', () => {
  it('shows PR feedback remediation status, summary, and feedback', () => {
    const result: RunIntegrationResult = {
      policy: 'auto-merge',
      autoMergeAllowed: true,
      status: 'remediating',
      branch: 'spec-lathe/run-1/integration',
      baseBranch: 'main',
      headCommit: 'a'.repeat(40),
      prNumber: 42,
      prUrl: 'https://github.com/example/spec-lathe/pull/42',
      prState: 'open',
      mergeCommit: null,
      error: null,
      feedback: {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
        reviews: [{ author: 'reviewer', state: 'CHANGES_REQUESTED', body: 'Fix it' }],
        comments: [{ author: 'reviewer', body: 'Update docs' }],
      },
      remediation: {
        round: 1,
        maxRounds: 4,
        taskId: 'task-1',
        planTaskId: 'PR-FEEDBACK-R1',
        issueCount: 3,
      },
    };
    render(<IntegrationResultPanel result={result} onRetry={vi.fn()} />);

    expect(screen.getByText('PR feedback remediation in progress')).toBeInTheDocument();
    expect(screen.getByText(/Round 1\/4/)).toHaveTextContent('PR-FEEDBACK-R1 (3 issues)');
    expect(screen.getByText('ci')).toBeInTheDocument();
    expect(screen.getByText('Fix it')).toBeInTheDocument();
    expect(screen.getByText('Update docs')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry integration' })).not.toBeInTheDocument();
  });
});
