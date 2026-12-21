import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RemediationDecisionPanel } from './RemediationDecisionPanel';

const exhaustion = {
  planVersion: 1,
  remediationRounds: 4,
  maxRemediationRounds: 4,
  requiredChanges: ['Fix the failing acceptance test'],
  issues: ['Reviewer task T-2 returned verdict fail'],
};

describe('RemediationDecisionPanel', () => {
  it('records an explicit decision to proceed without auto-merge', async () => {
    const onProceed = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <RemediationDecisionPanel
        exhaustion={exhaustion}
        decision={null}
        canDecide
        busy={false}
        onProceed={onProceed}
      />,
    );

    expect(screen.getByText(/Review remediation exhausted/i)).toBeInTheDocument();
    expect(screen.getByText('Fix the failing acceptance test')).toBeInTheDocument();
    expect(screen.getByText('auto-merge disabled')).toBeInTheDocument();

    await user.type(
      screen.getByLabelText('Decision reason (optional)'),
      'Review the branch manually',
    );
    await user.click(screen.getByRole('button', { name: 'Proceed without auto-merge' }));

    expect(onProceed).toHaveBeenCalledWith('Review the branch manually');
  });

  it('shows the recorded decision without offering the action again', () => {
    render(
      <RemediationDecisionPanel
        exhaustion={exhaustion}
        decision={{
          kind: 'proceed_without_auto_merge',
          decidedBy: 'human',
          reason: 'Review the branch manually',
          decidedAt: '2026-12-21T00:00:00.000Z',
        }}
        canDecide
        busy={false}
        onProceed={vi.fn()}
      />,
    );

    expect(screen.getByText(/Proceeding without auto-merge/i)).toHaveTextContent(
      'Review the branch manually',
    );
    expect(screen.queryByRole('button', { name: 'Proceed without auto-merge' })).toBeNull();
  });

  it('hides the action while the run is not awaiting a decision', () => {
    render(
      <RemediationDecisionPanel
        exhaustion={exhaustion}
        decision={null}
        canDecide={false}
        busy={false}
        onProceed={vi.fn()}
      />,
    );

    expect(screen.getByText('Review remediation exhausted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Proceed without auto-merge' })).toBeNull();
  });
});
