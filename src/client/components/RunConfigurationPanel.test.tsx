import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTemplateSummary, RunConfigurationState } from '../../shared/types';
import { RunConfigurationPanel } from './RunConfigurationPanel';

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
    tools: ['repo_read'],
    permissions: [],
    maxTurns: 80,
    hash: 'w'.repeat(64),
    systemPrompt: 'Work.',
  },
];

function configuration(overrides: Partial<RunConfigurationState> = {}): RunConfigurationState {
  return {
    version: 1,
    agentCounts: { worker: 1 },
    appliedAgentCounts: { worker: 1 },
    templateHashes: { planner: 'p'.repeat(64), worker: 'w'.repeat(64) },
    communicationTopology: [],
    appliedCommunicationTopology: [],
    versions: [
      {
        version: 1,
        reason: 'run_created',
        agentCounts: { worker: 1 },
        templateHashes: { planner: 'p'.repeat(64), worker: 'w'.repeat(64) },
        communicationTopology: [],
        inference: {
          planner: {
            model: 'DeepSeek-V4.1-Flash-1214',
            modelSource: 'configured',
            baseUrl: 'http://127.0.0.1:8890/v1',
            timeoutMs: 300_000,
            maxTokens: 16_384,
          },
          worker: {
            model: 'qwen4-35b-a3b',
            modelSource: 'discovered',
            baseUrl: 'http://127.0.0.1:8300/v1',
            timeoutMs: 300_000,
            maxTokens: 16_384,
          },
        },
        environment: { variables: ['API_BASE_URL'], secrets: ['DEPLOY_TOKEN'] },
        createdAt: '2026-12-21T00:00:00.000Z',
      },
    ],
    canEdit: true,
    ...overrides,
  };
}

describe('RunConfigurationPanel', () => {
  it('shows configuration versions and saves staged roster edits while stopped', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <RunConfigurationPanel
        runStatus="stopped"
        configuration={configuration()}
        templates={templates}
        busy={false}
        onSave={onSave}
      />,
    );

    expect(screen.getAllByText('v1').length).toBeGreaterThan(0);
    expect(screen.getByText(/No pending configuration changes/)).toBeInTheDocument();
    expect(screen.getByText('Configuration versions (1)')).toBeInTheDocument();
    expect(screen.getByText(/Environment variables: API_BASE_URL/)).toBeInTheDocument();
    expect(screen.getByText(/Secrets: DEPLOY_TOKEN/)).toBeInTheDocument();
    expect(
      screen.getByText(
        'Planner: DeepSeek-V4.1-Flash-1214 · http://127.0.0.1:8890/v1 · timeout 300000ms · max 16384 tokens',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Worker: qwen4-35b-a3b (auto-discovered) · http://127.0.0.1:8300/v1 · timeout 300000ms · max 16384 tokens',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save configuration' })).toBeDisabled();

    const workerInput = screen.getByLabelText('Worker instances');
    await user.clear(workerInput);
    await user.type(workerInput, '2');

    expect(screen.getByRole('button', { name: 'Save configuration' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save configuration' }));
    expect(onSave).toHaveBeenCalledWith({ worker: 2 }, []);
  });

  it('shows version history with disabled editing for active runs', () => {
    render(
      <RunConfigurationPanel
        runStatus="executing"
        configuration={configuration({ canEdit: false })}
        templates={templates}
        busy={false}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByText('Configuration versions (1)')).toBeInTheDocument();
    expect(
      screen.getByText(/Configuration is frozen while the run is executing/),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Worker instances')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save configuration' })).not.toBeInTheDocument();
  });

  it('shows pending template changes and the next configuration version', () => {
    render(
      <RunConfigurationPanel
        runStatus="stopped"
        configuration={configuration({
          appliedAgentCounts: { worker: 1 },
        })}
        templates={[
          templates[0]!,
          { ...templates[1]!, hash: 'n'.repeat(64), systemPrompt: 'Updated work.' },
        ]}
        busy={false}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByText(/Template changes pending for worker/)).toHaveTextContent(
      /applied when the run resumes/,
    );
    expect(
      screen.getByText(/Pending configuration changes will be recorded as v2/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save configuration' })).toBeDisabled();
  });
  it('edits communication topology and prunes edges when roster counts shrink', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <RunConfigurationPanel
        runStatus="stopped"
        configuration={configuration()}
        templates={templates}
        busy={false}
        onSave={onSave}
      />,
    );

    await user.selectOptions(screen.getByLabelText('From agent'), 'planner:1');
    await user.selectOptions(screen.getByLabelText('To agent'), 'worker:1');
    await user.click(screen.getByRole('button', { name: 'Add connection' }));

    expect(screen.getByText(/Planner \(planner\) → Worker 1 \(worker\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save configuration' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save configuration' }));
    expect(onSave).toHaveBeenCalledWith({ worker: 1 }, [
      { source: 'planner:1', target: 'worker:1' },
    ]);

    const workerInput = screen.getByLabelText('Worker instances');
    await user.clear(workerInput);
    await user.type(workerInput, '0');
    expect(screen.queryByText(/Planner \(planner\) → Worker 1 \(worker\)/)).not.toBeInTheDocument();
    expect(screen.getByText(/No communication edges configured/)).toBeInTheDocument();
  });

  it('shows applied communication topology read-only while active', () => {
    render(
      <RunConfigurationPanel
        runStatus="executing"
        configuration={configuration({
          canEdit: false,
          communicationTopology: [{ source: 'planner:1', target: 'worker:1' }],
          appliedCommunicationTopology: [{ source: 'planner:1', target: 'worker:1' }],
          versions: [
            {
              version: 1,
              reason: 'run_created',
              agentCounts: { worker: 1 },
              templateHashes: { planner: 'p'.repeat(64), worker: 'w'.repeat(64) },
              communicationTopology: [{ source: 'planner:1', target: 'worker:1' }],
              createdAt: '2026-12-21T00:00:00.000Z',
            },
          ],
        })}
        templates={templates}
        busy={false}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByText(/Planner \(planner\) → Worker 1 \(worker\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add connection' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove connection/ })).not.toBeInTheDocument();
  });
});
