import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { RunAgent } from '../../shared/types';
import { AgentGraph } from './AgentGraph';

const createdAt = '2026-01-01T00:00:00.000Z';

const agents: RunAgent[] = [
  {
    id: 'planner-1',
    runId: 'run-1',
    templateKey: 'planner',
    name: 'Planner',
    role: 'planner',
    ordinal: 1,
    status: 'idle',
    createdAt,
  },
  {
    id: 'worker-1',
    runId: 'run-1',
    templateKey: 'worker',
    name: 'Worker 1',
    role: 'worker',
    ordinal: 1,
    status: 'running',
    createdAt,
  },
];

describe('AgentGraph', () => {
  it('renders the roster and default planner topology', () => {
    render(<AgentGraph agents={agents} />);

    expect(screen.getByRole('button', { name: /Planner, planner, Idle/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Worker 1, worker, Working/ })).toBeInTheDocument();
    expect(screen.getAllByTestId('agent-edge')).toHaveLength(1);
  });

  it('reports agent selection and marks the selected node', async () => {
    const onSelectAgent = vi.fn();
    const user = userEvent.setup();

    render(<AgentGraph agents={agents} selectedAgentId="worker-1" onSelectAgent={onSelectAgent} />);

    const worker = screen.getByRole('button', { name: /Worker 1/ });
    expect(worker).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /Planner/ }));
    expect(onSelectAgent).toHaveBeenCalledWith('planner-1');
  });

  it('renders an empty state without agents', () => {
    render(<AgentGraph agents={[]} />);
    expect(screen.getByText('No agents configured for this run.')).toBeInTheDocument();
  });
});
