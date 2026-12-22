import type { VmInstance } from '../../shared/vm';
import type { CommandResult } from './command-runner';
import { VmError, errorMessage } from './errors';
import type { RemoteExecutor } from './ssh';

export interface RunningVmAccess {
  start(): Promise<VmInstance>;
}

export interface VmCommandExecutor {
  run(command: string, options?: { timeoutMs?: number; input?: string }): Promise<CommandResult>;
}

/**
 * Ensures the VM is running, then executes a command in the guest over SSH.
 * This is the bridge between the host control plane and guest-side Git work.
 */
export class SshVmCommandExecutor implements VmCommandExecutor {
  constructor(
    private readonly vm: RunningVmAccess,
    private readonly ssh: RemoteExecutor,
  ) {}

  async run(
    command: string,
    options: { timeoutMs?: number; input?: string } = {},
  ): Promise<CommandResult> {
    const instance = await this.vm.start();
    if (!instance.ipAddress) {
      throw new VmError('VM_IP_UNAVAILABLE', 'The VM is running but has no SSH address');
    }
    try {
      return await this.ssh.run(instance.ipAddress, command, options);
    } catch (error) {
      throw new VmError('VM_COMMAND_FAILED', `VM command failed: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }
}
