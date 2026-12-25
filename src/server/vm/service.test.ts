import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { CommandResult } from './command-runner';
import type { VmConfig } from './config';
import type { RemoteExecutor } from './ssh';
import type { TartVmInfo, VmProvider } from './tart';
import { VmService, type VmServiceOptions } from './service';

class FakeProvider implements VmProvider {
  vms: TartVmInfo[] = [];
  ipAddress = '192.168.64.4';
  startCalls: string[] = [];
  stopCalls: string[] = [];
  ipCalls: { name: string; waitSeconds: number }[] = [];
  failList: Error | null = null;
  failStart: Error | null = null;
  failStop: Error | null = null;
  failIp: Error | null = null;

  async list(): Promise<TartVmInfo[]> {
    if (this.failList) throw this.failList;
    return this.vms;
  }

  async start(name: string): Promise<void> {
    if (this.failStart) throw this.failStart;
    this.startCalls.push(name);
    this.vms = [{ name, source: 'local', running: true, state: 'Running' }];
  }

  async stop(name: string): Promise<void> {
    if (this.failStop) throw this.failStop;
    this.stopCalls.push(name);
    this.vms = [{ name, source: 'local', running: false, state: 'Stopped' }];
  }

  async ip(name: string, waitSeconds: number): Promise<string> {
    if (this.failIp) throw this.failIp;
    this.ipCalls.push({ name, waitSeconds });
    return this.ipAddress;
  }
}

class FakeSsh implements RemoteExecutor {
  readonly calls: { host: string; command: string }[] = [];
  results: CommandResult[] = [];
  defaultResult: CommandResult = { stdout: '', stderr: '', exitCode: 0 };

  async run(host: string, command: string): Promise<CommandResult> {
    this.calls.push({ host, command });
    return this.results.shift() ?? this.defaultResult;
  }
}

class FakeTimers {
  private nextId = 1;
  readonly scheduled = new Map<number, { callback: () => void; delayMs: number }>();

  setTimer = (callback: () => void, delayMs: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.scheduled.set(id, { callback, delayMs });
    return id;
  };

  clearTimer = (handle: unknown): void => {
    this.scheduled.delete(handle as number);
  };

  nextDelay(): number | undefined {
    return this.scheduled.values().next().value?.delayMs;
  }

  async fireNext(): Promise<void> {
    const entry = this.scheduled.entries().next().value as
      [number, { callback: () => void; delayMs: number }] | undefined;
    if (!entry) throw new Error('No timer scheduled');
    this.scheduled.delete(entry[0]);
    entry[1].callback();
    await flushAsync();
  }
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function createActiveRun(store: Store): { runId: string; stop: () => void } {
  const project = store.createProject({
    id: 'project-vm-idle',
    name: 'VM idle project',
    prdMarkdown: '# PRD',
    prdHash: 'hash',
    repoUrl: 'https://github.com/example/spec-lathe.git',
    baseBranch: 'main',
    repoAccess: 'read',
    credentialRef: null,
  });
  const run = store.createRunWithAgents({
    id: 'run-vm-idle',
    projectId: project.id,
    config: {},
    roster: [],
  });
  store.startRun(run.id);
  return { runId: run.id, stop: () => store.stopRun(run.id) };
}

function vmConfig(overrides: Partial<VmConfig> = {}): VmConfig {
  return {
    provider: 'tart',
    tartBin: 'tart',
    vmName: 'spec-lathe-base',
    sshUser: 'admin',
    sshKeyPath: '/keys/spec-lathe',
    sshPort: 22,
    sshKnownHostsPath: null,
    workspaceRoot: '/Users/admin/spec-lathe',
    ipWaitSeconds: 30,
    sshConnectTimeoutSeconds: 10,
    commandTimeoutMs: 5_000,
    healthCommand: 'true',
    healthAttempts: 3,
    healthIntervalMs: 0,
    idleStopMs: 0,
    ...overrides,
  };
}

describe('VmService', () => {
  let db: DatabaseConnection;
  let store: Store;
  let provider: FakeProvider;
  let ssh: FakeSsh;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    provider = new FakeProvider();
    ssh = new FakeSsh();
  });

  afterEach(() => {
    db.close();
  });

  function service(
    overrides: Partial<VmConfig> = {},
    options: Pick<Partial<VmServiceOptions>, 'setTimer' | 'clearTimer' | 'isQuiescent'> = {},
  ): VmService {
    return new VmService({
      config: vmConfig(overrides),
      store,
      provider,
      ssh,
      sleep: async () => undefined,
      now: () => '2026-12-08T00:00:00.000Z',
      ...options,
    });
  }

  it('upserts one record per provider and VM', () => {
    const first = store.upsertVmInstance({
      provider: 'tart',
      vmName: 'spec-lathe-base',
      status: 'unknown',
      ipAddress: null,
      sshUser: 'admin',
      workspaceRoot: '/Users/admin/spec-lathe',
      healthState: 'unknown',
      lastStartedAt: null,
      lastStoppedAt: null,
      error: null,
    });
    const second = store.upsertVmInstance({
      provider: 'tart',
      vmName: 'spec-lathe-base',
      status: 'running',
      ipAddress: '192.168.64.4',
      sshUser: 'admin',
      workspaceRoot: '/Users/admin/spec-lathe',
      healthState: 'ok',
      lastStartedAt: '2026-12-08T00:00:00.000Z',
      lastStoppedAt: null,
      error: null,
    });

    expect(second.id).toBe(first.id);
    expect(store.listVmInstances()).toEqual([second]);
  });

  it('starts a stopped VM, waits for its IP, and records health', async () => {
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    ssh.results = [
      { stdout: '', stderr: 'not ready', exitCode: 1 },
      { stdout: 'Darwin\n', stderr: '', exitCode: 0 },
    ];

    const instance = await service().start();

    expect(provider.startCalls).toEqual(['spec-lathe-base']);
    expect(provider.ipCalls).toEqual([{ name: 'spec-lathe-base', waitSeconds: 30 }]);
    expect(ssh.calls).toEqual([
      { host: '192.168.64.4', command: 'true' },
      { host: '192.168.64.4', command: 'true' },
    ]);
    expect(instance).toMatchObject({
      status: 'running',
      ipAddress: '192.168.64.4',
      healthState: 'ok',
      sshUser: 'admin',
      workspaceRoot: '/Users/admin/spec-lathe',
      lastStartedAt: '2026-12-08T00:00:00.000Z',
      error: null,
    });
  });

  it('does not start an already running VM and preserves its start time', async () => {
    store.upsertVmInstance({
      provider: 'tart',
      vmName: 'spec-lathe-base',
      status: 'running',
      ipAddress: '192.168.64.4',
      sshUser: 'admin',
      workspaceRoot: '/Users/admin/spec-lathe',
      healthState: 'ok',
      lastStartedAt: '2026-12-07T12:00:00.000Z',
      lastStoppedAt: null,
      error: null,
    });
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: true, state: 'Running' }];

    const instance = await service().start();

    expect(provider.startCalls).toEqual([]);
    expect(instance.lastStartedAt).toBe('2026-12-07T12:00:00.000Z');
    expect(instance.status).toBe('running');
  });

  it('does not try to start a VM that Tart does not list', async () => {
    await expect(service().start()).rejects.toMatchObject({ code: 'VM_NOT_FOUND' });

    expect(provider.startCalls).toEqual([]);
    expect(store.getVmInstance('tart', 'spec-lathe-base')).toMatchObject({
      status: 'missing',
      healthState: 'missing',
      error: expect.stringContaining('was not found'),
    });
  });

  it('records an unhealthy VM when the health check never succeeds', async () => {
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    ssh.defaultResult = { stdout: '', stderr: 'connection refused', exitCode: 255 };

    await expect(service().start()).rejects.toMatchObject({ code: 'VM_UNHEALTHY' });

    expect(store.getVmInstance('tart', 'spec-lathe-base')).toMatchObject({
      status: 'unhealthy',
      ipAddress: '192.168.64.4',
      healthState: 'failed',
      error: expect.stringContaining('connection refused'),
    });
  });

  it('stops a running VM, clears the IP, and records the stop time', async () => {
    store.upsertVmInstance({
      provider: 'tart',
      vmName: 'spec-lathe-base',
      status: 'running',
      ipAddress: '192.168.64.4',
      sshUser: 'admin',
      workspaceRoot: '/Users/admin/spec-lathe',
      healthState: 'ok',
      lastStartedAt: '2026-12-07T12:00:00.000Z',
      lastStoppedAt: null,
      error: null,
    });
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: true, state: 'Running' }];

    const instance = await service().stop();

    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
    expect(instance).toMatchObject({
      status: 'stopped',
      ipAddress: null,
      healthState: 'stopped',
      lastStartedAt: '2026-12-07T12:00:00.000Z',
      lastStoppedAt: '2026-12-08T00:00:00.000Z',
      error: null,
    });
  });

  it('does not stop a VM that is already stopped', async () => {
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];

    const instance = await service().stop();

    expect(provider.stopCalls).toEqual([]);
    expect(instance.status).toBe('stopped');
  });

  it('reconciles a running and healthy VM', async () => {
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: true, state: 'Running' }];

    const instance = await service().reconcile();

    expect(instance).toMatchObject({
      status: 'running',
      ipAddress: '192.168.64.4',
      healthState: 'ok',
      error: null,
    });
  });

  it('reconciles a stopped VM without starting it', async () => {
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];

    const instance = await service().reconcile();

    expect(provider.startCalls).toEqual([]);
    expect(instance).toMatchObject({
      status: 'stopped',
      ipAddress: null,
      healthState: 'stopped',
      error: null,
    });
  });

  it('records a missing VM during reconciliation', async () => {
    const instance = await service().reconcile();

    expect(instance).toMatchObject({
      status: 'missing',
      healthState: 'missing',
      error: expect.stringContaining('was not found'),
    });
  });

  it('records an unhealthy VM during reconciliation', async () => {
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: true, state: 'Running' }];
    ssh.defaultResult = { stdout: '', stderr: 'ssh: connect refused', exitCode: 255 };

    const instance = await service().reconcile();

    expect(instance).toMatchObject({
      status: 'unhealthy',
      ipAddress: '192.168.64.4',
      healthState: 'failed',
      error: expect.stringContaining('connect refused'),
    });
  });

  it('records a reconciliation error when Tart cannot be queried', async () => {
    provider.failList = new Error('tart: command not found');

    const instance = await service().reconcile();

    expect(instance).toMatchObject({
      status: 'error',
      healthState: 'failed',
      error: expect.stringContaining('tart: command not found'),
    });
  });

  it('stops a running VM after the configured idle timeout', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    const vm = service(
      { idleStopMs: 1_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );

    await vm.start();
    expect(timers.scheduled.size).toBe(1);
    expect(timers.nextDelay()).toBe(1_000);
    expect(provider.stopCalls).toEqual([]);

    await timers.fireNext();

    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('stopped');
    expect(timers.scheduled.size).toBe(0);
  });

  it('does not schedule idle stop when the idle timeout is disabled', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    const vm = service(
      { idleStopMs: 0 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );

    await vm.start();

    expect(timers.scheduled.size).toBe(0);
    expect(provider.stopCalls).toEqual([]);
    await vm.shutdown();
  });

  it('schedules idle stop for a VM reconciled as running at startup', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: true, state: 'Running' }];
    const vm = service(
      { idleStopMs: 2_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );

    await vm.reconcile();

    expect(timers.scheduled.size).toBe(1);
    expect(timers.nextDelay()).toBe(2_000);
  });

  it('waits for execution to become quiescent before stopping an idle VM', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    const vm = service(
      { idleStopMs: 60_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );
    const active = createActiveRun(store);
    await vm.start();
    expect(timers.nextDelay()).toBe(60_000);

    await timers.fireNext();
    expect(provider.stopCalls).toEqual([]);
    expect(timers.nextDelay()).toBe(30_000);

    active.stop();
    await timers.fireNext();
    expect(provider.stopCalls).toEqual([]);
    expect(timers.nextDelay()).toBe(60_000);

    await timers.fireNext();
    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('stopped');
  });

  it('waits for in-flight command leases before stopping or shutting down', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    const vm = service(
      { idleStopMs: 1_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );

    const running = await vm.acquireCommand();
    expect(running.status).toBe('running');
    expect(timers.scheduled.size).toBe(0);

    const stopPromise = vm.stop();
    await flushAsync();
    expect(provider.stopCalls).toEqual([]);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('running');

    vm.releaseCommand();
    await stopPromise;
    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('stopped');
    expect(timers.scheduled.size).toBe(0);
  });

  it('stops the VM on shutdown, waits for commands, clears timers, and rejects new work', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    const vm = service(
      { idleStopMs: 1_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );
    await vm.start();
    await vm.acquireCommand();

    const shutdownPromise = vm.shutdown();
    await flushAsync();
    expect(provider.stopCalls).toEqual([]);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('running');

    vm.releaseCommand();
    await shutdownPromise;
    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('stopped');
    expect(timers.scheduled.size).toBe(0);

    await expect(vm.start()).rejects.toMatchObject({ code: 'VM_SHUTTING_DOWN' });
    await expect(vm.acquireCommand()).rejects.toMatchObject({ code: 'VM_SHUTTING_DOWN' });
  });

  it('does not let a stale idle timer stop the VM after a deferred health check', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    const vm = service(
      { idleStopMs: 1_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );
    await vm.start();
    expect(timers.scheduled.size).toBe(1);

    let releaseHealth!: () => void;
    let healthStarted!: () => void;
    const healthGate = new Promise<void>((resolve) => {
      releaseHealth = resolve;
    });
    const healthStartedPromise = new Promise<void>((resolve) => {
      healthStarted = resolve;
    });
    ssh.run = async () => {
      healthStarted();
      await healthGate;
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const healthPromise = vm.health();
    await healthStartedPromise;
    await timers.fireNext();
    expect(provider.stopCalls).toEqual([]);

    releaseHealth();
    await healthPromise;
    await flushAsync();

    expect(provider.stopCalls).toEqual([]);
    expect(timers.scheduled.size).toBe(1);
    expect(timers.nextDelay()).toBe(1_000);

    await timers.fireNext();
    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
  });

  it('does not let a stale idle timer stop the VM after a deferred explicit start', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    const vm = service(
      { idleStopMs: 1_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );
    await vm.start();
    expect(timers.scheduled.size).toBe(1);

    let releaseStart!: () => void;
    let startStarted!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const startStartedPromise = new Promise<void>((resolve) => {
      startStarted = resolve;
    });
    ssh.run = async () => {
      startStarted();
      await startGate;
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const startPromise = vm.start();
    await startStartedPromise;
    await timers.fireNext();
    expect(provider.stopCalls).toEqual([]);

    releaseStart();
    await startPromise;
    await flushAsync();

    expect(provider.stopCalls).toEqual([]);
    expect(timers.scheduled.size).toBe(1);
    expect(timers.nextDelay()).toBe(1_000);

    await timers.fireNext();
    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
  });

  it('keeps idle-stop scheduling alive when a running VM is unhealthy', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: true, state: 'Running' }];
    ssh.defaultResult = { stdout: '', stderr: 'connection refused', exitCode: 255 };
    const vm = service(
      { idleStopMs: 1_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );

    const instance = await vm.reconcile();

    expect(instance.status).toBe('unhealthy');
    expect(timers.scheduled.size).toBe(1);
    expect(timers.nextDelay()).toBe(1_000);

    await timers.fireNext();
    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('stopped');
  });

  it('schedules idle stop when command acquisition fails health after the VM started', async () => {
    const timers = new FakeTimers();
    provider.vms = [{ name: 'spec-lathe-base', source: 'local', running: false, state: 'Stopped' }];
    ssh.defaultResult = { stdout: '', stderr: 'connection refused', exitCode: 255 };
    const vm = service(
      { idleStopMs: 1_000 },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );

    await expect(vm.acquireCommand()).rejects.toMatchObject({ code: 'VM_UNHEALTHY' });
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('unhealthy');
    expect(timers.scheduled.size).toBe(1);

    await timers.fireNext();
    expect(provider.stopCalls).toEqual(['spec-lathe-base']);
    expect(store.getVmInstance('tart', 'spec-lathe-base')?.status).toBe('stopped');
  });
});
