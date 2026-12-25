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
  /** Injectable timer functions used by tests and deterministic schedulers. */
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Override the active-run quiescence check (defaults to no active run). */
  isQuiescent?: () => boolean;
}

const QUIESCENCE_POLL_INTERVAL_MS = 30_000;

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

function defaultSetTimer(callback: () => void, delayMs: number): unknown {
  const handle = setTimeout(callback, delayMs);
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

export class VmService {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => string;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly isQuiescent: () => boolean;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: unknown | null = null;
  private idleGeneration = 0;
  private inFlightCommands = 0;
  private commandWaiters: (() => void)[] = [];
  private shuttingDown = false;
  private shutdownPromise: Promise<VmInstance | null> | null = null;

  constructor(private readonly options: VmServiceOptions) {
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => new Date().toISOString());
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? defaultClearTimer;
    this.isQuiescent = options.isQuiescent ?? (() => this.options.store.findActiveRun() === null);
  }

  getInstance(): VmInstance | null {
    return this.options.store.getVmInstance('tart', this.options.config.vmName);
  }

  start(): Promise<VmInstance> {
    return this.enqueue(async () => {
      this.assertAcceptingOperations();
      try {
        const instance = await this.startUnlocked();
        this.scheduleIdleCountdown();
        return instance;
      } catch (error) {
        // A failed health wait can leave a physically running/unhealthy VM;
        // keep idle-stop scheduling active so it can still be reclaimed.
        this.scheduleIdleCountdown();
        throw error;
      }
    });
  }

  /**
   * Ensures the VM is running and holds an in-flight command lease. Stop and
   * shutdown wait for all leases to be released, so the VM is never stopped
   * underneath a running guest command.
   */
  acquireCommand(): Promise<VmInstance> {
    return this.enqueue(async () => {
      this.assertAcceptingOperations();
      this.cancelIdleTimer();
      try {
        const instance = await this.startUnlocked();
        this.inFlightCommands += 1;
        return instance;
      } catch (error) {
        // Preserve idle-stop scheduling when the VM could not pass health
        // after starting or while already running.
        this.scheduleIdleCountdown();
        throw error;
      }
    });
  }

  releaseCommand(): void {
    if (this.inFlightCommands > 0) this.inFlightCommands -= 1;
    if (this.inFlightCommands === 0) {
      for (const resolve of this.commandWaiters.splice(0)) resolve();
      this.scheduleIdleCountdown();
    }
  }

  stop(): Promise<VmInstance> {
    return this.enqueue(() => this.stopUnlocked());
  }

  health(): Promise<VmInstance> {
    return this.enqueue(() => this.reconcileWithTimer());
  }

  reconcile(): Promise<VmInstance> {
    return this.enqueue(() => this.reconcileWithTimer());
  }

  /**
   * Graceful server shutdown: stop admitting commands, wait for any in-flight
   * guest command, and stop the VM so the disk/workspaces persist cleanly.
   */
  shutdown(): Promise<VmInstance | null> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.cancelIdleTimer();
    this.shutdownPromise = this.enqueue(() => this.stopUnlocked());
    return this.shutdownPromise;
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
    this.cancelIdleTimer();
    if (this.inFlightCommands > 0) await this.waitForInFlightCommands();
    this.cancelIdleTimer();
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

  private assertAcceptingOperations(): void {
    if (!this.shuttingDown) return;
    throw new VmError(
      'VM_SHUTTING_DOWN',
      'Spec Lathe is shutting down and cannot accept new VM operations',
    );
  }

  private async waitForInFlightCommands(): Promise<void> {
    while (this.inFlightCommands > 0) {
      await new Promise<void>((resolve) => {
        this.commandWaiters.push(resolve);
      });
    }
  }

  private cancelIdleTimer(): void {
    // Every schedule/cancel/activity change advances the epoch so queued idle
    // stops from an old timer cannot stop the VM after newer activity.
    this.idleGeneration += 1;
    if (this.idleTimer === null) return;
    this.clearTimer(this.idleTimer);
    this.idleTimer = null;
  }

  private canIdleStop(instance: VmInstance | null): boolean {
    if (!instance) return false;
    // `unhealthy` and `error` can still correspond to a physically running
    // guest (for example an SSH health failure after Tart started the VM).
    return (
      instance.status !== 'stopped' &&
      instance.status !== 'stopping' &&
      instance.status !== 'missing'
    );
  }

  private scheduleIdleCountdown(): void {
    if (this.shuttingDown || this.options.config.idleStopMs <= 0) {
      this.cancelIdleTimer();
      return;
    }
    if (this.inFlightCommands > 0) {
      this.cancelIdleTimer();
      return;
    }
    const instance = this.getInstance();
    if (!this.canIdleStop(instance)) {
      this.cancelIdleTimer();
      return;
    }
    this.cancelIdleTimer();
    const generation = this.idleGeneration;
    this.idleTimer = this.setTimer(
      () => this.handleIdleCountdown(generation),
      Math.max(1, this.options.config.idleStopMs),
    );
  }

  private scheduleQuiescencePoll(): void {
    if (this.shuttingDown || this.options.config.idleStopMs <= 0) {
      this.cancelIdleTimer();
      return;
    }
    if (this.inFlightCommands > 0) {
      this.cancelIdleTimer();
      return;
    }
    const instance = this.getInstance();
    if (!this.canIdleStop(instance)) {
      this.cancelIdleTimer();
      return;
    }
    this.cancelIdleTimer();
    const generation = this.idleGeneration;
    const delay = Math.min(this.options.config.idleStopMs, QUIESCENCE_POLL_INTERVAL_MS);
    this.idleTimer = this.setTimer(() => this.handleQuiescencePoll(generation), Math.max(1, delay));
  }

  private handleIdleCountdown(generation: number): void {
    if (generation !== this.idleGeneration) return;
    this.idleTimer = null;
    if (this.shuttingDown || this.options.config.idleStopMs <= 0) return;
    if (this.inFlightCommands > 0) {
      this.scheduleIdleCountdown();
      return;
    }
    const instance = this.getInstance();
    if (!this.canIdleStop(instance)) return;
    if (!this.isQuiescent()) {
      this.scheduleQuiescencePoll();
      return;
    }
    this.requestIdleStop(generation);
  }

  private handleQuiescencePoll(generation: number): void {
    if (generation !== this.idleGeneration) return;
    this.idleTimer = null;
    if (this.shuttingDown || this.options.config.idleStopMs <= 0) return;
    if (this.inFlightCommands > 0) return;
    const instance = this.getInstance();
    if (!this.canIdleStop(instance)) return;
    if (!this.isQuiescent()) {
      this.scheduleQuiescencePoll();
      return;
    }
    // Execution just became quiescent; wait the full idle timeout from here.
    this.scheduleIdleCountdown();
  }

  private requestIdleStop(generation: number): void {
    void this.enqueue(async () => {
      if (generation !== this.idleGeneration) return;
      if (this.shuttingDown || this.options.config.idleStopMs <= 0) return;
      if (this.inFlightCommands > 0) return;
      const current = this.getInstance();
      if (!this.canIdleStop(current)) return;
      if (!this.isQuiescent()) {
        this.scheduleQuiescencePoll();
        return;
      }
      try {
        await this.stopUnlocked();
      } catch {
        // The failed stop state is persisted for inspection; timer callbacks
        // must not become unhandled rejections.
      }
    }).catch(() => undefined);
  }

  private async reconcileWithTimer(): Promise<VmInstance> {
    const instance = await this.reconcileUnlocked();
    if (this.canIdleStop(instance)) this.scheduleIdleCountdown();
    else this.cancelIdleTimer();
    return instance;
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
