import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../persistence/database';
import { Store } from '../persistence/store';
import { clearRegisteredSecrets, redactText } from '../redaction';
import type { VmCommandExecutor } from '../vm/command-executor';
import type { CommandResult } from '../vm/command-runner';
import { loadVmConfig } from '../vm/config';
import type { VmService } from '../vm/service';
import { EnvironmentConfigService, buildEnvironmentPrelude } from './environment-config-service';

function createStore(): Store {
  return new Store(openDatabase(':memory:'));
}

const vmConfig = loadVmConfig({
  SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base',
  SPEC_LATHE_VM_SSH_KEY_PATH: '~/.ssh/spec-lathe',
  SPEC_LATHE_VM_WORKSPACE_ROOT: '/Users/admin/spec-lathe',
})!;

function createVmService() {
  const start = vi.fn(async () => ({ status: 'running' }));
  const stop = vi.fn(async () => ({ status: 'stopped' }));
  const health = vi.fn(async () => ({ status: 'running' }));
  const service = {
    getInstance: vi.fn(() => null),
    start,
    stop,
    health,
  } as unknown as VmService;
  return { service, start, stop, health };
}

class FakeVmExecutor implements VmCommandExecutor {
  readonly calls: { command: string; input?: string }[] = [];
  failure: Error | null = null;
  exitCode = 0;

  async run(
    command: string,
    options: { timeoutMs?: number; input?: string } = {},
  ): Promise<CommandResult> {
    this.calls.push({ command, input: options.input });
    if (this.failure) throw this.failure;
    if (this.exitCode !== 0) {
      return { stdout: '', stderr: 'command failed', exitCode: this.exitCode };
    }
    return {
      stdout: command.includes('SECRET_STORED')
        ? 'SECRET_STORED\n'
        : command.includes('SECRET_MOVED')
          ? 'SECRET_MOVED\n'
          : '',
      stderr: '',
      exitCode: 0,
    };
  }
}

function createActiveRun(store: Store): { runId: string; stop: () => void } {
  const project = store.createProject({
    id: randomUUID(),
    name: 'Environment project',
    prdMarkdown: '# PRD',
    prdHash: 'hash',
    repoUrl: 'https://github.com/example/spec-lathe.git',
    baseBranch: 'main',
    repoAccess: 'read',
    credentialRef: null,
  });
  const run = store.createRunWithAgents({
    id: randomUUID(),
    projectId: project.id,
    config: {},
    roster: [],
  });
  store.startRun(run.id);
  return { runId: run.id, stop: () => store.stopRun(run.id) };
}

describe('EnvironmentConfigService', () => {
  it('reports an unconfigured VM and supports non-secret variables without a VM', async () => {
    const store = createStore();
    const service = new EnvironmentConfigService({ store });

    const initial = service.getState();
    expect(initial.vm).toEqual({ configured: false, config: null, instance: null });
    expect(initial.canEdit).toBe(true);

    const updated = await service.setVariable('API_BASE_URL', 'https://example.test');
    expect(updated.variables).toEqual([
      expect.objectContaining({ name: 'API_BASE_URL', value: 'https://example.test' }),
    ]);

    const deleted = await service.deleteVariable('API_BASE_URL');
    expect(deleted.variables).toEqual([]);
  });

  it('freezes variable and secret edits while an active run exists', async () => {
    const store = createStore();
    const vm = new FakeVmExecutor();
    const vmService = createVmService();
    const service = new EnvironmentConfigService({
      store,
      vm,
      vmService: vmService.service,
      vmConfig,
    });
    await service.setVariable('SAFE_VARIABLE', 'value');
    const active = createActiveRun(store);

    expect(service.getState()).toMatchObject({
      canEdit: false,
      activeRunId: active.runId,
    });
    await expect(service.setVariable('OTHER', 'value')).rejects.toMatchObject({
      code: 'ACTIVE_RUN_CONFIGURATION_FROZEN',
    });
    await expect(service.deleteVariable('SAFE_VARIABLE')).rejects.toMatchObject({
      code: 'ACTIVE_RUN_CONFIGURATION_FROZEN',
    });
    await expect(service.setSecret('DEPLOY_TOKEN', 'secret-value-123')).rejects.toMatchObject({
      code: 'ACTIVE_RUN_CONFIGURATION_FROZEN',
    });

    active.stop();
    expect(service.getState().canEdit).toBe(true);
    expect((await service.setVariable('OTHER', 'value')).variables).toHaveLength(2);
  });

  it('stores secrets in the VM over stdin and persists only metadata', async () => {
    clearRegisteredSecrets();
    const store = createStore();
    const vm = new FakeVmExecutor();
    const vmService = createVmService();
    const service = new EnvironmentConfigService({
      store,
      vm,
      vmService: vmService.service,
      vmConfig,
    });
    const secret = 'deploy-token-secret-value-123';

    const state = await service.setSecret('DEPLOY_TOKEN', secret);

    expect(state.secrets).toEqual([
      expect.objectContaining({
        name: 'DEPLOY_TOKEN',
        vmPath: '/Users/admin/spec-lathe/.spec-lathe/secrets/DEPLOY_TOKEN',
      }),
    ]);
    expect(vm.calls).toHaveLength(1);
    expect(vm.calls[0]?.input).toBe(secret);
    expect(vm.calls[0]?.command).not.toContain(secret);
    expect(vm.calls[0]?.command).toContain('mktemp');
    expect(vm.calls[0]?.command).toContain('chmod 600');
    expect(JSON.stringify(store.listEnvironmentSecrets())).not.toContain(secret);
    expect(redactText(`leaked ${secret}`)).toBe('leaked [redacted]');

    const deleted = await service.deleteSecret('DEPLOY_TOKEN');
    expect(deleted.secrets).toEqual([]);
    const deleteCommands = vm.calls.slice(1).map((call) => call.command);
    expect(deleteCommands[0]).toContain('mv --');
    expect(
      deleteCommands.some(
        (command) =>
          command.includes('rm -f --') &&
          command.includes('/Users/admin/spec-lathe/.spec-lathe/secrets/DEPLOY_TOKEN'),
      ),
    ).toBe(true);
  });

  it('deletes metadata when the VM secret file is already missing', async () => {
    const store = createStore();
    const vmPath = '/Users/admin/spec-lathe/.spec-lathe/secrets/MISSING_TOKEN';
    store.upsertEnvironmentSecret({ name: 'MISSING_TOKEN', vmPath });
    const calls: string[] = [];
    const vm: VmCommandExecutor = {
      async run(command) {
        calls.push(command);
        return command.includes('SECRET_ABSENT')
          ? { stdout: 'SECRET_ABSENT\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 0 };
      },
    };
    const service = new EnvironmentConfigService({
      store,
      vm,
      workspaceRoot: '/Users/admin/spec-lathe',
    });

    const state = await service.deleteSecret('MISSING_TOKEN');

    expect(state.secrets).toEqual([]);
    expect(store.listEnvironmentSecrets()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('[ -e ');
  });

  it('surfaces backup cleanup failure and restores the secret instead of reporting deletion', async () => {
    const store = createStore();
    const vmPath = '/Users/admin/spec-lathe/.spec-lathe/secrets/CLEANUP_TOKEN';
    store.upsertEnvironmentSecret({ name: 'CLEANUP_TOKEN', vmPath });
    const calls: string[] = [];
    const vm: VmCommandExecutor = {
      async run(command) {
        calls.push(command);
        if (command.startsWith('set -e')) {
          return { stdout: 'SECRET_MOVED\n', stderr: '', exitCode: 0 };
        }
        if (command.startsWith('rm -f --')) {
          return { stdout: '', stderr: 'permission denied', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    };
    const service = new EnvironmentConfigService({
      store,
      vm,
      workspaceRoot: '/Users/admin/spec-lathe',
    });

    await expect(service.deleteSecret('CLEANUP_TOKEN')).rejects.toMatchObject({
      code: 'ENVIRONMENT_SECRET_DELETE_FAILED',
    });
    expect(store.listEnvironmentSecrets()).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatch(/^rm -f -- /);
    expect(calls[2]).toMatch(/^mv -- .*\.delete-/);
    expect(calls[2]).toContain(vmPath);
  });

  it('rejects secret storage without a configured VM or when the VM write fails', async () => {
    const store = createStore();
    const unconfigured = new EnvironmentConfigService({ store });
    await expect(unconfigured.setSecret('DEPLOY_TOKEN', 'secret-value-123')).rejects.toMatchObject({
      code: 'VM_NOT_CONFIGURED',
    });

    const vm = new FakeVmExecutor();
    vm.exitCode = 1;
    const service = new EnvironmentConfigService({
      store,
      vm,
      vmService: createVmService().service,
      vmConfig,
    });
    await expect(service.setSecret('DEPLOY_TOKEN', 'secret-value-123')).rejects.toMatchObject({
      code: 'ENVIRONMENT_SECRET_STORAGE_FAILED',
    });
    expect(store.listEnvironmentSecrets()).toEqual([]);
  });

  it('controls VM lifecycle and blocks stopping the VM during an active run', async () => {
    const store = createStore();
    const vmService = createVmService();
    const service = new EnvironmentConfigService({
      store,
      vmService: vmService.service,
      vmConfig,
    });

    expect(service.getState().vm.configured).toBe(true);
    await service.startVm();
    expect(vmService.start).toHaveBeenCalledOnce();
    await service.checkVmHealth();
    expect(vmService.health).toHaveBeenCalledOnce();

    const active = createActiveRun(store);
    await expect(service.stopVm()).rejects.toMatchObject({
      code: 'VM_STOP_BLOCKED_ACTIVE_RUN',
    });
    expect(vmService.stop).not.toHaveBeenCalled();

    active.stop();
    await service.stopVm();
    expect(vmService.stop).toHaveBeenCalledOnce();
  });

  it('rejects VM lifecycle operations when Tart is not configured', async () => {
    const service = new EnvironmentConfigService({ store: createStore() });
    await expect(service.startVm()).rejects.toMatchObject({ code: 'VM_NOT_CONFIGURED' });
    await expect(service.stopVm()).rejects.toMatchObject({ code: 'VM_NOT_CONFIGURED' });
    await expect(service.checkVmHealth()).rejects.toMatchObject({ code: 'VM_NOT_CONFIGURED' });
  });

  it('builds a shell prelude for variables and VM-backed secrets', () => {
    const store = createStore();
    store.upsertEnvironmentVariable({ name: 'API_BASE_URL', value: "https://example.test/it's" });
    store.upsertEnvironmentSecret({
      name: 'DEPLOY_TOKEN',
      vmPath: '/Users/admin/spec-lathe/.spec-lathe/secrets/DEPLOY_TOKEN',
    });

    const prelude = buildEnvironmentPrelude(store);
    expect(prelude).toContain("export API_BASE_URL='https://example.test/it'\\''s'");
    expect(prelude).toContain(
      "DEPLOY_TOKEN=$(cat -- '/Users/admin/spec-lathe/.spec-lathe/secrets/DEPLOY_TOKEN') || { echo 'Spec Lathe secret DEPLOY_TOKEN is missing or unreadable' >&2; exit 1; }",
    );
    expect(prelude).toContain('export DEPLOY_TOKEN');
  });

  it('rejects short secrets and secrets with trailing newlines', async () => {
    const store = createStore();
    const vm = new FakeVmExecutor();
    const service = new EnvironmentConfigService({
      store,
      vm,
      vmService: createVmService().service,
      vmConfig,
    });

    await expect(service.setSecret('SHORT_TOKEN', '1234567')).rejects.toMatchObject({
      code: 'ENVIRONMENT_SECRET_INVALID',
    });
    await expect(service.setSecret('NEWLINE_TOKEN', '12345678\n')).rejects.toMatchObject({
      code: 'ENVIRONMENT_SECRET_INVALID',
    });
    expect(store.listEnvironmentSecrets()).toEqual([]);
    expect(vm.calls).toHaveLength(0);
  });
});
