import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Plan } from '../../shared/plan';
import { BlockingQuestionsPanel } from './BlockingQuestionsPanel';

const plan: Plan = {
  version: 1,
  summary: 'Plan with a blocking question.',
  designMarkdown: '# Design',
  integrationPolicy: 'auto-merge',
  assumptions: ['Use SQLite for local persistence.'],
  blockingQuestions: [
    {
      id: 'Q-1',
      question: 'Which persistence engine should be used?',
      reason: 'The choice changes the architecture.',
      options: ['SQLite', 'Postgres'],
    },
  ],
  requirements: [{ id: 'R-1', title: 'Persist data', source: 'PRD §1', disposition: 'planned' }],
  tasks: [
    {
      id: 'T-1',
      title: 'Implement persistence',
      description: 'Persist data.',
      role: 'worker',
      requirementIds: ['R-1'],
      dependsOn: [],
      acceptanceCriteria: ['Data is persisted'],
      fileScopes: ['src'],
    },
  ],
};

describe('BlockingQuestionsPanel', () => {
  it('submits an answer for an unresolved blocking question', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <BlockingQuestionsPanel
        plan={plan}
        answers={[]}
        override={null}
        unresolvedQuestionIds={['Q-1']}
        canAnswer
        canOverride
        busy={false}
        onAnswer={onAnswer}
        onOverride={vi.fn()}
      />,
    );

    expect(screen.getByText(/Which persistence engine/)).toBeInTheDocument();
    expect(screen.getByText(/Options: SQLite · Postgres/)).toBeInTheDocument();

    await user.type(screen.getByLabelText('Answer Q-1'), 'SQLite');
    await user.click(screen.getByRole('button', { name: 'Save answer Q-1' }));

    expect(onAnswer).toHaveBeenCalledWith('Q-1', 'SQLite');
  });

  it('preserves an unsaved draft when unrelated refreshes replace the answers array', async () => {
    const user = userEvent.setup();
    const props = {
      plan,
      override: null,
      unresolvedQuestionIds: ['Q-1'],
      canAnswer: true,
      canOverride: true,
      busy: false,
      onAnswer: vi.fn().mockResolvedValue(undefined),
      onOverride: vi.fn().mockResolvedValue(undefined),
    };
    const { rerender } = render(<BlockingQuestionsPanel {...props} answers={[]} />);

    await user.type(screen.getByLabelText('Answer Q-1'), 'SQLite draft');
    rerender(<BlockingQuestionsPanel {...props} answers={[]} />);

    expect(screen.getByLabelText('Answer Q-1')).toHaveValue('SQLite draft');
  });

  it('records an explicit override with an optional reason', async () => {
    const onOverride = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <BlockingQuestionsPanel
        plan={plan}
        answers={[]}
        override={null}
        unresolvedQuestionIds={['Q-1']}
        canAnswer={false}
        canOverride
        busy={false}
        onAnswer={vi.fn()}
        onOverride={onOverride}
      />,
    );

    await user.type(screen.getByLabelText('Override reason (optional)'), 'Ship SQLite first');
    await user.click(screen.getByRole('button', { name: 'Override blocking questions' }));

    expect(onOverride).toHaveBeenCalledWith('Ship SQLite first');
  });
});
