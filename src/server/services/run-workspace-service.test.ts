import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { CommandResult } from '../vm/command-runner';
import type { VmCommandExecutor } from '../vm/command-executor';
import { RunWorkspaceService } from './run-workspace-service';

class FakeVmExecutor implements VmCommandExecutor {
  readonly calls: { command: string; timeoutMs?: number }[] = [];
  results: CommandResult[] = [];

  async run(command: string, options: { timeoutMs?: number } = {}): Promise<CommandResult> {
    this.calls.push({ command, timeoutMs: options.timeoutMs });
    const result = this.results.shift();
    if (!result) throw new Error('No fake VM result queued');
    return result;
  }
}

const BASE_COMMIT = 'a'.repeat(40);
const WORKSPACE_ROOT = '/Users/admin/spec-lathe';

describe('RunWorkspaceService', () => {
  let db: DatabaseConnection;
  let store: Store;
  let vm: FakeVmExecutor;
  let service: RunWorkspaceService;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    vm = new FakeVmExecutor();
    service = new RunWorkspaceService({
      store,
      vm,
      workspaceRoot: WORKSPACE_ROOT,
    });
  });

  afterEach(() => {
    db.close();
  });

  function createProjectAndRun(
    options: {
      repoAccess?: 'read' | 'write';
      credentialRef?: string | null;
    } = {},
  ) {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Test project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: options.repoAccess ?? 'read',
      credentialRef: null,
    });
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: options.credentialRef ?? null,
        },
      },
      roster: [],
    });
    return { project, run };
  }

  it('clones a public repository and records the base commit', async () => {
    const { run } = createProjectAndRun();
    vm.results.push({
      stdout: `${BASE_COMMIT}\n`,
      stderr: 'Cloning into...',
      exitCode: 0,
    });

    const workspace = await service.provision(run.id);

    expect(workspace).toMatchObject({
      runId: run.id,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: BASE_COMMIT,
      cloneStatus: 'ready',
    });
    expect(workspace.vmWorkspacePath).toBe(`${WORKSPACE_ROOT}/runs/${run.id}/repo`);
    expect(vm.calls).toHaveLength(1);
    expect(vm.calls[0]?.timeoutMs).toBe(10 * 60_000);
    expect(vm.calls[0]?.command).toContain('git clone --branch');
    expect(vm.calls[0]?.command).toContain("'main'");
    expect(vm.calls[0]?.command).toContain("config user.name 'Spec Lathe'");
    expect(vm.calls[0]?.command).toContain('https://github.com/example/spec-lathe.git');
    expect(vm.calls[0]?.command).toContain(`${WORKSPACE_ROOT}/runs/${run.id}/repo.tmp-`);

    const eventTypes = store.listEvents(run.id).map((event) => event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining(['run.workspace.started', 'run.workspace.ready']),
    );
  });

  it('uses the deploy key and SSH remote for a verified write project', async () => {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Test project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'write',
      credentialRef: null,
    });
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: credential.id,
        },
      },
      roster: [],
    });
    vm.results.push({ stdout: `${BASE_COMMIT}\n`, stderr: '', exitCode: 0 });

    await service.provision(run.id);

    expect(vm.calls[0]?.command).toContain('GIT_SSH_COMMAND=');
    expect(vm.calls[0]?.command).toContain('git@github.com:example/spec-lathe.git');
    expect(vm.calls[0]?.command).toContain(credential.vmKeyPath);
    expect(vm.calls[0]?.command).toContain(`${WORKSPACE_ROOT}/.spec-lathe/known_hosts/github`);
  });

  it('uses the PAT askpass helper and HTTPS remote for a verified PAT project', async () => {
    const project = store.createProject({
      id: randomUUID(),
      name: 'PAT project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'git@github.com:example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'write',
      credentialRef: null,
    });
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'pat',
      accessLevel: 'write',
      vmKeyPath: `${WORKSPACE_ROOT}/.spec-lathe/credentials/${project.id}/github_token`,
      publicKey: '',
      status: 'verified',
      pullRequestAccess: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: credential.id,
        },
      },
      roster: [],
    });
    vm.results.push({ stdout: `${BASE_COMMIT}\n`, stderr: '', exitCode: 0 });

    await service.provision(run.id);

    const command = vm.calls[0]?.command;
    expect(command).toContain('GIT_ASKPASS=');
    expect(command).toContain('GIT_ASKPASS_REQUIRE=force');
    expect(command).toContain(
      `${WORKSPACE_ROOT}/.spec-lathe/credentials/${project.id}/git-askpass.sh`,
    );
    expect(command).toContain("'https://github.com/example/spec-lathe.git'");
    expect(command).not.toContain('GIT_SSH_COMMAND=');
    expect(command).not.toContain('github_token');
  });

  it('requires a verified credential for a write workspace', async () => {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Test project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'write',
      credentialRef: null,
    });
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'pending',
    });
    store.setProjectCredentialRef(project.id, credential.id);
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: credential.id,
        },
      },
      roster: [],
    });

    await expect(service.provision(run.id)).rejects.toMatchObject({
      code: 'REPOSITORY_CREDENTIAL_REQUIRED',
    });
    expect(vm.calls).toEqual([]);
  });

  it('is idempotent for an already provisioned workspace', async () => {
    const { run } = createProjectAndRun();
    const existing = store.upsertRunWorkspace({
      runId: run.id,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: BASE_COMMIT,
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${run.id}/repo`,
      cloneStatus: 'ready',
    });

    const workspace = await service.provision(run.id);

    expect(workspace.id).toBe(existing.id);
    expect(vm.calls).toEqual([]);
  });

  it('records a failed clone and exposes the failure event', async () => {
    const { run } = createProjectAndRun();
    vm.results.push({
      stdout: '',
      stderr: 'fatal: could not read from remote repository',
      exitCode: 128,
    });

    await expect(service.provision(run.id)).rejects.toMatchObject({
      code: 'RUN_WORKSPACE_CLONE_FAILED',
    });

    expect(store.getRunWorkspace(run.id)).toMatchObject({
      cloneStatus: 'error',
      baseCommit: null,
    });
    const failed = store.listEvents(run.id).find((event) => event.type === 'run.workspace.failed');
    expect(failed?.payload).toMatchObject({
      error: expect.stringContaining('could not read from remote repository'),
    });
  });

  it('rejects an existing destination instead of deleting it', async () => {
    const { run } = createProjectAndRun();
    vm.results.push({ stdout: 'WORKSPACE_EXISTS\n', stderr: '', exitCode: 3 });

    await expect(service.provision(run.id)).rejects.toMatchObject({
      code: 'RUN_WORKSPACE_EXISTS',
    });
    expect(store.getRunWorkspace(run.id)?.cloneStatus).toBe('error');
  });

  it('records a VM failure before rethrowing it', async () => {
    const { run } = createProjectAndRun();
    vm.run = async () => {
      throw new Error('VM unavailable');
    };

    await expect(service.provision(run.id)).rejects.toThrow('VM unavailable');

    expect(store.getRunWorkspace(run.id)?.cloneStatus).toBe('error');
    expect(store.listEvents(run.id).some((event) => event.type === 'run.workspace.failed')).toBe(
      true,
    );
  });

  it('rejects a clone that returned no valid base commit', async () => {
    const { run } = createProjectAndRun();
    vm.results.push({ stdout: 'not-a-commit\n', stderr: '', exitCode: 0 });

    await expect(service.provision(run.id)).rejects.toMatchObject({
      code: 'RUN_WORKSPACE_CLONE_FAILED',
    });
  });
});
