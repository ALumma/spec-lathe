import { describe, expect, it, vi } from 'vitest';
import { SshVmCommandExecutor, type RunningVmAccess } from './command-executor';
import type { CommandResult } from './command-runner';
import type { RemoteExecutor } from './ssh';
import type { VmInstance } from '../../shared/vm';

function instance(ipAddress: string | null): VmInstance {
  return {
    id: 'vm-1',
    provider: 'tart',
    vmName: 'spec-lathe-base',
    status: 'running',
    ipAddress,
    sshUser: 'admin',
    workspaceRoot: '/Users/admin/spec-lathe',
    healthState: 'ok',
    lastStartedAt: null,
    lastStoppedAt: null,
    error: null,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
  };
}

describe('SshVmCommandExecutor', () => {
  it('acquires and releases a command lease around SSH execution', async () => {
    const calls: string[] = [];
    const vm: RunningVmAccess = {
      start: vi.fn(),
      acquireCommand: vi.fn(async () => {
        calls.push('acquire');
        return instance('192.168.64.4');
      }),
      releaseCommand: vi.fn(() => {
        calls.push('release');
      }),
    };
    const ssh: RemoteExecutor = {
      run: vi.fn(async () => {
        calls.push('ssh');
        return { stdout: 'ok', stderr: '', exitCode: 0 };
      }),
    };
    const executor = new SshVmCommandExecutor(vm, ssh);

    const result = await executor.run('uname -s');

    expect(result).toEqual({ stdout: 'ok', stderr: '', exitCode: 0 });
    expect(calls).toEqual(['acquire', 'ssh', 'release']);
    expect(vm.start).not.toHaveBeenCalled();
  });

  it('releases the lease when SSH fails or the address is missing', async () => {
    const vm: RunningVmAccess = {
      start: vi.fn(),
      acquireCommand: vi.fn(async () => instance('192.168.64.4')),
      releaseCommand: vi.fn(),
    };
    const ssh: RemoteExecutor = {
      run: vi.fn(async () => {
        throw new Error('connection dropped');
      }),
    };
    const executor = new SshVmCommandExecutor(vm, ssh);
    await expect(executor.run('uname -s')).rejects.toMatchObject({ code: 'VM_COMMAND_FAILED' });
    expect(vm.releaseCommand).toHaveBeenCalledOnce();

    const noAddressVm: RunningVmAccess = {
      start: vi.fn(),
      acquireCommand: vi.fn(async () => instance(null)),
      releaseCommand: vi.fn(),
    };
    const noAddress = new SshVmCommandExecutor(noAddressVm, ssh);
    await expect(noAddress.run('uname -s')).rejects.toMatchObject({ code: 'VM_IP_UNAVAILABLE' });
    expect(noAddressVm.releaseCommand).toHaveBeenCalledOnce();
  });

  it('falls back to start for legacy running-VM access objects', async () => {
    const start = vi.fn(async () => instance('192.168.64.4'));
    const vm: RunningVmAccess = { start };
    const ssh: RemoteExecutor = {
      run: vi.fn(async (): Promise<CommandResult> => ({ stdout: 'ok', stderr: '', exitCode: 0 })),
    };
    const executor = new SshVmCommandExecutor(vm, ssh);

    await executor.run('uname -s');

    expect(start).toHaveBeenCalledOnce();
    expect(ssh.run).toHaveBeenCalledOnce();
  });
});
