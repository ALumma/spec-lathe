import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan, type PlanContent } from '../../shared/plan';
import type { PullRequestFeedback } from '../../shared/types';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import type { CommandResult } from '../vm/command-runner';
import type { VmCommandExecutor } from '../vm/command-executor';
import { credentialPathsFor } from './credential-paths';
import { GitHubApiError, type GitHubClient, type GitHubPullRequestInfo } from './github-client';
import type { TaskIntegrator } from './integration-service';
import { RepoCredentialService } from './repo-credential-service';
import { RunFinalizationService } from './run-finalization-service';
import { RunService } from './run-service';
import {
  integrationBranchName,
  integrationWorktreePath,
  taskBranchName,
  type TaskWorktreeCleaner,
} from './worktree-service';

const WORKSPACE_ROOT = '/Users/admin/spec-lathe';
const HEAD = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const PAT = 'github_pat_test_token_1234567890';

class FakeGitVm implements VmCommandExecutor {
  readonly calls: { command: string; timeoutMs?: number; input?: string }[] = [];
  head = HEAD;
  remoteSha: string | null = null;
  pushError: string | null = null;

  async run(
    command: string,
    options: { timeoutMs?: number; input?: string } = {},
  ): Promise<CommandResult> {
    this.calls.push({ command, timeoutMs: options.timeoutMs, input: options.input });
    if (command.includes('echo PAT_CONFIGURED')) {
      return { stdout: 'PAT_CONFIGURED\n', stderr: '', exitCode: 0 };
    }
    if (command.includes('/pulls?state=all&per_page=1')) {
      return { stdout: `${JSON.stringify([])}\nHTTP_STATUS:200\n`, stderr: '', exitCode: 0 };
    }
    if (command.includes("GET '/repos/example/spec-lathe'")) {
      return {
        stdout: `${JSON.stringify({ permissions: { pull: true, push: true } })}\nHTTP_STATUS:200\n`,
        stderr: '',
        exitCode: 0,
      };
    }
    if (command.includes('rev-parse HEAD')) {
      return { stdout: `${this.head}\n`, stderr: '', exitCode: 0 };
    }
    if (command.includes('git ls-remote')) {
      return {
        stdout: this.remoteSha ? `${this.remoteSha}\trefs/heads/main\n` : '',
        stderr: '',
        exitCode: 0,
      };
    }
    if (command.includes(' push ')) {
      if (this.pushError) {
        return { stdout: '', stderr: this.pushError, exitCode: 1 };
      }
      this.remoteSha = this.head;
      return { stdout: 'pushed\n', stderr: '', exitCode: 0 };
    }
    throw new Error(`Unexpected VM command: ${command}`);
  }
}

class FakeGitHubClient implements GitHubClient {
  existing: GitHubPullRequestInfo | null = null;
  mergeError: GitHubApiError | null = null;
  createError: GitHubApiError | null = null;
  readonly findCalls: string[] = [];
  readonly getCalls: number[] = [];
  readonly createCalls: unknown[] = [];
  readonly updateCalls: unknown[] = [];
  readonly mergeCalls: unknown[] = [];
  headSha = HEAD;
  feedbackError: Error | null = null;
  feedback: PullRequestFeedback = {
    checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    reviews: [{ author: 'reviewer', state: 'APPROVED', body: 'LGTM' }],
    comments: [{ author: 'reviewer', body: 'Looks good' }],
  };

  async findOpenPullRequest(input: {
    owner: string;
    repo: string;
    headBranch: string;
    baseBranch: string;
  }): Promise<GitHubPullRequestInfo | null> {
    this.findCalls.push(`${input.owner}/${input.repo}:${input.headBranch}->${input.baseBranch}`);
    return this.existing?.state === 'open' ? { ...this.existing } : null;
  }

  async getPullRequest(input: {
    owner: string;
    repo: string;
    number: number;
  }): Promise<GitHubPullRequestInfo> {
    this.getCalls.push(input.number);
    if (!this.existing || this.existing.number !== input.number) {
      throw new GitHubApiError(404, 'Not Found');
    }
    return { ...this.existing };
  }

  async createPullRequest(input: {
    owner: string;
    repo: string;
    headBranch: string;
    baseBranch: string;
    title: string;
    body: string;
  }): Promise<GitHubPullRequestInfo> {
    this.createCalls.push(input);
    if (this.createError) throw this.createError;
    this.existing = {
      number: 42,
      htmlUrl: 'https://github.com/example/spec-lathe/pull/42',
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'clean',
      headSha: this.headSha,
      headRef: input.headBranch,
      baseRef: input.baseBranch,
      mergeCommitSha: null,
      title: input.title,
      body: input.body,
    };
    return { ...this.existing };
  }

  async updatePullRequest(input: {
    owner: string;
    repo: string;
    number: number;
    title: string;
    body: string;
  }): Promise<GitHubPullRequestInfo> {
    this.updateCalls.push(input);
    if (!this.existing) throw new GitHubApiError(404, 'Not Found');
    this.existing = { ...this.existing, title: input.title, body: input.body };
    return { ...this.existing };
  }

  async mergePullRequest(input: {
    owner: string;
    repo: string;
    number: number;
    sha: string;
  }): Promise<{ merged: boolean; sha: string | null; message: string | null }> {
    this.mergeCalls.push(input);
    if (this.mergeError) throw this.mergeError;
    if (!this.existing) throw new GitHubApiError(404, 'Not Found');
    if (!this.existing.merged) {
      this.existing = {
        ...this.existing,
        state: 'closed',
        merged: true,
        mergeCommitSha: MERGE,
      };
    }
    return { merged: true, sha: this.existing.mergeCommitSha, message: 'Merged' };
  }

  async getPullRequestFeedback() {
    if (this.feedbackError) throw this.feedbackError;
    return this.feedback;
  }
}

function planContent(policy: 'auto-merge' | 'review' = 'auto-merge'): PlanContent {
  return {
    summary: 'Ship PAT automation.',
    designMarkdown: '# Design',
    integrationPolicy: policy,
    assumptions: [],
    blockingQuestions: [],
    requirements: [{ id: 'R-1', title: 'Automate PRs', source: 'PRD §1', disposition: 'planned' }],
    tasks: [
      {
        id: 'T-1',
        title: 'Implement automation',
        description: 'Implement the automation.',
        role: 'worker',
        requirementIds: ['R-1'],
        dependsOn: [],
        acceptanceCriteria: ['Automation works'],
        fileScopes: ['src'],
      },
    ],
  };
}

describe('RunFinalizationService', () => {
  let db: DatabaseConnection;
  let store: Store;
  let vm: FakeGitVm;
  let github: FakeGitHubClient;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = new Store(db);
    vm = new FakeGitVm();
    github = new FakeGitHubClient();
  });

  afterEach(() => {
    db.close();
  });

  async function createFixture(
    options: {
      policy?: 'auto-merge' | 'review';
      withPat?: boolean;
      deployKeySnapshot?: boolean;
      repoAccess?: 'read' | 'write';
      cleaner?: TaskWorktreeCleaner;
      integrator?: TaskIntegrator;
      withWorker?: boolean;
      planTaskId?: string;
    } = {},
  ) {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Finalization project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: options.repoAccess ?? 'write',
      credentialRef: null,
    });
    let credentialId: string | null = null;
    if (options.deployKeySnapshot) {
      const deployKey = store.upsertRepoCredential({
        projectId: project.id,
        kind: 'ssh_deploy_key',
        accessLevel: project.repoAccess,
        vmKeyPath: credentialPathsFor(WORKSPACE_ROOT, project.id).privateKeyPath,
        publicKey: 'ssh-ed25519 AAAATest',
        status: 'verified',
        pullRequestAccess: 'not_applicable',
      });
      credentialId = deployKey.id;
      store.setProjectCredentialRef(project.id, deployKey.id);
    } else if (options.withPat !== false) {
      const credential = store.upsertRepoCredential({
        projectId: project.id,
        kind: 'pat',
        accessLevel: project.repoAccess,
        vmKeyPath: credentialPathsFor(WORKSPACE_ROOT, project.id).tokenPath,
        publicKey: '',
        status: 'verified',
        pullRequestAccess: project.repoAccess === 'write' ? 'verified' : 'not_applicable',
      });
      credentialId = credential.id;
      store.setProjectCredentialRef(project.id, credential.id);
    }
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: credentialId,
        },
      },
      roster: options.withWorker
        ? [
            {
              id: randomUUID(),
              templateKey: 'worker',
              templateName: 'Worker',
              displayName: 'Worker 1',
              role: 'worker',
              ordinal: 1,
              systemPrompt: 'You are a worker.',
              tools: ['repo_read', 'repo_write', 'git_commit', 'tests_run', 'shell'],
              permissions: [],
              maxTurns: 40,
              configHash: 'hash',
              sourcePath: 'agents/worker.md',
              status: 'idle',
            },
          ]
        : [],
    });
    const content = planContent(options.policy);
    if (options.planTaskId) content.tasks[0]!.id = options.planTaskId;
    const plan: Plan = materializePlan(content, 1);
    store.savePlan(run.id, plan);
    store.approvePlan(run.id, 1);
    store.upsertRunWorkspace({
      runId: run.id,
      vmInstanceId: null,
      repoUrl: project.repoUrl!,
      baseBranch: project.baseBranch,
      baseCommit: BASE,
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${run.id}/repo`,
      cloneStatus: 'ready',
    });
    store.startExecution(run.id, plan);
    const integrationBranch = integrationBranchName(run.id);
    const workspace = store.getRunWorkspace(run.id)!;
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranch,
      path: integrationWorktreePath(WORKSPACE_ROOT, run.id),
      baseCommit: BASE,
      status: 'ready',
    });
    const service = new RunFinalizationService({
      store,
      vm,
      workspaceRoot: WORKSPACE_ROOT,
      githubClientFactory: () => github,
      worktreeCleaner: options.cleaner,
      integrator: options.integrator,
    });
    return { project, run, plan, integrationBranch, service };
  }

  it('pushes, opens a PR, fetches feedback, and merges under auto-merge policy', async () => {
    const { run, integrationBranch, service } = await createFixture();

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      policy: 'auto-merge',
      autoMergeAllowed: true,
      status: 'merged',
      branch: integrationBranch,
      baseBranch: 'main',
      headCommit: HEAD,
      prNumber: 42,
      prUrl: 'https://github.com/example/spec-lathe/pull/42',
      prState: 'merged',
      mergeCommit: MERGE,
      error: null,
      feedback: {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        reviews: [{ author: 'reviewer', state: 'APPROVED', body: 'LGTM' }],
        comments: [{ author: 'reviewer', body: 'Looks good' }],
      },
    });
    expect(github.createCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(1);
    expect(github.updateCalls).toHaveLength(0);
    const pushCall = vm.calls.find((call) => call.command.includes(' push '))!;
    expect(pushCall.command).toContain('GIT_ASKPASS=');
    expect(pushCall.command).toContain('https://github.com/example/spec-lathe.git');
    expect(pushCall.command).toContain(`HEAD:'refs/heads/${integrationBranch}'`);
    expect(pushCall.command).not.toContain(PAT);

    const operations = store.listGitOperations(run.id);
    expect(operations.map((operation) => operation.kind)).toEqual([
      'push',
      'pr_create',
      'pr_merge',
    ]);
    expect(operations.every((operation) => operation.status === 'succeeded')).toBe(true);
    expect(operations.find((operation) => operation.kind === 'pr_merge')).toMatchObject({
      prNumber: 42,
      targetCommit: MERGE,
    });
    expect(
      store.listEvents(run.id).some((event) => event.type === 'run.integration.completed'),
    ).toBe(true);
    expect(JSON.stringify(store.listEvents(run.id))).not.toContain(PAT);
    expect(JSON.stringify(operations)).not.toContain(PAT);
  });

  it('is idempotent across repeated finalization with no duplicate push, PR, or merge', async () => {
    const { run, service } = await createFixture();

    const first = await service.finalizeRun(run.id);
    const second = await service.finalizeRun(run.id);

    expect(first.status).toBe('merged');
    expect(second.status).toBe('merged');
    expect(second.mergeCommit).toBe(MERGE);
    expect(vm.calls.filter((call) => call.command.includes(' push '))).toHaveLength(1);
    expect(vm.calls.filter((call) => call.command.includes('git ls-remote'))).toHaveLength(0);
    expect(github.createCalls).toHaveLength(1);
    expect(github.updateCalls).toHaveLength(0);
    expect(github.mergeCalls).toHaveLength(1);
    expect(store.listGitOperations(run.id)).toHaveLength(3);
  });

  it('pushes and opens a PR without merging for review policy', async () => {
    const { run, service } = await createFixture({ policy: 'review' });

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      policy: 'review',
      autoMergeAllowed: false,
      status: 'pr_open',
      prNumber: 42,
      prState: 'open',
      mergeCommit: null,
      error: null,
    });
    expect(github.createCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(0);
    expect(store.listGitOperations(run.id).some((operation) => operation.kind === 'pr_merge')).toBe(
      false,
    );
    expect(
      store.listEvents(run.id).find((event) => event.type === 'run.integration.completed')?.payload,
    ).toMatchObject({ status: 'pr_open' });

    const repeated = await service.finalizeRun(run.id);
    expect(repeated.status).toBe('pr_open');
    expect(github.createCalls).toHaveLength(1);
    expect(github.updateCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(0);
    await service.finalizeRun(run.id);
    expect(github.updateCalls).toHaveLength(1);
  });

  it('forces review policy after a post-exhaustion no-auto-merge decision', async () => {
    const { run, service } = await createFixture();
    store.setRunStatus(run.id, 'waiting_for_user', { fromStatus: 'executing' });
    const decision = {
      kind: 'proceed_without_auto_merge' as const,
      decidedBy: 'human' as const,
      reason: 'Review manually',
      decidedAt: new Date().toISOString(),
    };
    store.recordRemediationDecision({
      runId: run.id,
      decision,
      event: {
        type: 'run.remediation.proceeded_without_auto_merge',
        payload: { decision: 'proceed_without_auto_merge' },
      },
    });
    store.setRunStatus(run.id, 'executing', { fromStatus: 'approved' });

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      policy: 'review',
      autoMergeAllowed: false,
      status: 'pr_open',
      mergeCommit: null,
    });
    expect(github.mergeCalls).toHaveLength(0);
  });

  it('blocks visibly when no verified fine-grained PAT is available', async () => {
    const { run, service } = await createFixture({ withPat: false });

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({ status: 'blocked', error: expect.stringContaining('PAT') });
    expect(vm.calls).toEqual([]);
    expect(github.createCalls).toEqual([]);
    expect(store.listGitOperations(run.id)).toEqual([]);
    expect(
      store.listEvents(run.id).find((event) => event.type === 'run.integration.blocked')?.payload,
    ).toMatchObject({ status: 'blocked', error: expect.stringContaining('PAT') });
  });

  it('falls back to a verified project PAT after a run snapshotted a deploy key', async () => {
    const { project, run, service } = await createFixture({ deployKeySnapshot: true });

    const initiallyBlocked = await service.finalizeRun(run.id);
    expect(initiallyBlocked).toMatchObject({
      status: 'blocked',
      error: expect.stringContaining('PAT'),
    });

    const pat = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'pat',
      accessLevel: 'write',
      vmKeyPath: credentialPathsFor(WORKSPACE_ROOT, project.id).tokenPath,
      publicKey: '',
      status: 'verified',
      pullRequestAccess: 'verified',
    });
    store.setProjectCredentialRef(project.id, pat.id);
    expect(run.repository?.credentialRef).not.toBe(pat.id);

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({ status: 'merged', prNumber: 42, mergeCommit: MERGE });
    expect(github.createCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(1);
  });

  it('blocks finalization for read-only repository access even with a write-capable PAT', async () => {
    const { project, run, service } = await createFixture({
      repoAccess: 'read',
      withPat: false,
    });
    const pat = store.upsertRepoCredential({
      projectId: project.id,
      kind: 'pat',
      accessLevel: 'write',
      vmKeyPath: credentialPathsFor(WORKSPACE_ROOT, project.id).tokenPath,
      publicKey: '',
      status: 'verified',
      pullRequestAccess: 'verified',
    });
    store.setProjectCredentialRef(project.id, pat.id);

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'blocked',
      error: expect.stringMatching(/read-only/i),
    });
    expect(vm.calls).toEqual([]);
    expect(github.findCalls).toEqual([]);
    expect(github.createCalls).toEqual([]);
    expect(github.mergeCalls).toEqual([]);
    expect(store.listGitOperations(run.id)).toEqual([]);
  });

  it('updates PAT access level after changing a project from read to write and re-verifying', async () => {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Access level project',
      prdMarkdown: '# PRD',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    vm.remoteSha = HEAD;
    const credentials = new RepoCredentialService({
      store,
      vm,
      workspaceRoot: WORKSPACE_ROOT,
    });
    const configured = await credentials.configurePat(project.id, PAT);
    const readVerified = await credentials.verifyPat(project.id);
    expect(readVerified.credential).toMatchObject({
      id: configured.id,
      accessLevel: 'read',
      status: 'verified',
      pullRequestAccess: 'not_applicable',
    });

    const runService = new RunService(store, 'agents', 8);
    runService.updateRepository(project.id, { repoAccess: 'write' });
    expect(store.getRepoCredentialById(configured.id)).toMatchObject({
      accessLevel: 'write',
      status: 'pending',
      pullRequestAccess: 'unchecked',
    });

    const writeVerified = await credentials.verifyPat(project.id);
    expect(writeVerified.credential).toMatchObject({
      id: configured.id,
      accessLevel: 'write',
      status: 'verified',
      pullRequestAccess: 'verified',
    });

    const updatedProject = store.getProject(project.id)!;
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: updatedProject.repoUrl,
          baseBranch: updatedProject.baseBranch,
          repoAccess: 'write',
          credentialRef: configured.id,
        },
      },
      roster: [],
    });
    const plan = materializePlan(planContent('auto-merge'), 1);
    store.savePlan(run.id, plan);
    store.approvePlan(run.id, 1);
    const workspace = store.upsertRunWorkspace({
      runId: run.id,
      vmInstanceId: null,
      repoUrl: updatedProject.repoUrl!,
      baseBranch: updatedProject.baseBranch,
      baseCommit: BASE,
      vmWorkspacePath: `${WORKSPACE_ROOT}/runs/${run.id}/repo`,
      cloneStatus: 'ready',
    });
    store.startExecution(run.id, plan);
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: null,
      branch: integrationBranchName(run.id),
      path: integrationWorktreePath(WORKSPACE_ROOT, run.id),
      baseCommit: BASE,
      status: 'ready',
    });
    const service = new RunFinalizationService({
      store,
      vm,
      workspaceRoot: WORKSPACE_ROOT,
      githubClientFactory: () => github,
    });

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({ status: 'merged', prNumber: 42, mergeCommit: MERGE });
  });

  it('reconciles lingering merged task worktrees before finalizing', async () => {
    const cleaned: string[] = [];
    const cleaner: TaskWorktreeCleaner = {
      async cleanupTaskWorktree(runId, taskId, mergeCommit) {
        cleaned.push(taskId);
        const task = store.getTask(taskId)!;
        const branch = taskBranchName(runId, task);
        store.markRunWorktreeRemoved(runId, branch);
        store.appendEvent({
          runId,
          taskId,
          type: 'run.task.worktree_removed',
          payload: { branch, mergeCommit: mergeCommit ?? null },
        });
        return { branch, path: `/tmp/${taskId}`, removed: true, alreadyRemoved: false };
      },
    };
    const { run, service } = await createFixture({ cleaner });
    const task = store.listRunTasks(run.id)[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const branch = taskBranchName(run.id, task);
    store.setTaskStatus(task.id, 'succeeded');
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch,
      path: `/tmp/${task.id}`,
      baseCommit: BASE,
      status: 'ready',
    });

    const result = await service.finalizeRun(run.id);

    expect(result.status).toBe('merged');
    expect(cleaned).toEqual([task.id]);
    expect(store.getRunWorktree(run.id, branch)?.status).toBe('removed');
    const removed = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.task.worktree_removed');
    const integrated = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.integration.completed');
    expect(removed!.seq).toBeLessThan(integrated!.seq);
  });

  it('retries idempotent integration before cleaning up a succeeded task with an unmerged worktree', async () => {
    const order: string[] = [];
    const cleaner: TaskWorktreeCleaner = {
      async cleanupTaskWorktree(runId, taskId) {
        order.push(`cleanup:${taskId}`);
        const task = store.getTask(taskId)!;
        const branch = taskBranchName(runId, task);
        store.markRunWorktreeRemoved(runId, branch);
        return { branch, path: `/tmp/${taskId}`, removed: true, alreadyRemoved: false };
      },
    };
    const integrator: TaskIntegrator = {
      async integrateTask(runId, taskId) {
        order.push(`integrate:${taskId}`);
        return {
          taskId,
          taskBranch: `task-${taskId}`,
          integrationBranch: integrationBranchName(runId),
          mergeCommit: 'd'.repeat(40),
          merged: true,
          alreadyIntegrated: false,
        };
      },
    };
    const { run, service } = await createFixture({ cleaner, integrator });
    const task = store.listRunTasks(run.id)[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const branch = taskBranchName(run.id, task);
    store.setTaskStatus(task.id, 'succeeded');
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch,
      path: `/tmp/${task.id}`,
      baseCommit: BASE,
      status: 'ready',
    });

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({ status: 'merged', mergeCommit: MERGE });
    expect(order).toEqual([`integrate:${task.id}`, `cleanup:${task.id}`]);
    expect(store.getRunWorktree(run.id, branch)?.status).toBe('removed');
  });

  it('leaves a succeeded task integration retryable when crash recovery integration fails', async () => {
    let attempts = 0;
    const integrator: TaskIntegrator = {
      async integrateTask(runId, taskId) {
        attempts += 1;
        if (attempts === 1) throw new Error('Transient merge failure');
        return {
          taskId,
          taskBranch: `task-${taskId}`,
          integrationBranch: integrationBranchName(runId),
          mergeCommit: 'd'.repeat(40),
          merged: true,
          alreadyIntegrated: false,
        };
      },
    };
    const cleaner: TaskWorktreeCleaner = {
      async cleanupTaskWorktree(runId, taskId) {
        const task = store.getTask(taskId)!;
        const branch = taskBranchName(runId, task);
        store.markRunWorktreeRemoved(runId, branch);
        return { branch, path: `/tmp/${taskId}`, removed: true, alreadyRemoved: false };
      },
    };
    const { run, service } = await createFixture({ cleaner, integrator });
    const task = store.listRunTasks(run.id)[0]!;
    const workspace = store.getRunWorkspace(run.id)!;
    const branch = taskBranchName(run.id, task);
    store.setTaskStatus(task.id, 'succeeded');
    store.upsertRunWorktree({
      runId: run.id,
      runWorkspaceId: workspace.id,
      taskId: task.id,
      branch,
      path: `/tmp/${task.id}`,
      baseCommit: BASE,
      status: 'ready',
    });

    const blocked = await service.finalizeRun(run.id);

    expect(blocked).toMatchObject({
      status: 'blocked',
      error: expect.stringContaining('Could not recover integration'),
    });
    expect(store.getTask(task.id)?.status).toBe('succeeded');
    expect(store.getRunWorktree(run.id, branch)?.status).toBe('ready');
    expect(github.createCalls).toEqual([]);

    const retried = await service.finalizeRun(run.id);

    expect(retried).toMatchObject({ status: 'merged', prNumber: 42 });
    expect(attempts).toBe(2);
    expect(store.getRunWorktree(run.id, branch)?.status).toBe('removed');
  });

  it('records a failed push and does not create a pull request', async () => {
    const { run, service } = await createFixture();
    vm.pushError = '! [remote rejected] protected branch hook declined';

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'blocked',
      error: expect.stringContaining('Push'),
    });
    expect(result.error).toContain('protected branch hook declined');
    expect(github.createCalls).toEqual([]);
    expect(github.mergeCalls).toEqual([]);
    expect(store.listGitOperations(run.id)).toMatchObject([
      { kind: 'push', status: 'failed', error: expect.stringContaining('protected') },
    ]);
  });

  it('pauses on branch protection rejection and can retry without duplicate PR creation', async () => {
    const { run, service } = await createFixture();
    github.mergeError = new GitHubApiError(405, 'Required status check "ci" is expected.');

    const blocked = await service.finalizeRun(run.id);

    expect(blocked).toMatchObject({
      status: 'blocked',
      prNumber: 42,
      error: expect.stringContaining('Required status check "ci" is expected.'),
    });
    expect(github.createCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(1);
    expect(
      store.listGitOperations(run.id).find((operation) => operation.kind === 'pr_merge')?.status,
    ).toBe('failed');
    expect(store.listEvents(run.id).some((event) => event.type === 'run.integration.blocked')).toBe(
      true,
    );

    github.mergeError = null;
    const retried = await service.finalizeRun(run.id);

    expect(retried).toMatchObject({ status: 'merged', mergeCommit: MERGE });
    expect(github.createCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(2);
    expect(
      store.listGitOperations(run.id).find((operation) => operation.kind === 'pr_merge'),
    ).toMatchObject({ status: 'succeeded', targetCommit: MERGE });
  });

  it('refuses to update or merge an existing PR whose head commit differs from integration HEAD', async () => {
    const { run, integrationBranch, service } = await createFixture();
    github.existing = {
      number: 42,
      htmlUrl: 'https://github.com/example/spec-lathe/pull/42',
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'clean',
      headSha: 'e'.repeat(40),
      headRef: integrationBranch,
      baseRef: 'main',
      mergeCommitSha: null,
      title: 'Spec Lathe run',
      body: 'Body',
    };

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'blocked',
      prNumber: 42,
      error: expect.stringContaining(`does not match integration head ${HEAD}`),
    });
    expect(result.error).toContain('refusing');
    expect(github.createCalls).toEqual([]);
    expect(github.updateCalls).toEqual([]);
    expect(github.mergeCalls).toEqual([]);
    expect(
      store.listGitOperations(run.id).find((operation) => operation.kind === 'pr_create'),
    ).toMatchObject({
      status: 'failed',
      prNumber: 42,
      error: expect.stringContaining('does not match integration head'),
    });
    expect(store.listEvents(run.id).some((event) => event.type === 'run.integration.blocked')).toBe(
      true,
    );
  });

  it('refuses to update or merge an existing PR with mismatched head or base branches', async () => {
    const { run, integrationBranch, service } = await createFixture();
    github.existing = {
      number: 42,
      htmlUrl: 'https://github.com/example/spec-lathe/pull/42',
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'clean',
      headSha: HEAD,
      headRef: `${integrationBranch}-other`,
      baseRef: 'release/other',
      mergeCommitSha: null,
      title: 'Spec Lathe run',
      body: 'Body',
    };

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'blocked',
      prNumber: 42,
      error: expect.stringContaining('head branch'),
    });
    expect(github.updateCalls).toEqual([]);
    expect(github.mergeCalls).toEqual([]);
  });

  it('reconciles interrupted push, PR, and merge operations against remote state', async () => {
    const { run, integrationBranch, service } = await createFixture();
    const pushKey = `push:${run.id}:${integrationBranch}:${HEAD}`;
    const prKey = `pr_create:${run.id}:${integrationBranch}:main`;
    const mergeKey = `pr_merge:${run.id}:42:${HEAD}`;
    const pushOp = store.beginGitOperation({
      runId: run.id,
      kind: 'push',
      sourceBranch: integrationBranch,
      targetBranch: integrationBranch,
      sourceCommit: HEAD,
      idempotencyKey: pushKey,
      status: 'running',
    });
    const prOp = store.beginGitOperation({
      runId: run.id,
      kind: 'pr_create',
      sourceBranch: integrationBranch,
      targetBranch: 'main',
      sourceCommit: HEAD,
      idempotencyKey: prKey,
      status: 'running',
      prNumber: 42,
      prUrl: 'https://github.com/example/spec-lathe/pull/42',
    });
    const mergeOp = store.beginGitOperation({
      runId: run.id,
      kind: 'pr_merge',
      sourceBranch: integrationBranch,
      targetBranch: 'main',
      sourceCommit: HEAD,
      prNumber: 42,
      idempotencyKey: mergeKey,
      status: 'running',
    });
    vm.remoteSha = HEAD;
    github.existing = {
      number: 42,
      htmlUrl: 'https://github.com/example/spec-lathe/pull/42',
      state: 'closed',
      merged: true,
      mergeable: true,
      mergeableState: 'clean',
      headSha: HEAD,
      headRef: integrationBranch,
      baseRef: 'main',
      mergeCommitSha: MERGE,
      title: 'Spec Lathe run',
      body: 'Body',
    };

    const reconciled = store.reconcileInterruptedGitOperations();
    expect(reconciled).toMatchObject({ operations: 3, runs: [run.id] });
    expect(store.getGitOperation(pushOp.id)?.status).toBe('pending');
    expect(store.getGitOperation(prOp.id)?.status).toBe('pending');
    expect(store.getGitOperation(mergeOp.id)?.status).toBe('pending');

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'merged',
      prNumber: 42,
      mergeCommit: MERGE,
    });
    expect(vm.calls.some((call) => call.command.includes('git ls-remote'))).toBe(true);
    expect(vm.calls.some((call) => call.command.includes(' push '))).toBe(false);
    expect(github.createCalls).toEqual([]);
    expect(github.mergeCalls).toEqual([]);
    expect(store.getGitOperation(pushOp.id)).toMatchObject({
      status: 'succeeded',
      targetCommit: HEAD,
    });
    expect(store.getGitOperation(prOp.id)).toMatchObject({
      status: 'succeeded',
      prNumber: 42,
    });
    expect(store.getGitOperation(mergeOp.id)).toMatchObject({
      status: 'succeeded',
      targetCommit: MERGE,
    });
    expect(
      store.listEvents(run.id).some((event) => event.type === 'run.git_operation.reconciled'),
    ).toBe(true);
  });

  it('recovers an interrupted PR creation by adopting the existing open PR', async () => {
    const { run, integrationBranch, service } = await createFixture();
    const prKey = `pr_create:${run.id}:${integrationBranch}:main`;
    const prOp = store.beginGitOperation({
      runId: run.id,
      kind: 'pr_create',
      sourceBranch: integrationBranch,
      targetBranch: 'main',
      sourceCommit: HEAD,
      idempotencyKey: prKey,
      status: 'pending',
    });
    github.existing = {
      number: 42,
      htmlUrl: 'https://github.com/example/spec-lathe/pull/42',
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'clean',
      headSha: HEAD,
      headRef: integrationBranch,
      baseRef: 'main',
      mergeCommitSha: null,
      title: 'Spec Lathe run',
      body: 'Body',
    };

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({ status: 'merged', prNumber: 42 });
    expect(github.createCalls).toEqual([]);
    expect(github.updateCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(1);
    expect(store.getGitOperation(prOp.id)).toMatchObject({
      status: 'succeeded',
      prNumber: 42,
    });
  });

  it('adopts an existing PR when GitHub reports a duplicate PR on create', async () => {
    const { run, integrationBranch, service } = await createFixture();
    github.createError = new GitHubApiError(422, 'A pull request already exists for this branch');
    const openPr: GitHubPullRequestInfo = {
      number: 42,
      htmlUrl: 'https://github.com/example/spec-lathe/pull/42',
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'clean',
      headSha: HEAD,
      headRef: integrationBranch,
      baseRef: 'main',
      mergeCommitSha: null,
      title: 'Spec Lathe run',
      body: 'Body',
    };
    const originalFind = github.findOpenPullRequest.bind(github);
    let findCount = 0;
    github.findOpenPullRequest = async (input) => {
      findCount += 1;
      if (findCount === 1) return originalFind(input);
      github.existing = openPr;
      return { ...openPr };
    };

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({ status: 'merged', prNumber: 42 });
    expect(github.createCalls).toHaveLength(1);
    expect(github.updateCalls).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(1);
  });

  it('creates a structured remediation task when PR feedback fails', async () => {
    const { run, service } = await createFixture({ withWorker: true });
    github.feedback = {
      checks: [{ id: 101, name: 'ci', status: 'completed', conclusion: 'failure' }],
      reviews: [
        {
          id: 201,
          author: 'reviewer',
          state: 'CHANGES_REQUESTED',
          body: 'Fix the failing login test.',
        },
      ],
      comments: [{ id: 301, author: 'reviewer', body: 'Update the docs too.' }],
    };

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'remediating',
      prNumber: 42,
      error: null,
      remediation: {
        round: 1,
        maxRounds: 4,
        planTaskId: 'PR-FEEDBACK-R1',
        issueCount: 3,
      },
    });
    expect(github.mergeCalls).toEqual([]);
    const tasks = store.listRunTasks(run.id);
    const remediationTask = tasks.find((task) => task.taskKind === 'pr_remediation')!;
    expect(remediationTask).toMatchObject({
      planTaskId: 'PR-FEEDBACK-R1',
      title: 'Address PR feedback round 1 (PR #42)',
      role: 'worker',
      status: 'queued',
      remediationRound: 1,
    });
    expect(remediationTask.description).toContain('Failing PR checks:');
    expect(remediationTask.description).toContain('ci failed (failure)');
    expect(remediationTask.description).toContain('Fix the failing login test.');
    expect(remediationTask.description).toContain('Update the docs too.');
    expect(remediationTask.acceptanceCriteria).toEqual([
      'Resolve failing PR check ci (failure)',
      'Address changes requested by reviewer: Fix the failing login test.',
      'Address PR comment from reviewer: Update the docs too.',
    ]);
    const events = store.listEvents(run.id);
    const started = events.find((event) => event.type === 'run.pr_feedback.remediation_started');
    expect(started?.payload).toMatchObject({
      round: 1,
      maxRounds: 4,
      prNumber: 42,
      taskId: remediationTask.id,
      planTaskId: 'PR-FEEDBACK-R1',
      issueCount: 3,
      issueKeys: expect.arrayContaining([
        'failing_check:id:101',
        'change_requested_review:id:201',
        'comment:id:301',
      ]),
    });
    expect(events.some((event) => event.type === 'run.integration.remediating')).toBe(true);
  });

  it('remediates once for processed review/comment feedback and merges after checks pass', async () => {
    const { run, service } = await createFixture({ withWorker: true });
    const review = {
      id: 201,
      author: 'reviewer',
      state: 'CHANGES_REQUESTED',
      body: 'Fix the login flow.',
    };
    const comment = { id: 301, author: 'reviewer', body: 'Update the docs.' };
    github.feedback = { checks: [], reviews: [review], comments: [comment] };

    const first = await service.finalizeRun(run.id);
    expect(first.status).toBe('remediating');
    expect(
      store.listRunTasks(run.id).filter((task) => task.taskKind === 'pr_remediation'),
    ).toHaveLength(1);

    const newHead = 'd'.repeat(40);
    vm.head = newHead;
    github.existing = { ...github.existing!, headSha: newHead, state: 'open', merged: false };
    github.feedback = {
      checks: [{ id: 102, name: 'ci', status: 'completed', conclusion: 'success' }],
      reviews: [review],
      comments: [comment],
    };

    const second = await service.finalizeRun(run.id);

    expect(second).toMatchObject({ status: 'merged', headCommit: newHead, prNumber: 42 });
    expect(
      store.listRunTasks(run.id).filter((task) => task.taskKind === 'pr_remediation'),
    ).toHaveLength(1);
    expect(
      store
        .listEvents(run.id)
        .filter((event) => event.type === 'run.pr_feedback.remediation_started'),
    ).toHaveLength(1);
    expect(github.mergeCalls).toHaveLength(1);
  });

  it('bounds PR feedback remediation to four rounds before blocking for human action', async () => {
    const { run, service } = await createFixture({ withWorker: true });
    for (let round = 1; round <= 4; round += 1) {
      const head = String(round).repeat(40);
      vm.head = head;
      github.headSha = head;
      if (github.existing) {
        github.existing = { ...github.existing, headSha: head, state: 'open', merged: false };
      }
      github.feedback = {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
        reviews: [],
        comments: [],
      };
      const result = await service.finalizeRun(run.id);
      expect(result.status).toBe('remediating');
      expect(result.remediation?.round).toBe(round);
      expect(result.remediation?.planTaskId).toBe(`PR-FEEDBACK-R${round}`);
    }

    const finalHead = '9'.repeat(40);
    vm.head = finalHead;
    github.headSha = finalHead;
    github.existing = { ...github.existing!, headSha: finalHead, state: 'open', merged: false };
    github.feedback = {
      checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
      reviews: [],
      comments: [],
    };
    const blocked = await service.finalizeRun(run.id);

    expect(blocked).toMatchObject({
      status: 'blocked',
      error: expect.stringContaining('4-round limit'),
    });
    expect(
      store.listRunTasks(run.id).filter((task) => task.taskKind === 'pr_remediation'),
    ).toHaveLength(4);
    expect(
      store
        .listEvents(run.id)
        .some((event) => event.type === 'run.pr_feedback.remediation_exhausted'),
    ).toBe(true);
    expect(github.mergeCalls).toEqual([]);
  });

  it('blocks PR feedback remediation when no writable agent role is available', async () => {
    const { run, service } = await createFixture();
    github.feedback = {
      checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
      reviews: [],
      comments: [],
    };

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'blocked',
      error: expect.stringContaining('no writable agent role'),
    });
    expect(store.listRunTasks(run.id).some((task) => task.taskKind === 'pr_remediation')).toBe(
      false,
    );
  });

  it('blocks integration when PR feedback retrieval fails instead of auto-merging', async () => {
    for (const [status, message] of [
      [403, 'Resource not accessible by personal access token'],
      [500, 'Server Error'],
    ] as const) {
      github.existing = null;
      github.headSha = HEAD;
      github.feedbackError = null;
      github.mergeCalls.length = 0;
      const { run, service } = await createFixture({ withWorker: true });
      github.feedbackError = new GitHubApiError(status, message);

      const result = await service.finalizeRun(run.id);

      expect(result).toMatchObject({
        status: 'blocked',
        prNumber: 42,
        feedback: null,
        error: expect.stringContaining('Could not fetch pull request feedback'),
      });
      expect(result.error).toContain(message);
      expect(github.mergeCalls).toEqual([]);
      expect(
        store.listGitOperations(run.id).some((operation) => operation.kind === 'pr_merge'),
      ).toBe(false);
      expect(
        store.listEvents(run.id).some((event) => event.type === 'run.integration.blocked'),
      ).toBe(true);
      store.stopRun(run.id);
    }
  });

  it('does not collide PR-feedback remediation task IDs with planner task IDs', async () => {
    const { run, service } = await createFixture({
      withWorker: true,
      planTaskId: 'PR-FEEDBACK-R1',
    });
    const planTask = store
      .listRunTasks(run.id)
      .find((task) => task.planTaskId === 'PR-FEEDBACK-R1')!;
    store.setTaskStatus(planTask.id, 'succeeded');
    github.feedback = {
      checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
      reviews: [],
      comments: [],
    };

    const result = await service.finalizeRun(run.id);

    expect(result).toMatchObject({
      status: 'remediating',
      remediation: { round: 1, planTaskId: 'PR-FEEDBACK-R1-2' },
    });
    const tasks = store.listRunTasks(run.id);
    expect(tasks).toHaveLength(2);
    const remediationTask = tasks.find((task) => task.taskKind === 'pr_remediation')!;
    expect(remediationTask).toMatchObject({
      planTaskId: 'PR-FEEDBACK-R1-2',
      taskKind: 'pr_remediation',
      remediationRound: 1,
      status: 'queued',
    });
    expect(remediationTask.id).not.toBe(planTask.id);
    expect(store.getTask(planTask.id)?.status).toBe('succeeded');
    const started = store
      .listEvents(run.id)
      .find((event) => event.type === 'run.pr_feedback.remediation_started');
    expect(started?.payload).toMatchObject({
      planTaskId: 'PR-FEEDBACK-R1-2',
      taskId: remediationTask.id,
    });
  });
});
