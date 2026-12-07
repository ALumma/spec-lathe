import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTemplateSummary } from '../../shared/types';
import { RosterBuilder } from './RosterBuilder';

const templates: AgentTemplateSummary[] = [
  {
    key: 'planner',
    name: 'Planner',
    role: 'planner',
    description: '',
    locked: true,
    tools: [],
    permissions: [],
    maxTurns: 40,
    hash: 'a'.repeat(64),
    systemPrompt: 'Plan.',
  },
  {
    key: 'worker',
    name: 'Worker',
    role: 'worker',
    description: '',
    locked: false,
    tools: [],
    permissions: [],
    maxTurns: 40,
    hash: 'b'.repeat(64),
    systemPrompt: 'Work.',
  },
];

function ControlledRoster({ onChange }: { onChange: (key: string, count: number) => void }) {
  const [counts, setCounts] = useState({ worker: 1 });
  return (
    <RosterBuilder
      templates={templates}
      counts={counts}
      onChange={(key, count) => {
        setCounts((current) => ({ ...current, [key]: count }));
        onChange(key, count);
      }}
    />
  );
}

describe('RosterBuilder', () => {
  it('shows the planner as fixed and updates a configurable count', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ControlledRoster onChange={onChange} />);

    expect(screen.getByText('planner · locked')).toBeInTheDocument();
    const workerInput = screen.getByLabelText('Worker instances');
    await user.clear(workerInput);
    await user.type(workerInput, '2');

    expect(onChange).toHaveBeenLastCalledWith('worker', 2);
    expect(screen.getByText('3/8 agents')).toBeInTheDocument();
  });

  it('warns when the roster exceeds the concurrency ceiling', () => {
    render(
      <RosterBuilder templates={templates} counts={{ worker: 8 }} onChange={() => undefined} />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      'The roster exceeds the eight-agent limit.',
    );
  });
});
