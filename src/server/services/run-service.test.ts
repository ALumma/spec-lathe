import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RunWorkspace } from '../../shared/types';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import { RunService } from './run-service';
import type { RunWorkspaceProvisioner } from './run-workspace-service';

function templateMarkdown(options: {
  key: string;
  name: string;
  role: string;
  locked?: boolean;
}): string {
  return `---
key: ${options.key}
name: ${options.name}
role: ${options.role}
description: Test template
locked: ${options.locked ?? false}
tools:
  - shell
permissions:
  - workspace.read
maxTurns: 30
---

You are the ${options.name} in a test run.
`;
}

class FakeProvisioner implements RunWorkspaceProvisioner {
  readonly provisioned: string[] = [];
  failure: Error | null = null;

  async provision(runId: string): Promise<RunWorkspace> {
    if (this.failure) throw this.failure;
    this.provisioned.push(runId);
    return {
      id: 'workspace-1',
      runId,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: 'a'.repeat(40),
      vmWorkspacePath: `/Users/admin/spec-lathe/runs/${runId}/repo`,
      cloneStatus: 'ready',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    };
  }
}

describe('RunService repository credential gate', () => {
  let agentsDir: string;
  let db: DatabaseConnection;
  let store: Store;
  let service: RunService;

  beforeAll(async () => {
    agentsDir = await mkdtemp(join(tmpdir(), 'spec-lathe-run-service-'));
    await Promise.all([
      writeFile(
        join(agentsDir, 'planner.md'),
        templateMarkdown({ key: 'planner', name: 'Planner', role: 'planner', locked: true }),
      ),
      writeFile(
        join(agentsDir, 'worker.md'),
        templateMarkdown({ key: 'worker', name: 'Worker', role: 'worker' }),
      ),
      writeFile(
        join(agentsDir, 'reviewer.md'),
        templateMarkdown({ key: 'reviewer', name: 'Reviewer', role: 'reviewer' }),
      ),
    ]);
  });

  afterAll(async () => {
    await rm(agentsDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    service = new RunService(store, agentsDir);
  });

  afterEach(() => {
    db.close();
  });

  function createWriteProject() {
    return service.createProject({
      name: 'Write project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'write',
    });
  }

  it('provisions a workspace before starting a run', async () => {
    const provisioner = new FakeProvisioner();
    const withWorkspace = new RunService(store, agentsDir, 8, provisioner);
    const project = withWorkspace.createProject({
      name: 'Read project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await withWorkspace.createRun(project.id, { worker: 1, reviewer: 1 });

    const run = await withWorkspace.startRun(created.run.id);

    expect(provisioner.provisioned).toEqual([created.run.id]);
    expect(run.status).toBe('planning');
    const started = store.listEvents(created.run.id).find((event) => event.type === 'run.started');
    expect(started?.payload).toMatchObject({
      workspacePath: `/Users/admin/spec-lathe/runs/${created.run.id}/repo`,
      baseCommit: 'a'.repeat(40),
    });
  });

  it('leaves the run in draft when workspace provisioning fails', async () => {
    const provisioner = new FakeProvisioner();
    provisioner.failure = new Error('clone failed');
    const withWorkspace = new RunService(store, agentsDir, 8, provisioner);
    const project = withWorkspace.createProject({
      name: 'Read project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await withWorkspace.createRun(project.id, { worker: 1, reviewer: 1 });

    await expect(withWorkspace.startRun(created.run.id)).rejects.toThrow('clone failed');

    expect(store.getRun(created.run.id)?.status).toBe('draft');
    expect(store.listEvents(created.run.id).some((event) => event.type === 'run.started')).toBe(
      false,
    );
  });

  it('blocks a write-access run until the credential is verified', async () => {
    const project = createWriteProject();

    await expect(service.createRun(project.id, { worker: 1, reviewer: 1 })).rejects.toMatchObject({
      code: 'REPOSITORY_CREDENTIAL_REQUIRED',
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

    await expect(service.createRun(project.id, { worker: 1, reviewer: 1 })).rejects.toMatchObject({
      code: 'REPOSITORY_CREDENTIAL_REQUIRED',
    });
  });

  it('updates repository settings and invalidates an existing credential', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    const result = service.updateRepository(project.id, {
      repoUrl: 'https://github.com/example/other-repo.git',
      baseBranch: 'release/v1',
      repoAccess: 'read',
    });

    expect(result.project).toMatchObject({
      repoUrl: 'https://github.com/example/other-repo.git',
      baseBranch: 'release/v1',
      repoAccess: 'read',
    });
    expect(result.credential?.status).toBe('pending');
  });

  it('does not invalidate a credential when repository settings are unchanged', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    const result = service.updateRepository(project.id, {
      repoUrl: project.repoUrl ?? undefined,
      baseBranch: project.baseBranch,
      repoAccess: project.repoAccess,
    });

    expect(result.credential?.status).toBe('verified');
  });

  it('blocks repository edits while a run is active', async () => {
    const project = service.createProject({
      name: 'Read project',
      prdMarkdown: '# PRD',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
    });
    const created = await service.createRun(project.id, { worker: 1, reviewer: 1 });
    await service.startRun(created.run.id);

    try {
      service.updateRepository(project.id, { baseBranch: 'release/v1' });
      expect.fail('Expected repository update to be rejected');
    } catch (error) {
      expect(error).toMatchObject({ code: 'PROJECT_RUN_ACTIVE' });
    }
  });

  it('snapshots a verified write credential into the run', async () => {
    const project = createWriteProject();
    const credential = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'ssh_deploy_key',
      accessLevel: 'write',
      vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/id_ed25519',
      publicKey: 'ssh-ed25519 AAAATest',
      status: 'verified',
    });
    store.setProjectCredentialRef(project.id, credential.id);

    const result = await service.createRun(project.id, { worker: 1, reviewer: 1 });

    expect(result.run.repository).toEqual({
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'write',
      credentialRef: credential.id,
    });
  });
});
