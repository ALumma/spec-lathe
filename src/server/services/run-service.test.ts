import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import { RunService } from './run-service';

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
