import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage, GraphConnection, RunAgent } from '../../shared/types';
import { AgentEdgeInspector } from './AgentEdgeInspector';

const createdAt = '2026-01-01T00:00:00.000Z';

const source: RunAgent = {
  id: 'worker-1',
  runId: 'run-1',
  templateKey: 'worker',
  name: 'Worker 1',
  role: 'worker',
  ordinal: 1,
  status: 'running',
  createdAt,
};

const target: RunAgent = {
  ...source,
  id: 'worker-2',
  name: 'Worker 2',
  ordinal: 2,
};

const connection: GraphConnection = {
  source: source.id,
  target: target.id,
  sourceSlot: 'worker:1',
  targetSlot: 'worker:2',
  active: true,
  messageCount: 1,
};

const message: AgentMessage = {
  id: 7,
  runId: 'run-1',
  senderAgentId: source.id,
  recipientAgentId: target.id,
  taskId: 'task-1',
  attemptId: 1,
  content: 'Please verify the marker.',
  createdAt,
  deliveredAt: null,
};

describe('AgentEdgeInspector', () => {
  it('shows the selected edge and its recorded messages', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <AgentEdgeInspector
        connection={connection}
        sourceAgent={source}
        targetAgent={target}
        messages={[message]}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('Worker 1 → Worker 2')).toBeInTheDocument();
    expect(screen.getByText(/Configured directed edge · 1 message · active/)).toBeInTheDocument();
    expect(screen.getByText('Please verify the marker.')).toBeInTheDocument();
    expect(screen.getByText('Not delivered yet')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close edge' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows an empty transcript state for an idle edge', () => {
    render(
      <AgentEdgeInspector
        connection={{ ...connection, active: false, messageCount: 0 }}
        sourceAgent={source}
        targetAgent={target}
        messages={[]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/Configured directed edge · 0 messages/)).toBeInTheDocument();
    expect(screen.getByText('No messages sent along this edge yet.')).toBeInTheDocument();
  });
});
