import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PlannerMessage } from '../../shared/types';
import { PlannerChat } from './PlannerChat';

const messages: PlannerMessage[] = [
  {
    id: 1,
    runId: 'run-1',
    role: 'user',
    content: 'Should we use SQLite for v1?',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 2,
    runId: 'run-1',
    role: 'assistant',
    content: 'Yes. SQLite keeps the local control plane self-contained.',
    createdAt: '2026-01-01T00:00:01.000Z',
  },
];

describe('PlannerChat', () => {
  it('renders the freeform transcript and sends a message', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn().mockResolvedValue(undefined);

    render(
      <PlannerChat
        messages={messages}
        canChat
        canGeneratePlan
        hasPlan={false}
        busy={null}
        onSend={onSend}
        onGeneratePlan={vi.fn()}
      />,
    );

    expect(screen.getByText('Should we use SQLite for v1?')).toBeInTheDocument();
    expect(
      screen.getByText('Yes. SQLite keeps the local control plane self-contained.'),
    ).toBeInTheDocument();

    const composer = screen.getByRole('textbox', { name: 'Message the planner' });
    await user.type(composer, 'What about migrations?');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(onSend).toHaveBeenCalledWith('What about migrations?');
    expect(composer).toHaveValue('');
  });

  it('keeps the chat and plan actions disabled when the run is not planning', () => {
    render(
      <PlannerChat
        messages={[]}
        canChat={false}
        canGeneratePlan={false}
        hasPlan={false}
        busy={null}
        disabledReason="Start planning to open the planner chat."
        onSend={vi.fn()}
        onGeneratePlan={vi.fn()}
      />,
    );

    expect(screen.getByText('Start planning to open the planner chat.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message the planner' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Draft plan' })).toBeDisabled();
  });

  it('asks for a redraft when a plan already exists', async () => {
    const user = userEvent.setup();
    const onGeneratePlan = vi.fn().mockResolvedValue(undefined);

    render(
      <PlannerChat
        messages={messages}
        canChat
        canGeneratePlan
        hasPlan
        busy={null}
        onSend={vi.fn()}
        onGeneratePlan={onGeneratePlan}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Redraft plan' }));
    expect(onGeneratePlan).toHaveBeenCalledOnce();
  });
});
