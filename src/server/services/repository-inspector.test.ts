import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { CommandResult } from '../vm/command-runner';
import type { VmCommandExecutor } from '../vm/command-executor';
import { formatRepositorySnapshot, SshRepositoryInspector } from './repository-inspector';

const WORKSPACE_ROOT = '/Users/admin/spec-lathe';

const sections: Record<string, string> = {
  branch: 'main',
  status: '## main...origin/main',
  log: 'abc123 Initial commit',
  diff_stat: '',
  file_count: '3',
  files: 'src/app.ts\nsrc/app.test.ts\nREADME.md',
  tests: 'src/app.test.ts',
  readme: '# Test repo',
  manifests: '--- package.json\n{"name":"test"}',
};

function inspectionOutput(command: string): string {
  const markers = [
    ...command.matchAll(/<<<SPEC_LATHE_[a-f0-9]+_([a-z_]+)>>>/g),
  ] as RegExpMatchArray[];
  return markers.map((match) => `${match[0]}\n${sections[match[1]!] ?? ''}`).join('\n');
}

class FakeVmExecutor implements VmCommandExecutor {
  readonly commands: string[] = [];
  respond: (command: string) => CommandResult = (command) => ({
    stdout: inspectionOutput(command),
    stderr: '',
    exitCode: 0,
  });

  async run(command: string): Promise<CommandResult> {
    this.commands.push(command);
    return this.respond(command);
  }
}

describe('SshRepositoryInspector', () => {
  let db: DatabaseConnection;
  let store: Store;
  let vm: FakeVmExecutor;
  let service: SshRepositoryInspector;
  let runId: string;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    vm = new FakeVmExecutor();
    service = new SshRepositoryInspector({
      store,
      vm,
      workspaceRoot: WORKSPACE_ROOT,
    });

    const project = store.createProject({
      id: randomUUID(),
      name: 'Test project',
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
    runId = run.id;
    store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: 'a'.repeat(40),
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${runId}/repo`,
      cloneStatus: 'ready',
    });
  });

  afterEach(() => {
    db.close();
  });

  it('collects a bounded repository snapshot', async () => {
    const result = await service.inspect(runId);

    expect(result.error).toBeNull();
    expect(result.snapshot).toMatchObject({
      runId,
      branch: 'main',
      baseCommit: 'a'.repeat(40),
      fileCount: 3,
      files: ['src/app.ts', 'src/app.test.ts', 'README.md'],
      testFiles: ['src/app.test.ts'],
      readme: '# Test repo',
      manifests: '--- package.json\n{"name":"test"}',
    });
    expect(vm.commands[0]).toContain('git ls-files');
    expect(vm.commands[0]).toContain('git log -n 20');
    expect(vm.commands[0]).toContain('README.md');
    const event = store
      .listEvents(runId)
      .find((candidate) => candidate.type === 'planner.repository.inspected');
    expect(event?.payload).toMatchObject({ branch: 'main', fileCount: 3 });
  });

  it('returns an explicit error when the workspace is not ready', async () => {
    store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: null,
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${runId}/repo`,
      cloneStatus: 'error',
    });

    const result = await service.inspect(runId);

    expect(result.snapshot).toBeNull();
    expect(result.error).toContain('not ready');
    expect(vm.commands).toEqual([]);
  });

  it('rejects a workspace path outside the configured root', async () => {
    store.db
      .prepare('UPDATE run_workspaces SET vm_workspace_path = ? WHERE run_id = ?')
      .run('/tmp/outside/repo', runId);

    const result = await service.inspect(runId);

    expect(result.snapshot).toBeNull();
    expect(result.error).toContain('outside the configured VM workspace root');
    expect(vm.commands).toEqual([]);
  });

  it('records command failures', async () => {
    vm.respond = () => ({
      stdout: '',
      stderr: 'fatal: not a git repository',
      exitCode: 128,
    });

    const result = await service.inspect(runId);

    expect(result.snapshot).toBeNull();
    expect(result.error).toContain('not a git repository');
    expect(
      store
        .listEvents(runId)
        .some((event) => event.type === 'planner.repository.inspection_failed'),
    ).toBe(true);
  });

  it('formats the snapshot for planner context', async () => {
    const result = await service.inspect(runId);
    const formatted = formatRepositorySnapshot(result.snapshot!);

    expect(formatted).toContain('## Repository inspection');
    expect(formatted).toContain('Branch: main');
    expect(formatted).toContain('src/app.test.ts');
    expect(formatted).toContain('--- package.json');
  });
});
