import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { CommandResult } from '../vm/command-runner';
import type { VmCommandExecutor } from '../vm/command-executor';
import {
  formatRepositorySnapshot,
  plannerRepositoryToolDefinitions,
  SshRepositoryInspector,
} from './repository-inspector';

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
    expect(vm.commands[0]).toContain('git -c core.quotePath=false ls-files');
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

  it('lists tracked files below a requested path through the VM', async () => {
    vm.respond = () => ({
      stdout: 'src/app.ts\nsrc/lib/util.ts\n',
      stderr: '',
      exitCode: 0,
    });

    const result = await service.runTool(runId, 'repo_list', { path: 'src' });

    expect(result).toEqual({ ok: true, output: 'src/app.ts\nsrc/lib/util.ts' });
    const command = vm.commands.at(-1);
    expect(command).toContain("git -c core.quotePath=false ls-files -- 'src'");
    expect(command).toContain('head -n 501');
  });

  it('reads a bounded line range through the VM', async () => {
    vm.respond = () => ({
      stdout: 'TOTAL:1200\nconst a = 1;\nconst b = 2;\n',
      stderr: '',
      exitCode: 0,
    });

    const result = await service.runTool(runId, 'repo_read', {
      path: 'src/app.ts',
      startLine: 10,
      endLine: 900,
    });

    expect(result.ok).toBe(true);
    expect(result.output).toContain('src/app.ts (lines 10-409 of 1200)');
    expect(result.output).toContain('[Line range capped at 400 lines per read.]');
    expect(result.output).toContain('const a = 1;');
    const command = vm.commands.at(-1);
    expect(command).toContain("sed -n '10,409p'");
    expect(command).toContain('head -c 40001');
    expect(command).toContain('realpath -q --');
  });

  it('notes when repo_read content hits the byte cap', async () => {
    vm.respond = () => ({
      stdout: `TOTAL:2\n${'x'.repeat(40_001)}`,
      stderr: '',
      exitCode: 0,
    });

    const result = await service.runTool(runId, 'repo_read', { path: 'big.txt' });

    expect(result.ok).toBe(true);
    expect(result.output).toContain('big.txt (lines 1-2 of 2)');
    expect(result.output).toContain('[Content truncated at 40,000 bytes.]');
    expect(result.output?.length ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(20_020);
  });

  it('rejects path traversal and .git reads before calling the VM', async () => {
    const commandsBefore = vm.commands.length;

    const traversal = await service.runTool(runId, 'repo_read', { path: '../secret.txt' });
    expect(traversal.ok).toBe(false);
    expect(traversal.error).toContain('escapes');

    const gitConfig = await service.runTool(runId, 'repo_read', { path: '.git/config' });
    expect(gitConfig.ok).toBe(false);
    expect(gitConfig.error).toContain('.git');

    const caseVariant = await service.runTool(runId, 'repo_read', { path: '.GIT/config' });
    expect(caseVariant.ok).toBe(false);
    expect(caseVariant.error).toContain('.git');

    expect(vm.commands).toHaveLength(commandsBefore);
  });

  it('rejects unknown tool argument keys and git pathspec magic before calling the VM', async () => {
    const commandsBefore = vm.commands.length;

    const extraKey = await service.runTool(runId, 'repo_read', {
      path: 'src/app.ts',
      extra: true,
    });
    expect(extraKey.ok).toBe(false);

    const pathspecMagic = await service.runTool(runId, 'repo_list', { path: ':(exclude)*' });
    expect(pathspecMagic.ok).toBe(false);
    expect(pathspecMagic.error).toContain('pathspec');

    expect(vm.commands).toHaveLength(commandsBefore);
  });

  it('searches tracked files with fixed-string grep', async () => {
    vm.respond = () => ({
      stdout: 'src/app.ts:3:const needle = 1;\n',
      stderr: '',
      exitCode: 0,
    });

    const result = await service.runTool(runId, 'repo_search', {
      query: 'needle',
      path: 'src',
      maxResults: 10,
    });

    expect(result).toEqual({ ok: true, output: 'src/app.ts:3:const needle = 1;' });
    const command = vm.commands.at(-1);
    expect(command).toContain("git -c core.quotePath=false grep -n -I -F -e 'needle' -- 'src'");
    expect(command).toContain('head -n 11');
  });

  it('reports missing files and unknown tools as tool errors', async () => {
    vm.respond = () => ({
      stdout: 'PATH_NOT_FOUND\n',
      stderr: '',
      exitCode: 4,
    });

    const missing = await service.runTool(runId, 'repo_read', { path: 'missing.ts' });
    expect(missing).toEqual({ ok: false, error: 'PATH_NOT_FOUND' });

    const unknown = await service.runTool(runId, 'repo_delete', { path: 'src/app.ts' });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain('Unknown repository tool');
  });

  it('returns an explicit error when the workspace is not ready for tool calls', async () => {
    store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: null,
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${runId}/repo`,
      cloneStatus: 'pending',
    });

    const result = await service.runTool(runId, 'repo_list', {});

    expect(result.ok).toBe(false);
    expect(result.error).toContain('not ready');
    expect(vm.commands).toEqual([]);
  });

  it('exposes only read-only planner repository tools', () => {
    expect(plannerRepositoryToolDefinitions().map((tool) => tool.function.name)).toEqual([
      'repo_list',
      'repo_read',
      'repo_search',
    ]);
  });
});

class LocalVmExecutor implements VmCommandExecutor {
  async run(command: string, options: { timeoutMs?: number } = {}): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      execFile(
        '/bin/sh',
        ['-lc', command],
        {
          timeout: options.timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout, stderr, exitCode: 0 });
            return;
          }
          if (typeof error.code === 'number') {
            resolve({ stdout, stderr, exitCode: error.code });
            return;
          }
          reject(error);
        },
      );
    });
  }
}

describe('SshRepositoryInspector repository tools with real git', () => {
  let root: string;
  let db: DatabaseConnection;
  let store: Store;
  let service: SshRepositoryInspector;
  let runId: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'spec-lathe-inspector-'));
    const workspaceRoot = join(root, 'vm');
    db = openDatabase(':memory:');
    store = new Store(db);
    service = new SshRepositoryInspector({
      store,
      vm: new LocalVmExecutor(),
      workspaceRoot,
    });

    const project = store.createProject({
      id: randomUUID(),
      name: 'Real git project',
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
    const repoPath = join(workspaceRoot, 'runs', runId, 'repo');
    await mkdir(dirname(repoPath), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repoPath]);
    execFileSync('git', ['config', 'user.name', 'Spec Lathe'], { cwd: repoPath });
    execFileSync('git', ['config', 'user.email', 'spec-lathe@localhost'], { cwd: repoPath });
    await mkdir(join(repoPath, 'src'), { recursive: true });
    await writeFile(join(repoPath, 'src/app.ts'), 'const needle = 42;\nexport { needle };\n');
    await writeFile(join(repoPath, 'src/café.ts'), "export const café = 'ok';\n");
    await writeFile(join(repoPath, 'README.md'), '# Real repo\n');
    await writeFile(join(root, 'secret.txt'), 'outside the workspace\n');
    await symlink(join(root, 'secret.txt'), join(repoPath, 'leak.txt'));
    execFileSync('git', ['add', '-A'], { cwd: repoPath });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repoPath });

    store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoPath,
        encoding: 'utf8',
      }).trim(),
      vmWorkspacePath: repoPath,
      cloneStatus: 'ready',
    });
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('lists files, reads line ranges, and searches tracked files', async () => {
    const listed = await service.runTool(runId, 'repo_list', { path: 'src' });
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain('src/app.ts');
    expect(listed.output).toContain('src/café.ts');
    expect(listed.output).not.toContain('\\303');

    const read = await service.runTool(runId, 'repo_read', {
      path: 'src/app.ts',
      startLine: 1,
      endLine: 1,
    });
    expect(read.ok).toBe(true);
    expect(read.output).toContain('src/app.ts (lines 1-1 of 2)');
    expect(read.output).toContain('const needle = 42;');
    expect(read.output).not.toContain('export { needle };');

    const searched = await service.runTool(runId, 'repo_search', {
      query: 'needle',
      path: 'src',
    });
    expect(searched.ok).toBe(true);
    expect(searched.output).toContain('src/app.ts:1:const needle = 42;');
    expect(searched.output).toContain('src/app.ts:2:export { needle };');

    const unicodeRead = await service.runTool(runId, 'repo_read', { path: 'src/café.ts' });
    expect(unicodeRead.ok).toBe(true);
    expect(unicodeRead.output).toContain("export const café = 'ok';");

    const unicodeSearch = await service.runTool(runId, 'repo_search', { query: 'café' });
    expect(unicodeSearch.ok).toBe(true);
    expect(unicodeSearch.output).toContain('src/café.ts:1:');
  });

  it('blocks traversal and symlink escapes from the workspace', async () => {
    const traversal = await service.runTool(runId, 'repo_read', { path: '../secret.txt' });
    expect(traversal).toMatchObject({ ok: false });
    expect(traversal.error).toContain('escapes');

    const symlinkEscape = await service.runTool(runId, 'repo_read', { path: 'leak.txt' });
    expect(symlinkEscape).toEqual({ ok: false, error: 'PATH_ESCAPE' });

    const missing = await service.runTool(runId, 'repo_read', { path: 'missing.txt' });
    expect(missing).toEqual({ ok: false, error: 'PATH_NOT_FOUND' });
  });
});
