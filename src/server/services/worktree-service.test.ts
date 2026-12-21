import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan } from '../../shared/plan';
import type { Plan } from '../../shared/plan';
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
const INTEGRATION_HEAD = 'b'.repeat(40);
const WORKSPACE_ROOT = '/Users/admin/spec-lathe';

function plan(): Plan {
  return materializePlan(
    {
      summary: 'Build a project intake flow.',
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
          fileScopes: ['src/server'],
        },
        {
          id: 'T-2',
          title: 'Verify intake',
          description: 'Review the flow.',
          role: 'reviewer',
          requirementIds: ['R-2'],
          dependsOn: ['T-1'],
          acceptanceCriteria: ['The flow is verified'],
          fileScopes: [],
        },
      ],
    },
    1,
  );
}

describe('WorktreeService', () => {
  let db: DatabaseConnection;
  let store: Store;
  let vm: FakeVmExecutor;
  let service: WorktreeService;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    vm = new FakeVmExecutor();
    service = new WorktreeService({
      store,
      vm,
      workspaceRoot: WORKSPACE_ROOT,
    });
  });

  afterEach(() => {
    db.close();
  });

  function createReadyRun() {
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
    store.upsertRunWorkspace({
      runId: run.id,
      vmInstanceId: null,
      repoUrl: project.repoUrl!,
      baseBranch: project.baseBranch,
      baseCommit: BASE_COMMIT,
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${run.id}/repo`,
      cloneStatus: 'ready',
    });
    store.savePlan(run.id, plan());
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, plan());
    return { project, run, tasks: store.listRunTasks(run.id) };
  }

  it('creates an integration worktree from the run base commit', async () => {
    const { run } = createReadyRun();
    vm.results.push({
      stdout: `WORKTREE_HEAD=${BASE_COMMIT}\n`,
      stderr: 'Preparing worktree',
      exitCode: 0,
    });

    const worktree = await service.ensureIntegrationWorktree(run.id);

    expect(worktree).toMatchObject({
      runId: run.id,
      taskId: null,
      branch: integrationBranchName(run.id),
      path: integrationWorktreePath(WORKSPACE_ROOT, run.id),
      baseCommit: BASE_COMMIT,
      status: 'ready',
    });
    expect(vm.calls).toHaveLength(1);
    expect(vm.calls[0]?.timeoutMs).toBe(2 * 60_000);
    expect(vm.calls[0]?.command).toContain('git');
    expect(vm.calls[0]?.command).toContain('worktree add -b');
    expect(vm.calls[0]?.command).toContain(integrationBranchName(run.id));
    expect(vm.calls[0]?.command).toContain(BASE_COMMIT);

    const eventTypes = store.listEvents(run.id).map((event) => event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining(['run.worktree.started', 'run.worktree.ready']),
    );
  });

  it('creates isolated task worktrees from the current integration head', async () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    vm.results.push(
      { stdout: `WORKTREE_HEAD=${BASE_COMMIT}\n`, stderr: '', exitCode: 0 },
      { stdout: `${INTEGRATION_HEAD}\n`, stderr: '', exitCode: 0 },
      { stdout: `WORKTREE_HEAD=${INTEGRATION_HEAD}\n`, stderr: '', exitCode: 0 },
    );

    const worktree = await service.createTaskWorktree(run.id, task.id);

    expect(worktree).toMatchObject({
      runId: run.id,
      taskId: task.id,
      branch: taskBranchName(run.id, task),
      path: taskWorktreePath(WORKSPACE_ROOT, run.id, task),
      baseCommit: INTEGRATION_HEAD,
      status: 'ready',
    });
    expect(store.getTask(task.id)).toMatchObject({
      branch: taskBranchName(run.id, task),
      worktreePath: taskWorktreePath(WORKSPACE_ROOT, run.id, task),
      baseCommit: INTEGRATION_HEAD,
    });
    expect(vm.calls).toHaveLength(3);
    expect(vm.calls[0]?.command).toContain('integration');
    expect(vm.calls[1]?.command).toContain(
      `git -C '${integrationWorktreePath(WORKSPACE_ROOT, run.id)}' rev-parse HEAD`,
    );
    expect(vm.calls[2]?.command).toContain('worktree add -b');
  });

  it('reuses ready worktrees without another VM command', async () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    vm.results.push(
      { stdout: `WORKTREE_HEAD=${BASE_COMMIT}\n`, stderr: '', exitCode: 0 },
      { stdout: `${INTEGRATION_HEAD}\n`, stderr: '', exitCode: 0 },
      { stdout: `WORKTREE_HEAD=${INTEGRATION_HEAD}\n`, stderr: '', exitCode: 0 },
    );

    const integration = await service.ensureIntegrationWorktree(run.id);
    const worktree = await service.createTaskWorktree(run.id, task.id);
    const callsAfterCreate = vm.calls.length;

    await expect(service.ensureIntegrationWorktree(run.id)).resolves.toEqual(integration);
    await expect(service.createTaskWorktree(run.id, task.id)).resolves.toEqual(worktree);
    expect(vm.calls).toHaveLength(callsAfterCreate);
  });

  it('does not downgrade a ready worktree or un-stamp its task', () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const integrationBranch = integrationBranchName(run.id);
    const integrationPath = integrationWorktreePath(WORKSPACE_ROOT, run.id);
    const taskBranch = taskBranchName(run.id, task);
    const taskPath = taskWorktreePath(WORKSPACE_ROOT, run.id, task);

    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationPath,
      baseCommit: BASE_COMMIT,
      status: 'ready',
    });
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch: taskBranch,
      path: taskPath,
      baseCommit: INTEGRATION_HEAD,
      status: 'ready',
    });

    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationPath,
      baseCommit: BASE_COMMIT,
      status: 'error',
    });
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch: taskBranch,
      path: taskPath,
      baseCommit: INTEGRATION_HEAD,
      status: 'error',
    });

    expect(store.getRunWorktree(run.id, integrationBranch)?.status).toBe('ready');
    expect(store.getRunWorktree(run.id, taskBranch)?.status).toBe('ready');
    expect(store.getTask(task.id)).toMatchObject({
      branch: taskBranch,
      worktreePath: taskPath,
      baseCommit: INTEGRATION_HEAD,
    });
  });

  it('returns a ready task worktree without recreating the integration worktree', async () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const integrationBranch = integrationBranchName(run.id);
    const taskBranch = taskBranchName(run.id, task);

    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationWorktreePath(WORKSPACE_ROOT, run.id),
      baseCommit: BASE_COMMIT,
      status: 'error',
    });
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch: taskBranch,
      path: taskWorktreePath(WORKSPACE_ROOT, run.id, task),
      baseCommit: INTEGRATION_HEAD,
      status: 'ready',
    });

    const worktree = await service.createTaskWorktree(run.id, task.id);

    expect(worktree.status).toBe('ready');
    expect(vm.calls).toEqual([]);
  });

  it('invalidates a stale ready integration row when its head is missing', async () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const integrationBranch = integrationBranchName(run.id);

    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationWorktreePath(WORKSPACE_ROOT, run.id),
      baseCommit: BASE_COMMIT,
      status: 'ready',
    });
    vm.results.push({ stdout: '', stderr: 'fatal: not a git repository', exitCode: 128 });

    await expect(service.createTaskWorktree(run.id, task.id)).rejects.toMatchObject({
      code: 'WORKTREE_BASE_UNAVAILABLE',
    });
    expect(store.getRunWorktree(run.id, integrationBranch)?.status).toBe('error');
  });

  it('requires a ready run workspace', async () => {
    const { run } = createReadyRun();
    db.prepare('UPDATE run_workspaces SET clone_status = ? WHERE run_id = ?').run('error', run.id);

    await expect(service.ensureIntegrationWorktree(run.id)).rejects.toMatchObject({
      code: 'RUN_WORKSPACE_NOT_READY',
    });
    expect(vm.calls).toEqual([]);
  });

  it('rejects a task that does not belong to the run', async () => {
    const { run } = createReadyRun();
    store.stopRun(run.id);
    const otherRun = createReadyRun();
    const otherTask = store.listRunTasks(otherRun.run.id)[0]!;

    await expect(service.createTaskWorktree(run.id, otherTask.id)).rejects.toMatchObject({
      code: 'TASK_NOT_FOUND',
    });
    expect(vm.calls).toEqual([]);
  });

  it('records a failed worktree creation and preserves the error event', async () => {
    const { run } = createReadyRun();
    vm.results.push({
      stdout: '',
      stderr: 'fatal: invalid reference',
      exitCode: 128,
    });

    await expect(service.ensureIntegrationWorktree(run.id)).rejects.toMatchObject({
      code: 'WORKTREE_CREATE_FAILED',
    });

    expect(store.getRunWorktree(run.id, integrationBranchName(run.id))).toMatchObject({
      status: 'error',
      baseCommit: BASE_COMMIT,
    });
    const failed = store.listEvents(run.id).find((event) => event.type === 'run.worktree.failed');
    expect(failed?.payload).toMatchObject({
      kind: 'integration',
      error: expect.stringContaining('invalid reference'),
    });
  });

  it('rejects an existing destination instead of deleting it', async () => {
    const { run } = createReadyRun();
    vm.results.push({ stdout: 'WORKTREE_EXISTS\n', stderr: '', exitCode: 3 });

    await expect(service.ensureIntegrationWorktree(run.id)).rejects.toMatchObject({
      code: 'WORKTREE_EXISTS',
    });
    expect(store.getRunWorktree(run.id, integrationBranchName(run.id))?.status).toBe('error');
  });

  it('records a failed task worktree without stamping the task', async () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    vm.results.push(
      { stdout: `WORKTREE_HEAD=${BASE_COMMIT}\n`, stderr: '', exitCode: 0 },
      { stdout: `${INTEGRATION_HEAD}\n`, stderr: '', exitCode: 0 },
      { stdout: '', stderr: 'fatal: could not create work tree', exitCode: 128 },
    );

    await expect(service.createTaskWorktree(run.id, task.id)).rejects.toMatchObject({
      code: 'WORKTREE_CREATE_FAILED',
    });

    expect(store.getTask(task.id)).toMatchObject({
      branch: null,
      worktreePath: null,
      baseCommit: null,
    });
    expect(store.getRunWorktree(run.id, taskBranchName(run.id, task))).toMatchObject({
      status: 'error',
      taskId: task.id,
    });
    const failed = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.worktree.failed' && event.taskId === task.id);
    expect(failed?.payload).toMatchObject({ kind: 'task', planTaskId: 'T-1' });
  });

  it('records a VM failure before rethrowing it', async () => {
    const { run } = createReadyRun();
    vm.run = async () => {
      throw new Error('VM unavailable');
    };

    await expect(service.ensureIntegrationWorktree(run.id)).rejects.toThrow('VM unavailable');

    expect(store.getRunWorktree(run.id, integrationBranchName(run.id))?.status).toBe('error');
    expect(store.listEvents(run.id).some((event) => event.type === 'run.worktree.failed')).toBe(
      true,
    );
  });

  it('rejects a worktree result without a valid head commit', async () => {
    const { run } = createReadyRun();
    vm.results.push({ stdout: 'WORKTREE_HEAD=not-a-commit\n', stderr: '', exitCode: 0 });

    await expect(service.ensureIntegrationWorktree(run.id)).rejects.toMatchObject({
      code: 'WORKTREE_CREATE_FAILED',
    });
  });

  it('rejects task worktrees when the integration head cannot be resolved', async () => {
    const { run, tasks } = createReadyRun();
    vm.results.push(
      { stdout: `WORKTREE_HEAD=${BASE_COMMIT}\n`, stderr: '', exitCode: 0 },
      { stdout: '', stderr: 'fatal: not a git repository', exitCode: 128 },
    );

    await expect(service.createTaskWorktree(run.id, tasks[0]!.id)).rejects.toMatchObject({
      code: 'WORKTREE_BASE_UNAVAILABLE',
    });
  });

  it('removes a merged task worktree and deletes its local task branch safely', async () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const integrationBranch = integrationBranchName(run.id);
    const integrationPath = integrationWorktreePath(WORKSPACE_ROOT, run.id);
    const taskBranch = taskBranchName(run.id, task);
    const taskPath = taskWorktreePath(WORKSPACE_ROOT, run.id, task);
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationPath,
      baseCommit: BASE_COMMIT,
      status: 'ready',
    });
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch: taskBranch,
      path: taskPath,
      baseCommit: INTEGRATION_HEAD,
      status: 'ready',
    });
    vm.results.push({ stdout: 'TASK_WORKTREE_REMOVED\n', stderr: '', exitCode: 0 });

    const result = await service.cleanupTaskWorktree(run.id, task.id, 'c'.repeat(40));

    expect(result).toMatchObject({
      branch: taskBranch,
      path: taskPath,
      removed: true,
      alreadyRemoved: false,
    });
    expect(store.getRunWorktree(run.id, taskBranch)?.status).toBe('removed');
    expect(vm.calls[0]?.command).toContain('worktree remove');
    expect(vm.calls[0]?.command).toContain('branch -d "$branch"');
    expect(vm.calls[0]?.command).toContain(`branch='${taskBranch}'`);
    expect(vm.calls[0]?.command).not.toContain('branch -D');
    expect(vm.calls[0]?.command).not.toContain('push');
    expect(
      store.listEvents(run.id).find((event) => event.type === 'run.task.worktree_removed')?.payload,
    ).toMatchObject({ branch: taskBranch, path: taskPath, mergeCommit: 'c'.repeat(40) });

    const repeated = await service.cleanupTaskWorktree(run.id, task.id);
    expect(repeated).toMatchObject({ removed: false, alreadyRemoved: true });
  });

  it('preserves dirty or unmerged task worktrees during cleanup', async () => {
    const { run, tasks } = createReadyRun();
    const task = tasks[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const integrationBranch = integrationBranchName(run.id);
    const taskBranch = taskBranchName(run.id, task);
    const taskPath = taskWorktreePath(WORKSPACE_ROOT, run.id, task);
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationWorktreePath(WORKSPACE_ROOT, run.id),
      baseCommit: BASE_COMMIT,
      status: 'ready',
    });
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch: taskBranch,
      path: taskPath,
      baseCommit: INTEGRATION_HEAD,
      status: 'ready',
    });
    vm.results.push(
      { stdout: 'WORKTREE_DIRTY\n', stderr: '', exitCode: 4 },
      { stdout: 'BRANCH_NOT_MERGED\n', stderr: '', exitCode: 5 },
    );

    await expect(service.cleanupTaskWorktree(run.id, task.id)).rejects.toMatchObject({
      code: 'TASK_WORKTREE_DIRTY',
    });
    await expect(service.cleanupTaskWorktree(run.id, task.id)).rejects.toMatchObject({
      code: 'TASK_BRANCH_NOT_MERGED',
    });
    expect(store.getRunWorktree(run.id, taskBranch)?.status).toBe('ready');
    expect(
      store.listEvents(run.id).some((event) => event.type === 'run.task.worktree_removed'),
    ).toBe(false);
  });
});
