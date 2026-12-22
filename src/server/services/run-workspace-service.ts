import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { toGitHubHttpsUrl, toGitHubSshUrl } from '../../shared/repository';
import type {
  Project,
  RunRepositorySnapshot,
  RunWorkspace,
  RunWorkspaceCloneStatus,
} from '../../shared/types';
import { AppError, notFound, unprocessable } from '../errors';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';
import { credentialPathsFor } from './credential-paths';
import {
  buildDefaultGitSshCommand,
  buildGitPatEnvironment,
  buildGitSshCommand,
  githubKnownHostsPath,
} from './git-remote';

export interface RunWorkspaceProvisioner {
  provision(runId: string): Promise<RunWorkspace>;
}

export interface RunWorkspaceServiceOptions {
  store: Store;
  vm: VmCommandExecutor;
  workspaceRoot: string;
}

interface RepositorySource {
  repoUrl: string;
  baseBranch: string;
  repoAccess: 'read' | 'write';
  credentialRef: string | null;
}

const WORKSPACE_CLONE_TIMEOUT_MS = 10 * 60_000;

export class RunWorkspaceService implements RunWorkspaceProvisioner {
  constructor(private readonly options: RunWorkspaceServiceOptions) {}

  async provision(runId: string): Promise<RunWorkspace> {
    const run = this.options.store.getRun(runId);
    if (!run) throw notFound('RUN_NOT_FOUND', `Run not found: ${runId}`);

    const project = this.options.store.getProject(run.projectId);
    const repository = this.repositoryFor(run.repository, project);
    if (!repository) {
      throw unprocessable(
        'PROJECT_REPOSITORY_MISSING',
        `Run ${runId} has no target repository configured`,
      );
    }

    const existing = this.options.store.getRunWorkspace(runId);
    if (existing?.cloneStatus === 'ready') return existing;

    const runDirectory = posix.join(this.options.workspaceRoot, 'runs', runId);
    const workspacePath = posix.join(runDirectory, 'repo');
    const temporaryPath = `${workspacePath}.tmp-${randomUUID().slice(0, 8)}`;
    const credential = repository.credentialRef
      ? this.options.store.getRepoCredentialById(repository.credentialRef)
      : null;

    if (repository.repoAccess === 'write' && !credential) {
      throw unprocessable(
        'REPOSITORY_CREDENTIAL_REQUIRED',
        `Run ${runId} needs a repository credential before a write-access workspace can be provisioned`,
      );
    }
    if (credential && credential.status !== 'verified') {
      throw unprocessable(
        'REPOSITORY_CREDENTIAL_REQUIRED',
        `Run ${runId} needs a verified repository credential before its workspace can be provisioned`,
      );
    }
    if (credential && !credential.vmKeyPath) {
      throw unprocessable(
        'REPOSITORY_CREDENTIAL_INVALID',
        `The repository credential for run ${runId} has no VM secret path`,
      );
    }

    let remote = repository.repoUrl;
    let sshCommand = buildDefaultGitSshCommand();
    let patEnvironment: string | null = null;
    if (credential?.kind === 'pat') {
      const httpsRemote = toGitHubHttpsUrl(repository.repoUrl);
      if (!httpsRemote) {
        throw unprocessable(
          'REPOSITORY_UNSUPPORTED_REMOTE',
          `The repository remote for run ${runId} cannot be converted to an HTTPS URL for PAT access`,
        );
      }
      remote = httpsRemote;
      const paths = credentialPathsFor(this.options.workspaceRoot, credential.projectId);
      patEnvironment = buildGitPatEnvironment(paths.gitAskPassPath);
    } else if (credential) {
      const sshRemote = toGitHubSshUrl(repository.repoUrl);
      if (!sshRemote) {
        throw unprocessable(
          'REPOSITORY_UNSUPPORTED_REMOTE',
          `The repository remote for run ${runId} cannot be converted to an SSH URL`,
        );
      }
      remote = sshRemote;
      sshCommand = buildGitSshCommand(
        credential.vmKeyPath,
        githubKnownHostsPath(this.options.workspaceRoot),
      );
    }

    this.options.store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: repository.repoUrl,
      baseBranch: repository.baseBranch,
      baseCommit: null,
      vmWorkspacePath: workspacePath,
      cloneStatus: 'cloning',
    });
    this.options.store.appendEvent({
      runId,
      type: 'run.workspace.started',
      payload: {
        path: workspacePath,
        repoUrl: repository.repoUrl,
        baseBranch: repository.baseBranch,
      },
    });

    const authSetup =
      patEnvironment !== null
        ? [patEnvironment]
        : [
            'export GIT_TERMINAL_PROMPT=0',
            `mkdir -p ${shellQuote(posix.dirname(githubKnownHostsPath(this.options.workspaceRoot)))}`,
            `export GIT_SSH_COMMAND=${shellQuote(sshCommand)}`,
          ];
    const script = [
      'set -e',
      `mkdir -p ${shellQuote(runDirectory)}`,
      `if [ -e ${shellQuote(workspacePath)} ]; then echo WORKSPACE_EXISTS; exit 3; fi`,
      ...authSetup,
      `git clone --branch ${shellQuote(repository.baseBranch)} --single-branch ${shellQuote(remote)} ${shellQuote(temporaryPath)}`,
      `git -C ${shellQuote(temporaryPath)} config user.name ${shellQuote('Spec Lathe')}`,
      `git -C ${shellQuote(temporaryPath)} config user.email ${shellQuote('spec-lathe@localhost')}`,
      `git -C ${shellQuote(temporaryPath)} rev-parse HEAD`,
      `mv ${shellQuote(temporaryPath)} ${shellQuote(workspacePath)}`,
    ].join('\n');

    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await this.options.vm.run(script, { timeoutMs: WORKSPACE_CLONE_TIMEOUT_MS });
    } catch (error) {
      const message = errorMessage(error);
      this.recordFailure(runId, repository, workspacePath, message);
      throw error;
    }

    if (result.exitCode === 3 || result.stdout.includes('WORKSPACE_EXISTS')) {
      const message = `Run workspace already exists at ${workspacePath}; inspect or remove it manually before retrying`;
      this.recordFailure(runId, repository, workspacePath, message, result);
      throw new AppError(409, 'RUN_WORKSPACE_EXISTS', message, {
        path: workspacePath,
      });
    }

    const baseCommit = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);

    if (result.exitCode !== 0 || !baseCommit || !/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
      const message =
        result.stderr.trim() ||
        `git clone failed with exit code ${result.exitCode} or returned no base commit`;
      this.recordFailure(runId, repository, workspacePath, message, result);
      throw new AppError(502, 'RUN_WORKSPACE_CLONE_FAILED', message, {
        path: workspacePath,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    const workspace = this.options.store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: repository.repoUrl,
      baseBranch: repository.baseBranch,
      baseCommit,
      vmWorkspacePath: workspacePath,
      cloneStatus: 'ready',
    });
    this.options.store.appendEvent({
      runId,
      type: 'run.workspace.ready',
      payload: {
        path: workspacePath,
        baseCommit,
      },
    });
    return workspace;
  }

  private repositoryFor(
    snapshot: RunRepositorySnapshot | null,
    project: Project | null,
  ): RepositorySource | null {
    if (snapshot) {
      return {
        repoUrl: snapshot.repoUrl,
        baseBranch: snapshot.baseBranch,
        repoAccess: snapshot.repoAccess,
        credentialRef: snapshot.credentialRef,
      };
    }
    if (!project?.repoUrl) return null;
    return {
      repoUrl: project.repoUrl,
      baseBranch: project.baseBranch,
      repoAccess: project.repoAccess,
      credentialRef: project.credentialRef,
    };
  }

  private recordFailure(
    runId: string,
    repository: RepositorySource,
    workspacePath: string,
    message: string,
    result?: { stdout: string; stderr: string; exitCode: number },
  ): void {
    this.persistStatus(runId, repository, workspacePath, 'error', null);
    this.options.store.appendEvent({
      runId,
      type: 'run.workspace.failed',
      payload: {
        path: workspacePath,
        error: message,
        exitCode: result?.exitCode ?? null,
        stdout: result?.stdout ?? null,
        stderr: result?.stderr ?? null,
      },
    });
  }

  private persistStatus(
    runId: string,
    repository: RepositorySource,
    workspacePath: string,
    status: RunWorkspaceCloneStatus,
    baseCommit: string | null,
  ): RunWorkspace {
    return this.options.store.upsertRunWorkspace({
      runId,
      vmInstanceId: null,
      repoUrl: repository.repoUrl,
      baseBranch: repository.baseBranch,
      baseCommit,
      vmWorkspacePath: workspacePath,
      cloneStatus: status,
    });
  }
}
