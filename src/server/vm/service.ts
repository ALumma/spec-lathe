import type { Store } from '../persistence/store';
import type { VmHealthState, VmInstance, VmStatus } from '../../shared/vm';
import { NodeCommandRunner } from './command-runner';
import type { VmConfig } from './config';
import { VmError, errorMessage } from './errors';
import { SshExecutor, type RemoteExecutor } from './ssh';
import { TartVmProvider, type TartVmInfo, type VmProvider } from './tart';

export interface VmServiceOptions {
  config: VmConfig;
  store: Store;
  provider: VmProvider;
  ssh: RemoteExecutor;
  sleep?: (ms: number) => Promise<void>;
  now?: () => string;
}

interface VmStatePatch {
  status: VmStatus;
  ipAddress: string | null;
  healthState: VmHealthState;
  error: string | null;
  lastStartedAt?: string | null;
  lastStoppedAt?: string | null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class VmService {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: VmServiceOptions) {
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  getInstance(): VmInstance | null {
    return this.options.store.getVmInstance('tart', this.options.config.vmName);
  }

  start(): Promise<VmInstance> {
    return this.enqueue(() => this.startUnlocked());
  }

  stop(): Promise<VmInstance> {
    return this.enqueue(() => this.stopUnlocked());
  }

  health(): Promise<VmInstance> {
    return this.enqueue(() => this.reconcileUnlocked());
  }

  reconcile(): Promise<VmInstance> {
    return this.enqueue(() => this.reconcileUnlocked());
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async startUnlocked(): Promise<VmInstance> {
    const current = this.getInstance();
    const vmName = this.options.config.vmName;
    let info: TartVmInfo | null = null;
    let listError: unknown = null;
    let ipAddress: string | null = current?.ipAddress ?? null;

    try {
      info = await this.findVm();
    } catch (error) {
      // A failed list should not prevent an explicit start attempt; the start
      // command will surface a more useful error if Tart is unavailable.
      listError = error;
    }

    if (!info && listError === null) {
      const message = `Tart VM ${vmName} was not found`;
      this.persist({
        status: 'missing',
        ipAddress: null,
        healthState: 'missing',
        error: message,
      });
      throw new VmError('VM_NOT_FOUND', message);
    }

    if (info?.running) {
      try {
        ipAddress = await this.options.provider.ip(vmName, this.options.config.ipWaitSeconds);
        await this.waitForHealth(ipAddress);
        return this.persist({
          status: 'running',
          ipAddress,
          healthState: 'ok',
          error: null,
          lastStartedAt: current?.lastStartedAt ?? null,
        });
      } catch (error) {
        const message = errorMessage(error);
        this.persist({
          status: 'unhealthy',
          ipAddress,
          healthState: 'failed',
          error: message,
          lastStartedAt: current?.lastStartedAt ?? null,
        });
        throw error instanceof VmError
          ? error
          : new VmError('VM_UNHEALTHY', message, { cause: error });
      }
    }

    const startedAt = this.now();
    this.persist({
      status: 'starting',
      ipAddress,
      healthState: 'unknown',
      error: null,
      lastStartedAt: startedAt,
    });

    try {
      await this.options.provider.start(vmName);
      ipAddress = await this.options.provider.ip(vmName, this.options.config.ipWaitSeconds);
      await this.waitForHealth(ipAddress);
      return this.persist({
        status: 'running',
        ipAddress,
        healthState: 'ok',
        error: null,
        lastStartedAt: startedAt,
      });
    } catch (error) {
      const message = errorMessage(error);
      this.persist({
        status: ipAddress ? 'unhealthy' : 'error',
        ipAddress,
        healthState: 'failed',
        error: message,
        lastStartedAt: startedAt,
      });
      throw error instanceof VmError
        ? error
        : new VmError('VM_START_FAILED', message, { cause: error });
    }
  }

  private async stopUnlocked(): Promise<VmInstance> {
    const current = this.getInstance();
    const vmName = this.options.config.vmName;
    this.persist({
      status: 'stopping',
      ipAddress: current?.ipAddress ?? null,
      healthState: current?.healthState ?? 'unknown',
      error: null,
      lastStartedAt: current?.lastStartedAt ?? null,
    });

    try {
      let info: TartVmInfo | null = null;
      try {
        info = await this.findVm();
      } catch {
        // Fall through and let tart stop report the real failure.
      }

      if (!info || info.running) {
        await this.options.provider.stop(vmName);
      }

      return this.persist({
        status: 'stopped',
        ipAddress: null,
        healthState: 'stopped',
        error: null,
        lastStoppedAt: this.now(),
      });
    } catch (error) {
      const message = errorMessage(error);
      this.persist({
        status: 'error',
        ipAddress: current?.ipAddress ?? null,
        healthState: 'failed',
        error: message,
        lastStartedAt: current?.lastStartedAt ?? null,
        lastStoppedAt: current?.lastStoppedAt ?? null,
      });
      throw error instanceof VmError
        ? error
        : new VmError('VM_STOP_FAILED', message, { cause: error });
    }
  }

  private async reconcileUnlocked(): Promise<VmInstance> {
    const current = this.getInstance();
    const vmName = this.options.config.vmName;

    let info: TartVmInfo | null;
    try {
      info = await this.findVm();
    } catch (error) {
      const message = `VM reconciliation failed: ${errorMessage(error)}`;
      return this.persist({
        status: 'error',
        ipAddress: current?.ipAddress ?? null,
        healthState: 'failed',
        error: message,
      });
    }

    if (!info) {
      return this.persist({
        status: 'missing',
        ipAddress: null,
        healthState: 'missing',
        error: `Tart VM ${vmName} was not found`,
      });
    }

    if (!info.running) {
      return this.persist({
        status: 'stopped',
        ipAddress: null,
        healthState: 'stopped',
        error: null,
      });
    }

    let ipAddress: string | null = null;
    try {
      ipAddress = await this.options.provider.ip(vmName, 5);
      const result = await this.options.ssh.run(ipAddress, this.options.config.healthCommand);
      if (result.exitCode === 0) {
        return this.persist({
          status: 'running',
          ipAddress,
          healthState: 'ok',
          error: null,
        });
      }

      return this.persist({
        status: 'unhealthy',
        ipAddress,
        healthState: 'failed',
        error: result.stderr.trim() || `Health check exited with code ${result.exitCode}`,
      });
    } catch (error) {
      return this.persist({
        status: 'unhealthy',
        ipAddress,
        healthState: 'failed',
        error: errorMessage(error),
      });
    }
  }

  private async findVm(): Promise<TartVmInfo | null> {
    const vms = await this.options.provider.list();
    return vms.find((vm) => vm.name === this.options.config.vmName) ?? null;
  }

  private async waitForHealth(ipAddress: string): Promise<void> {
    let lastError = 'health check did not run';

    for (let attempt = 1; attempt <= this.options.config.healthAttempts; attempt += 1) {
      try {
        const result = await this.options.ssh.run(ipAddress, this.options.config.healthCommand);
        if (result.exitCode === 0) return;
        lastError = result.stderr.trim() || `health check exited with code ${result.exitCode}`;
      } catch (error) {
        lastError = errorMessage(error);
      }

      if (attempt < this.options.config.healthAttempts) {
        await this.sleep(this.options.config.healthIntervalMs);
      }
    }

    throw new VmError(
      'VM_UNHEALTHY',
      `VM ${this.options.config.vmName} did not pass its health check after ${this.options.config.healthAttempts} attempts: ${lastError}`,
    );
  }

  private persist(patch: VmStatePatch): VmInstance {
    const current = this.getInstance();
    return this.options.store.upsertVmInstance({
      provider: 'tart',
      vmName: this.options.config.vmName,
      status: patch.status,
      ipAddress: patch.ipAddress,
      sshUser: this.options.config.sshUser,
      workspaceRoot: this.options.config.workspaceRoot,
      healthState: patch.healthState,
      lastStartedAt:
        patch.lastStartedAt === undefined ? (current?.lastStartedAt ?? null) : patch.lastStartedAt,
      lastStoppedAt:
        patch.lastStoppedAt === undefined ? (current?.lastStoppedAt ?? null) : patch.lastStoppedAt,
      error: patch.error,
    });
  }
}

export function createVmService(config: VmConfig, store: Store): VmService {
  const runner = new NodeCommandRunner();
  return new VmService({
    config,
    store,
    provider: new TartVmProvider(runner, {
      tartBin: config.tartBin,
      commandTimeoutMs: config.commandTimeoutMs,
    }),
    ssh: new SshExecutor(runner, {
      user: config.sshUser,
      port: config.sshPort,
      keyPath: config.sshKeyPath,
      knownHostsPath: config.sshKnownHostsPath,
      connectTimeoutSeconds: config.sshConnectTimeoutSeconds,
      commandTimeoutMs: config.commandTimeoutMs,
    }),
  });
}
