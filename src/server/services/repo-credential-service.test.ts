import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { CommandResult } from '../vm/command-runner';
import type { VmCommandExecutor } from '../vm/command-executor';
import { RepoCredentialService } from './repo-credential-service';

class FakeVmExecutor implements VmCommandExecutor {
  readonly calls: { command: string; timeoutMs?: number }[] = [];
  results: CommandResult[] = [];
  defaultResult: CommandResult = { stdout: '', stderr: '', exitCode: 0 };

  async run(command: string, options: { timeoutMs?: number } = {}): Promise<CommandResult> {
    this.calls.push({ command, timeoutMs: options.timeoutMs });
    return this.results.shift() ?? this.defaultResult;
  }
}

function ok(stdout = ''): CommandResult {
  return { stdout, stderr: '', exitCode: 0 };
}

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest spec-lathe:project';

describe('RepoCredentialService', () => {
  let db: DatabaseConnection;
  let store: Store;
  let vm: FakeVmExecutor;
  let service: RepoCredentialService;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    vm = new FakeVmExecutor();
    service = new RepoCredentialService({
      store,
      vm,
      workspaceRoot: '/Users/admin/spec-lathe',
    });
  });

  afterEach(() => {
    db.close();
  });

  function createProject(repoAccess: 'read' | 'write' = 'read') {
    return store.createProject({
      id: 'project-1',
      name: 'Test project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess,
      credentialRef: null,
    });
  }

  it('generates a deploy key inside the VM and stores only metadata', async () => {
    createProject('write');
    vm.results.push(ok(`${PUBLIC_KEY}\n`));

    const credential = await service.generate('project-1');

    expect(credential).toMatchObject({
      projectId: 'project-1',
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      publicKey: PUBLIC_KEY,
      status: 'pending',
    });
    expect(credential.vmKeyPath).toBe(
      '/Users/admin/spec-lathe/.spec-lathe/credentials/project-1/id_ed25519',
    );
    expect(vm.calls[0]?.command).toContain('ssh-keygen -q -t ed25519');
    expect(vm.calls[0]?.command).toContain(credential.vmKeyPath);
    expect(store.getProject('project-1')?.credentialRef).toBe(credential.id);
    expect(store.getRepoCredential('project-1', 'ssh_deploy_key')).toEqual(credential);
  });

  it('is idempotent and preserves a verified status when the key is unchanged', async () => {
    createProject('write');
    vm.results.push(ok(PUBLIC_KEY), ok(PUBLIC_KEY));

    const first = await service.generate('project-1');
    store.updateRepoCredentialStatus(first.id, 'verified');
    const second = await service.generate('project-1');

    expect(second.id).toBe(first.id);
    expect(second.status).toBe('verified');
    expect(second.publicKey).toBe(PUBLIC_KEY);
  });

  it('verifies repository access with git ls-remote over a deploy-key SSH URL', async () => {
    createProject('write');
    vm.results.push(ok(PUBLIC_KEY), ok('abc123\trefs/heads/main\n'));

    const credential = await service.generate('project-1');
    const result = await service.verify('project-1');

    expect(result.verification).toMatchObject({
      ok: true,
      code: 'REPOSITORY_ACCESS_OK',
      branch: 'main',
      remote: 'git@github.com:example/spec-lathe.git',
    });
    expect(result.credential?.status).toBe('verified');
    expect(vm.calls[1]?.command).toContain('GIT_SSH_COMMAND=');
    expect(vm.calls[1]?.command).toContain('git ls-remote --exit-code --heads');
    expect(vm.calls[1]?.command).toContain('git@github.com:example/spec-lathe.git');
    expect(vm.calls[1]?.command).toContain(credential.vmKeyPath);
    expect(vm.calls[1]?.command).toContain(
      '/Users/admin/spec-lathe/.spec-lathe/known_hosts/github',
    );
    expect(vm.calls[1]?.timeoutMs).toBe(60_000);
  });

  it('reports a missing base branch without marking the key invalid', async () => {
    createProject('write');
    vm.results.push(ok(PUBLIC_KEY), { stdout: '', stderr: '', exitCode: 2 });

    await service.generate('project-1');
    const result = await service.verify('project-1');

    expect(result.verification).toMatchObject({
      ok: false,
      code: 'REPOSITORY_BRANCH_NOT_FOUND',
    });
    expect(result.credential?.status).toBe('pending');
  });

  it('marks the credential as failed when access is denied', async () => {
    createProject('write');
    vm.results.push(ok(PUBLIC_KEY), {
      stdout: '',
      stderr: 'Permission denied (publickey).',
      exitCode: 128,
    });

    await service.generate('project-1');
    const result = await service.verify('project-1');

    expect(result.verification).toMatchObject({
      ok: false,
      code: 'REPOSITORY_ACCESS_DENIED',
      message: expect.stringContaining('Permission denied'),
    });
    expect(result.credential?.status).toBe('error');
  });

  it('requires a generated key for write access', async () => {
    createProject('write');

    const result = await service.verify('project-1');

    expect(result.verification).toMatchObject({
      ok: false,
      code: 'REPOSITORY_CREDENTIAL_REQUIRED',
    });
    expect(vm.calls).toEqual([]);
  });

  it('can verify a public read-only remote without a credential', async () => {
    createProject('read');
    vm.results.push(ok('abc123\trefs/heads/main\n'));

    const result = await service.verify('project-1');

    expect(result.credential).toBeNull();
    expect(result.verification).toMatchObject({
      ok: true,
      code: 'REPOSITORY_ACCESS_OK',
      remote: 'https://github.com/example/spec-lathe.git',
    });
    expect(vm.calls[0]?.command).toContain('https://github.com/example/spec-lathe.git');
  });

  it('returns a verification error when the VM command cannot run', async () => {
    createProject('read');
    vm.run = async () => {
      throw new Error('ssh: connect to host failed');
    };

    const result = await service.verify('project-1');

    expect(result.verification).toMatchObject({
      ok: false,
      code: 'REPOSITORY_VERIFY_FAILED',
      message: expect.stringContaining('ssh: connect to host failed'),
    });
  });
});
