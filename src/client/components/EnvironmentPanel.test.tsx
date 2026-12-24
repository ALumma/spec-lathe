import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { EnvironmentState } from '../../shared/environment';
import { EnvironmentPanel } from './EnvironmentPanel';

function environment(overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    vm: {
      configured: true,
      config: {
        provider: 'tart',
        vmName: 'spec-lathe-base',
        sshUser: 'admin',
        sshPort: 22,
        sshKeyPath: '/Users/operator/.ssh/spec-lathe',
        sshKnownHostsPath: '/Users/operator/.ssh/spec-lathe-known_hosts',
        workspaceRoot: '/Users/admin/spec-lathe',
        healthCommand: 'uname -s',
        idleStopMs: 0,
      },
      instance: {
        id: 'vm-1',
        provider: 'tart',
        vmName: 'spec-lathe-base',
        status: 'stopped',
        ipAddress: null,
        sshUser: 'admin',
        workspaceRoot: '/Users/admin/spec-lathe',
        healthState: 'stopped',
        lastStartedAt: '2026-12-20T12:00:00.000Z',
        lastStoppedAt: '2026-12-20T13:00:00.000Z',
        error: null,
        createdAt: '2026-12-20T12:00:00.000Z',
        updatedAt: '2026-12-20T13:00:00.000Z',
      },
    },
    variables: [
      {
        name: 'API_BASE_URL',
        value: 'https://example.test',
        createdAt: '2026-12-20T12:00:00.000Z',
        updatedAt: '2026-12-20T12:00:00.000Z',
      },
    ],
    secrets: [
      {
        name: 'DEPLOY_TOKEN',
        vmPath: '/Users/admin/spec-lathe/.spec-lathe/secrets/DEPLOY_TOKEN',
        createdAt: '2026-12-20T12:00:00.000Z',
        updatedAt: '2026-12-20T12:00:00.000Z',
      },
    ],
    canEdit: true,
    activeRunId: null,
    ...overrides,
  };
}

function props(overrides: Partial<Parameters<typeof EnvironmentPanel>[0]> = {}) {
  return {
    environment: environment(),
    busy: null,
    onRefresh: vi.fn(),
    onVmStart: vi.fn(),
    onVmStop: vi.fn(),
    onVmHealth: vi.fn(),
    onSetVariable: vi.fn().mockResolvedValue(true),
    onDeleteVariable: vi.fn().mockResolvedValue(true),
    onSetSecret: vi.fn().mockResolvedValue(true),
    onDeleteSecret: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

describe('EnvironmentPanel', () => {
  it('renders VM details, environment variables, secrets, and lifecycle actions', async () => {
    const user = userEvent.setup();
    const handlers = props();
    render(<EnvironmentPanel {...handlers} />);

    expect(screen.getByRole('heading', { name: 'VM and environment' })).toBeInTheDocument();
    expect(screen.getAllByText('spec-lathe-base').length).toBeGreaterThan(0);
    expect(screen.getByText('API_BASE_URL')).toBeInTheDocument();
    expect(screen.getByText('https://example.test')).toBeInTheDocument();
    expect(screen.getByText('DEPLOY_TOKEN')).toBeInTheDocument();
    expect(
      screen.getByText('/Users/admin/spec-lathe/.spec-lathe/secrets/DEPLOY_TOKEN'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Start VM' }));
    await user.click(screen.getByRole('button', { name: 'Check VM health' }));
    await user.click(screen.getByRole('button', { name: 'Stop VM' }));
    await user.click(screen.getByRole('button', { name: 'Remove variable API_BASE_URL' }));
    await user.click(screen.getByRole('button', { name: 'Remove secret DEPLOY_TOKEN' }));

    expect(handlers.onVmStart).toHaveBeenCalledOnce();
    expect(handlers.onVmHealth).toHaveBeenCalledOnce();
    expect(handlers.onVmStop).toHaveBeenCalledOnce();
    expect(handlers.onDeleteVariable).toHaveBeenCalledWith('API_BASE_URL');
    expect(handlers.onDeleteSecret).toHaveBeenCalledWith('DEPLOY_TOKEN');
  });

  it('saves environment variables and clears the form on success', async () => {
    const user = userEvent.setup();
    const handlers = props();
    render(<EnvironmentPanel {...handlers} />);

    await user.type(screen.getByLabelText('Environment variable name'), 'NODE_ENV');
    await user.type(screen.getByLabelText('Environment variable value'), 'test');
    await user.click(screen.getByRole('button', { name: 'Save variable' }));

    expect(handlers.onSetVariable).toHaveBeenCalledWith('NODE_ENV', 'test');
    expect(screen.getByLabelText('Environment variable name')).toHaveValue('');
    expect(screen.getByLabelText('Environment variable value')).toHaveValue('');
  });

  it('saves secrets, clears the value on success, and retains it on failure', async () => {
    const user = userEvent.setup();
    const onSetSecret = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const handlers = props({ onSetSecret });
    render(<EnvironmentPanel {...handlers} />);

    const nameInput = screen.getByLabelText('Secret name');
    const valueInput = screen.getByLabelText('Secret value');
    await user.type(nameInput, 'DEPLOY_TOKEN');
    await user.type(valueInput, 'secret-value-123');
    await user.click(screen.getByRole('button', { name: 'Save secret' }));

    expect(onSetSecret).toHaveBeenCalledWith('DEPLOY_TOKEN', 'secret-value-123');
    expect(valueInput).toHaveValue('');

    await user.type(nameInput, 'OTHER_TOKEN');
    await user.type(valueInput, 'retained-value-456');
    await user.click(screen.getByRole('button', { name: 'Save secret' }));

    expect(onSetSecret).toHaveBeenLastCalledWith('OTHER_TOKEN', 'retained-value-456');
    expect(valueInput).toHaveValue('retained-value-456');
    expect(screen.getByRole('alert')).toHaveTextContent('The secret was not saved');
  });

  it('rejects short secret values before submitting', async () => {
    const user = userEvent.setup();
    const onSetSecret = vi.fn().mockResolvedValue(true);
    render(<EnvironmentPanel {...props({ onSetSecret })} />);

    await user.type(screen.getByLabelText('Secret name'), 'SHORT_TOKEN');
    await user.type(screen.getByLabelText('Secret value'), '1234567');
    await user.click(screen.getByRole('button', { name: 'Save secret' }));

    expect(onSetSecret).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('at least 8 characters');
  });

  it('disables configuration editing while a run is active', () => {
    render(
      <EnvironmentPanel
        {...props({
          environment: environment({ canEdit: false, activeRunId: 'run-12345678' }),
        })}
      />,
    );

    expect(
      screen.getByText(/Environment configuration is frozen while run run-1234 is active/),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Environment variable name')).toBeDisabled();
    expect(screen.getByLabelText('Secret name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save variable' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save secret' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop VM' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start VM' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Check VM health' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Save configuration' })).not.toBeInTheDocument();
  });

  it('shows guidance and disables VM-backed controls when Tart is not configured', () => {
    render(
      <EnvironmentPanel
        {...props({
          environment: environment({
            vm: { configured: false, config: null, instance: null },
            secrets: [],
          }),
        })}
      />,
    );

    expect(screen.getByText(/Tart VM is not configured/)).toBeInTheDocument();
    expect(screen.getByText('Secrets require a configured Tart VM.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start VM' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check VM health' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop VM' })).toBeDisabled();
    expect(screen.getByLabelText('Secret name')).toBeDisabled();
    expect(screen.getByLabelText('Environment variable name')).toBeEnabled();
  });
});
