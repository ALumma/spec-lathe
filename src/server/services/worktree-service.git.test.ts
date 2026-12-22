import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan } from '../../shared/plan';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import type { CommandResult } from '../vm/command-runner';
import {
  integrationBranchName,
  integrationWorktreePath,
  taskBranchName,
  taskWorktreePath,
  WorktreeService,
} from './worktree-service';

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

function plan(): Plan {
  return materializePlan(
    {
      summary: 'Build two isolated tasks.',
      designMarkdown: '# Design',
      integrationPolicy: 'auto-merge',
      assumptions: [],
      blockingQuestions: [],
      requirements: [
        {
          id: 'R-1',
          title: 'Persist a project',
          source: 'PRD §1',
          disposition: 'planned',
        },
        {
          id: 'R-2',
          title: 'Verify the flow',
          source: 'PRD §2',
          disposition: 'planned',
        },
      ],
      tasks: [
        {
          id: 'T-1',
          title: 'Implement intake',
          description: 'Persist the project.',
          role: 'worker',
          requirementIds: ['R-1'],
          dependsOn: [],
          acceptanceCriteria: ['The project can be fetched'],
          fileScopes: ['README.md'],
        },
        {
          id: 'T-2',
          title: 'Verify intake',
          description: 'Review the flow.',
          role: 'reviewer',
          requirementIds: ['R-2'],
          dependsOn: ['T-1'],
          acceptanceCriteria: ['The flow is verified'],
          fileScopes: ['README.md'],
        },
      ],
    },
    1,
  );
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('WorktreeService with real git', () => {
  let root: string;
  let workspaceRoot: string;
  let db: DatabaseConnection;
  let store: Store;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'spec-lathe-worktree-'));
    workspaceRoot = join(root, 'vm');
    db = openDatabase(':memory:');
    store = new Store(db);
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  async function createRepoRun() {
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
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: null,
        },
      },
      roster: [],
    });

    const repoPath = join(workspaceRoot, 'runs', run.id, 'repo');
    await mkdir(dirname(repoPath), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repoPath]);
    git(repoPath, ['config', 'user.name', 'Spec Lathe']);
    git(repoPath, ['config', 'user.email', 'spec-lathe@localhost']);
    await writeFile(join(repoPath, 'README.md'), 'base\n');
    git(repoPath, ['add', 'README.md']);
    git(repoPath, ['commit', '-q', '-m', 'base']);
    const baseCommit = git(repoPath, ['rev-parse', 'HEAD']);

    store.upsertRunWorkspace({
      runId: run.id,
      vmInstanceId: null,
      repoUrl: project.repoUrl!,
      baseBranch: project.baseBranch,
      baseCommit,
      vmWorkspacePath: repoPath,
      cloneStatus: 'ready',
    });
    store.savePlan(run.id, plan());
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, plan());

    return { run, repoPath, baseCommit, tasks: store.listRunTasks(run.id) };
  }

  it('creates isolated integration and task worktrees on real branches', async () => {
    const { run, repoPath, baseCommit, tasks } = await createRepoRun();

    const service = new WorktreeService({
      store,
      vm: new LocalVmExecutor(),
      workspaceRoot,
    });
    const integration = await service.ensureIntegrationWorktree(run.id);
    expect(integration).toMatchObject({
      branch: integrationBranchName(run.id),
      path: integrationWorktreePath(workspaceRoot, run.id),
      status: 'ready',
      baseCommit,
    });

    const [firstTask, secondTask] = tasks;
    const first = await service.createTaskWorktree(run.id, firstTask!.id);
    const second = await service.createTaskWorktree(run.id, secondTask!.id);

    expect(first.path).not.toBe(second.path);
    expect(first.branch).not.toBe(second.branch);
    expect(first.branch).toBe(taskBranchName(run.id, firstTask!));
    expect(second.path).toBe(taskWorktreePath(workspaceRoot, run.id, secondTask!));
    expect(git(first.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(first.branch);
    expect(git(second.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(second.branch);
    expect(git(first.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    expect(git(integration.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
      integrationBranchName(run.id),
    );

    const worktreeList = git(repoPath, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).toContain(integration.path);
    expect(worktreeList).toContain(first.path);
    expect(worktreeList).toContain(second.path);

    await writeFile(join(first.path, 'README.md'), 'first task\n');
    git(first.path, ['add', 'README.md']);
    git(first.path, ['commit', '-q', '-m', 'task change']);

    expect(await readFile(join(first.path, 'README.md'), 'utf8')).toBe('first task\n');
    expect(await readFile(join(integration.path, 'README.md'), 'utf8')).toBe('base\n');
    expect(await readFile(join(second.path, 'README.md'), 'utf8')).toBe('base\n');
    expect(git(integration.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    expect(git(first.path, ['rev-parse', 'HEAD'])).not.toBe(baseCommit);

    expect(store.getTask(firstTask!.id)).toMatchObject({
      branch: first.branch,
      worktreePath: first.path,
      baseCommit,
    });
  });

  it('adopts worktrees left behind by an interrupted create', async () => {
    const { run, repoPath, baseCommit, tasks } = await createRepoRun();
    const service = new WorktreeService({
      store,
      vm: new LocalVmExecutor(),
      workspaceRoot,
    });
    const workspace = store.getRunWorkspace(run.id)!;
    const integrationBranch = integrationBranchName(run.id);
    const integrationPath = integrationWorktreePath(workspaceRoot, run.id);
    git(repoPath, ['worktree', 'add', '-b', integrationBranch, integrationPath, baseCommit]);
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationPath,
      baseCommit,
      status: 'creating',
    });

    const integration = await service.ensureIntegrationWorktree(run.id);

    expect(integration).toMatchObject({
      branch: integrationBranch,
      path: integrationPath,
      baseCommit,
      status: 'ready',
    });
    const integrationReady = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.worktree.ready');
    expect(integrationReady?.payload).toMatchObject({ adopted: true, kind: 'integration' });

    const task = tasks[0]!;
    const taskBranch = taskBranchName(run.id, task);
    const taskPath = taskWorktreePath(workspaceRoot, run.id, task);
    await mkdir(dirname(taskPath), { recursive: true });
    git(repoPath, ['worktree', 'add', '-b', taskBranch, taskPath, baseCommit]);
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch: taskBranch,
      path: taskPath,
      baseCommit,
      status: 'creating',
    });

    const adopted = await service.createTaskWorktree(run.id, task.id);

    expect(adopted).toMatchObject({ branch: taskBranch, path: taskPath, status: 'ready' });
    expect(store.getTask(task.id)).toMatchObject({
      branch: taskBranch,
      worktreePath: taskPath,
      baseCommit,
    });
    const taskReady = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.worktree.ready' && event.taskId === task.id);
    expect(taskReady?.payload).toMatchObject({ adopted: true, kind: 'task' });
  });

  it('removes a dirty, unmerged preserved task worktree only through confirmed cleanup', async () => {
    const { run, repoPath, tasks } = await createRepoRun();
    const service = new WorktreeService({
      store,
      vm: new LocalVmExecutor(),
      workspaceRoot,
    });
    await service.ensureIntegrationWorktree(run.id);
    const task = tasks[0]!;
    const worktree = await service.createTaskWorktree(run.id, task.id);
    await writeFile(join(worktree.path, 'README.md'), 'committed task change\n');
    git(worktree.path, ['add', 'README.md']);
    git(worktree.path, ['commit', '-q', '-m', 'unmerged task change']);
    await writeFile(join(worktree.path, 'dirty.txt'), 'uncommitted work\n');
    store.setTaskStatus(task.id, 'failed', 'Agent failed before integration');

    const result = await service.cleanupPreservedTaskWorktree(run.id, task.id, 'confirmation-1');

    expect(result).toEqual({
      branch: worktree.branch,
      path: worktree.path,
      removed: true,
      alreadyRemoved: false,
    });
    expect(store.getRunWorktree(run.id, worktree.branch)?.status).toBe('removed');
    const heads = git(repoPath, ['show-ref', '--heads']);
    expect(heads).not.toContain(`refs/heads/${worktree.branch}`);
    expect(heads).toContain(`refs/heads/${integrationBranchName(run.id)}`);
    expect(git(repoPath, ['worktree', 'list', '--porcelain'])).not.toContain(worktree.path);
    const cleanupEvidence = store
      .listTaskEvidence(task.id)
      .find((entry) => entry.kind === 'worktree_cleanup');
    expect(cleanupEvidence?.payload).toMatchObject({
      branch: worktree.branch,
      path: worktree.path,
      manual: true,
      confirmationId: 'confirmation-1',
    });
    const removalEvent = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.task.worktree_removed');
    expect(removalEvent?.payload).toMatchObject({
      branch: worktree.branch,
      path: worktree.path,
      manual: true,
      confirmationId: 'confirmation-1',
    });

    const repeated = await service.cleanupPreservedTaskWorktree(run.id, task.id, 'confirmation-2');
    expect(repeated).toMatchObject({ removed: false, alreadyRemoved: true });
  });

  it('refuses confirmed cleanup for active or succeeded task worktrees', async () => {
    const { run, tasks } = await createRepoRun();
    const service = new WorktreeService({
      store,
      vm: new LocalVmExecutor(),
      workspaceRoot,
    });
    await service.ensureIntegrationWorktree(run.id);
    const task = tasks[0]!;
    await service.createTaskWorktree(run.id, task.id);

    await expect(
      service.cleanupPreservedTaskWorktree(run.id, task.id, 'confirmation-1'),
    ).rejects.toMatchObject({ code: 'TASK_WORKTREE_ACTIVE' });
    expect(store.getRunWorktree(run.id, taskBranchName(run.id, task))?.status).toBe('ready');

    store.setTaskStatus(task.id, 'succeeded');
    await expect(
      service.cleanupPreservedTaskWorktree(run.id, task.id, 'confirmation-2'),
    ).rejects.toMatchObject({ code: 'TASK_WORKTREE_NOT_ELIGIBLE' });
    expect(store.getRunWorktree(run.id, taskBranchName(run.id, task))?.status).toBe('ready');
  });
});
