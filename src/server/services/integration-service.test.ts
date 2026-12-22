import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan, type PlanContent } from '../../shared/plan';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import type { CommandResult } from '../vm/command-runner';
import { IntegrationService } from './integration-service';
import { integrationBranchName, taskBranchName, WorktreeService } from './worktree-service';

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

function plan(tasks: PlanContent['tasks']): Plan {
  return materializePlan(
    {
      summary: 'Integration test plan',
      designMarkdown: '# Design',
      integrationPolicy: 'auto-merge',
      assumptions: [],
      blockingQuestions: [],
      requirements: [
        { id: 'R-1', title: 'First requirement', source: 'PRD §1', disposition: 'planned' },
      ],
      tasks,
    },
    1,
  );
}

function task(id: string, dependsOn: string[] = []): PlanContent['tasks'][number] {
  return {
    id,
    title: `Task ${id}`,
    description: `Implement ${id}.`,
    role: 'worker',
    requirementIds: ['R-1'],
    dependsOn,
    acceptanceCriteria: [`${id} complete`],
    fileScopes: [`${id.toLowerCase()}.txt`],
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('IntegrationService with real git', () => {
  let root: string;
  let workspaceRoot: string;
  let db: DatabaseConnection;
  let store: Store;
  let vm: LocalVmExecutor;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'spec-lathe-integration-'));
    workspaceRoot = join(root, 'vm');
    db = openDatabase(':memory:');
    store = new Store(db);
    vm = new LocalVmExecutor();
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  async function createFixture(tasks: PlanContent['tasks']) {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Integration project',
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
    const content = plan(tasks);
    store.savePlan(run.id, content);
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, content);

    const worktrees = new WorktreeService({ store, vm, workspaceRoot });
    await worktrees.ensureIntegrationWorktree(run.id);
    const integration = new IntegrationService({
      store,
      vm,
      worktreeCleaner: worktrees,
    });
    const byPlanId = new Map(store.listRunTasks(run.id).map((entry) => [entry.planTaskId, entry]));
    return { run, worktrees, integration, byPlanId, baseCommit, repoPath };
  }

  async function commitFile(worktreePath: string, file: string, content: string, message: string) {
    await writeFile(join(worktreePath, file), content);
    git(worktreePath, ['add', file]);
    git(worktreePath, ['commit', '-q', '-m', message]);
  }

  it('merges task branches in order, makes upstream changes visible, and is idempotent', async () => {
    const { run, worktrees, integration, byPlanId, repoPath } = await createFixture([
      task('T-1'),
      task('T-2', ['T-1']),
    ]);
    const first = byPlanId.get('T-1')!;
    const second = byPlanId.get('T-2')!;
    const firstWorktree = await worktrees.createTaskWorktree(run.id, first.id);
    await commitFile(firstWorktree.path, 'a.txt', 'first\n', 'Add a');
    store.setTaskStatus(first.id, 'succeeded');

    const firstResult = await integration.integrateTask(run.id, first.id);

    expect(firstResult.merged).toBe(true);
    expect(firstResult.alreadyIntegrated).toBe(false);
    const integrationWorktree = store.getRunWorktree(run.id, firstResult.integrationBranch)!;
    expect(git(integrationWorktree.path, ['rev-parse', 'HEAD'])).toBe(firstResult.mergeCommit);
    expect(await readFile(join(integrationWorktree.path, 'a.txt'), 'utf8')).toBe('first\n');

    const firstBranch = taskBranchName(run.id, first);
    expect(store.getRunWorktree(run.id, firstBranch)?.status).toBe('removed');
    await expect(access(firstWorktree.path)).rejects.toThrow();
    expect(git(repoPath, ['branch', '--list', firstBranch])).toBe('');
    expect(store.listTaskEvidence(first.id).map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['merge', 'worktree_cleanup']),
    );
    const integratedEvent = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.task.integrated' && event.taskId === first.id);
    const cleanupEvent = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.task.worktree_removed' && event.taskId === first.id);
    expect(cleanupEvent?.seq).toBeGreaterThan(integratedEvent!.seq);
    expect(cleanupEvent?.payload).toMatchObject({
      branch: firstBranch,
      mergeCommit: firstResult.mergeCommit,
    });

    const repeated = await integration.integrateTask(run.id, first.id);
    expect(repeated).toMatchObject({
      merged: false,
      alreadyIntegrated: true,
      mergeCommit: firstResult.mergeCommit,
    });
    expect(store.listTaskEvidence(first.id).some((entry) => entry.kind === 'merge')).toBe(true);
    expect(
      store
        .listEvents(run.id)
        .filter((event) => event.type === 'run.task.integrated' && event.taskId === first.id),
    ).toHaveLength(2);

    const secondWorktree = await worktrees.createTaskWorktree(run.id, second.id);
    expect(secondWorktree.baseCommit).toBe(firstResult.mergeCommit);
    expect(await readFile(join(secondWorktree.path, 'a.txt'), 'utf8')).toBe('first\n');
    await commitFile(secondWorktree.path, 'b.txt', 'second\n', 'Add b');
    store.setTaskStatus(second.id, 'succeeded');
    const secondResult = await integration.integrateTask(run.id, second.id);
    expect(secondResult.merged).toBe(true);
    expect(await readFile(join(integrationWorktree.path, 'b.txt'), 'utf8')).toBe('second\n');
  });

  it('serializes concurrent task integrations', async () => {
    const { run, worktrees, integration, byPlanId } = await createFixture([
      task('T-1'),
      task('T-2'),
    ]);
    const first = byPlanId.get('T-1')!;
    const second = byPlanId.get('T-2')!;
    const firstWorktree = await worktrees.createTaskWorktree(run.id, first.id);
    const secondWorktree = await worktrees.createTaskWorktree(run.id, second.id);
    await commitFile(firstWorktree.path, 'a.txt', 'first\n', 'Add a');
    await commitFile(secondWorktree.path, 'b.txt', 'second\n', 'Add b');
    store.setTaskStatus(first.id, 'succeeded');
    store.setTaskStatus(second.id, 'succeeded');

    const [firstResult, secondResult] = await Promise.all([
      integration.integrateTask(run.id, first.id),
      integration.integrateTask(run.id, second.id),
    ]);

    expect(firstResult.merged).toBe(true);
    expect(secondResult.merged).toBe(true);
    expect(firstResult.mergeCommit).not.toBe(secondResult.mergeCommit);
    const integrationWorktree = store.getRunWorktree(run.id, firstResult.integrationBranch)!;
    expect(await readFile(join(integrationWorktree.path, 'a.txt'), 'utf8')).toBe('first\n');
    expect(await readFile(join(integrationWorktree.path, 'b.txt'), 'utf8')).toBe('second\n');
  });

  it('rejects a dirty task worktree without touching integration', async () => {
    const { run, worktrees, integration, byPlanId } = await createFixture([task('T-1')]);
    const first = byPlanId.get('T-1')!;
    const worktree = await worktrees.createTaskWorktree(run.id, first.id);
    await writeFile(join(worktree.path, 'a.txt'), 'uncommitted\n');
    store.setTaskStatus(first.id, 'succeeded');
    const integrationWorktree = store.getRunWorktree(run.id, integrationBranchName(run.id))!;
    const before = git(integrationWorktree.path, ['rev-parse', 'HEAD']);

    await expect(integration.integrateTask(run.id, first.id)).rejects.toMatchObject({
      code: 'TASK_WORKTREE_DIRTY',
    });
    expect(git(integrationWorktree.path, ['rev-parse', 'HEAD'])).toBe(before);
  });

  it('aborts on merge conflict, preserves the task branch, and leaves integration clean', async () => {
    const { run, worktrees, integration, byPlanId } = await createFixture([
      task('T-1'),
      task('T-2'),
    ]);
    const first = byPlanId.get('T-1')!;
    const second = byPlanId.get('T-2')!;
    const firstWorktree = await worktrees.createTaskWorktree(run.id, first.id);
    const secondWorktree = await worktrees.createTaskWorktree(run.id, second.id);
    await commitFile(firstWorktree.path, 'README.md', 'from first\n', 'First change');
    await commitFile(secondWorktree.path, 'README.md', 'from second\n', 'Second change');
    store.setTaskStatus(first.id, 'succeeded');
    store.setTaskStatus(second.id, 'succeeded');

    const firstResult = await integration.integrateTask(run.id, first.id);
    const taskBranchCommit = git(secondWorktree.path, ['rev-parse', 'HEAD']);

    await expect(integration.integrateTask(run.id, second.id)).rejects.toMatchObject({
      code: 'TASK_MERGE_CONFLICT',
    });

    const integrationWorktree = store.getRunWorktree(run.id, firstResult.integrationBranch)!;
    expect(git(integrationWorktree.path, ['rev-parse', 'HEAD'])).toBe(firstResult.mergeCommit);
    expect(git(integrationWorktree.path, ['status', '--porcelain'])).toBe('');
    expect(await readFile(join(integrationWorktree.path, 'README.md'), 'utf8')).toBe(
      'from first\n',
    );
    expect(git(secondWorktree.path, ['rev-parse', 'HEAD'])).toBe(taskBranchCommit);
    expect(store.listTaskEvidence(second.id).some((entry) => entry.kind === 'merge_error')).toBe(
      true,
    );
    expect(
      store.listEvents(run.id).some((event) => event.type === 'run.task.integration_failed'),
    ).toBe(true);
  });
});
