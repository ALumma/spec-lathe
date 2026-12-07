import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Plan } from '../../shared/plan';
import { PlanReview } from './PlanReview';

const plan: Plan = {
  version: 2,
  summary: 'Add the import pipeline and keep the existing API stable.',
  designMarkdown: '# Design\n\nPersist the plan and validate role availability.',
  integrationPolicy: 'review',
  requirements: [
    {
      id: 'R-1',
      title: 'Persist the plan',
      source: 'PRD §1',
      disposition: 'planned',
    },
    {
      id: 'R-2',
      title: 'Export a report',
      source: 'PRD §2',
      disposition: 'deferred',
      note: 'Deferred until the next milestone',
    },
  ],
  tasks: [
    {
      id: 'T-1',
      title: 'Implement plan storage',
      description: 'Store versioned plans in SQLite.',
      role: 'worker',
      requirementIds: ['R-1'],
      dependsOn: [],
      acceptanceCriteria: ['Submitting a valid plan increments its version'],
      fileScopes: ['src/server'],
    },
  ],
};

describe('PlanReview', () => {
  it('shows traceability and the deferred requirement', () => {
    render(<PlanReview plan={plan} />);

    expect(screen.getByRole('heading', { name: 'Plan review' })).toBeInTheDocument();
    expect(screen.getByText('R-1')).toBeInTheDocument();
    expect(screen.getByText('R-2')).toBeInTheDocument();
    expect(screen.getByText('T-1')).toBeInTheDocument();
    expect(screen.getByText('Deferred until the next milestone')).toBeInTheDocument();
    expect(screen.getByText(/Implement plan storage/)).toBeInTheDocument();
    expect(screen.getByText(/Integration policy: Review branch/)).toBeInTheDocument();
  });

  it('only exposes the approval gate when requested', async () => {
    const onApprove = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<PlanReview plan={plan} />);

    expect(screen.queryByRole('button', { name: 'Approve design' })).not.toBeInTheDocument();

    rerender(<PlanReview plan={plan} canApprove onApprove={onApprove} />);
    await user.click(screen.getByRole('button', { name: 'Approve design' }));

    expect(onApprove).toHaveBeenCalledOnce();
  });
});
