import { posix } from 'node:path';
import { toGitHubSshUrl } from '../../shared/repository';
import type { Project, RepoCredential, RepositoryAccessVerification } from '../../shared/types';
import { AppError, notFound, unprocessable } from '../errors';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';

const CREDENTIAL_KIND = 'ssh_deploy_key' as const;
const GIT_LS_REMOTE_TIMEOUT_MS = 60_000;

interface CredentialPaths {
  directory: string;
  privateKeyPath: string;
  publicKeyPath: string;
  knownHostsPath: string;
}

export interface RepoCredentialServiceOptions {
  store: Store;
  vm: VmCommandExecutor;
  workspaceRoot: string;
}

export interface RepositoryVerificationResult {
  credential: RepoCredential | null;
  verification: RepositoryAccessVerification;
}

export class RepoCredentialService {
  constructor(private readonly options: RepoCredentialServiceOptions) {}

  async generate(projectId: string): Promise<RepoCredential> {
    const project = this.requireProject(projectId);
    if (!project.repoUrl) {
      throw unprocessable(
        'PROJECT_REPOSITORY_MISSING',
        `Project ${projectId} has no repository configured`,
      );
    }

    const paths = this.pathsFor(projectId);
    const existing = this.options.store.getRepoCredential(projectId, CREDENTIAL_KIND);
    const script = [
      'set -e',
      `mkdir -p ${shellQuote(paths.directory)}`,
      `chmod 700 ${shellQuote(paths.directory)}`,
      `if [ ! -f ${shellQuote(paths.privateKeyPath)} ]; then`,
      `  ssh-keygen -q -t ed25519 -N "" -C ${shellQuote(`spec-lathe:${projectId}`)} -f ${shellQuote(paths.privateKeyPath)}`,
      'fi',
      `if [ ! -f ${shellQuote(paths.publicKeyPath)} ]; then`,
      `  ssh-keygen -y -f ${shellQuote(paths.privateKeyPath)} > ${shellQuote(paths.publicKeyPath)}`,
      'fi',
      `chmod 600 ${shellQuote(paths.privateKeyPath)}`,
      `chmod 644 ${shellQuote(paths.publicKeyPath)}`,
      `cat ${shellQuote(paths.publicKeyPath)}`,
    ].join('\n');

    const result = await this.options.vm.run(script);
    if (result.exitCode !== 0) {
      throw new AppError(
        502,
        'REPOSITORY_KEY_GENERATION_FAILED',
        'Could not generate the repository deploy key inside the VM',
        { stdout: result.stdout, stderr: result.stderr },
      );
    }

    const publicKey = result.stdout.trim();
    if (!publicKey) {
      throw new AppError(
        502,
        'REPOSITORY_KEY_GENERATION_FAILED',
        'The VM returned an empty deploy public key',
      );
    }

    const unchanged =
      existing !== null &&
      existing.publicKey === publicKey &&
      existing.accessLevel === project.repoAccess;
    const credential = this.options.store.upsertRepoCredential({
      projectId,
      kind: CREDENTIAL_KIND,
      accessLevel: project.repoAccess,
      vmKeyPath: paths.privateKeyPath,
      publicKey,
      status: unchanged ? existing.status : 'pending',
    });
    this.options.store.setProjectCredentialRef(projectId, credential.id);
    return credential;
  }

  async verify(projectId: string): Promise<RepositoryVerificationResult> {
    const project = this.requireProject(projectId);
    if (!project.repoUrl) {
      throw unprocessable(
        'PROJECT_REPOSITORY_MISSING',
        `Project ${projectId} has no repository configured`,
      );
    }

    const credential = this.options.store.getRepoCredential(projectId, CREDENTIAL_KIND);
    if (project.repoAccess === 'write' && !credential) {
      return this.result(project, null, {
        ok: false,
        code: 'REPOSITORY_CREDENTIAL_REQUIRED',
        message:
          'Write access requires a generated deploy key. Generate one, add it to GitHub, and verify again.',
      });
    }

    if (credential && !credential.vmKeyPath) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_CREDENTIAL_INVALID',
        message: 'The stored deploy key has no VM key path.',
      });
    }

    const paths = this.pathsFor(projectId);
    const remote = credential ? toGitHubSshUrl(project.repoUrl) : project.repoUrl;
    if (!remote) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_UNSUPPORTED_REMOTE',
        message: 'The repository remote cannot be converted to an SSH URL for deploy-key access.',
      });
    }

    const sshCommand = credential
      ? [
          'ssh',
          '-i',
          credential.vmKeyPath,
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'BatchMode=yes',
          '-o',
          'StrictHostKeyChecking=accept-new',
          '-o',
          `UserKnownHostsFile=${paths.knownHostsPath}`,
        ]
          .map(shellQuote)
          .join(' ')
      : ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new']
          .map(shellQuote)
          .join(' ');

    const script = [
      'export GIT_TERMINAL_PROMPT=0',
      `mkdir -p ${shellQuote(posix.dirname(paths.knownHostsPath))}`,
      `export GIT_SSH_COMMAND=${shellQuote(sshCommand)}`,
      `git ls-remote --exit-code --heads ${shellQuote(remote)} ${shellQuote(`refs/heads/${project.baseBranch}`)}`,
    ].join('\n');

    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await this.options.vm.run(script, { timeoutMs: GIT_LS_REMOTE_TIMEOUT_MS });
    } catch (error) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_VERIFY_FAILED',
        message: `Could not run git ls-remote inside the VM: ${errorMessage(error)}`,
      });
    }

    const branchRef = `refs/heads/${project.baseBranch}`;
    const ok =
      result.exitCode === 0 &&
      result.stdout
        .split('\n')
        .map((line) => line.trim())
        .some((line) => line.split('\t')[1] === branchRef);
    const code = ok
      ? 'REPOSITORY_ACCESS_OK'
      : result.exitCode === 2
        ? 'REPOSITORY_BRANCH_NOT_FOUND'
        : 'REPOSITORY_ACCESS_DENIED';
    const message = ok
      ? `Repository access verified for branch ${project.baseBranch}.`
      : result.exitCode === 2
        ? `The repository is accessible, but branch ${project.baseBranch} was not found.`
        : result.stderr.trim() || `git ls-remote failed with exit code ${result.exitCode}.`;

    let updatedCredential = credential;
    if (credential && result.exitCode !== 2) {
      updatedCredential = this.options.store.updateRepoCredentialStatus(
        credential.id,
        ok ? 'verified' : 'error',
      );
    }
    if (updatedCredential && project.credentialRef !== updatedCredential.id) {
      this.options.store.setProjectCredentialRef(projectId, updatedCredential.id);
    }

    return {
      credential: updatedCredential,
      verification: {
        ok,
        code,
        message,
        branch: project.baseBranch,
        remote,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    };
  }

  private pathsFor(projectId: string): CredentialPaths {
    const directory = posix.join(
      this.options.workspaceRoot,
      '.spec-lathe',
      'credentials',
      projectId,
    );
    return {
      directory,
      privateKeyPath: posix.join(directory, 'id_ed25519'),
      publicKeyPath: posix.join(directory, 'id_ed25519.pub'),
      knownHostsPath: posix.join(
        this.options.workspaceRoot,
        '.spec-lathe',
        'known_hosts',
        'github',
      ),
    };
  }

  private requireProject(projectId: string): Project {
    const project = this.options.store.getProject(projectId);
    if (!project) throw notFound('PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    return project;
  }

  private result(
    project: Project,
    credential: RepoCredential | null,
    verification: Omit<RepositoryAccessVerification, 'branch' | 'remote'>,
  ): RepositoryVerificationResult {
    return {
      credential,
      verification: {
        ...verification,
        branch: project.baseBranch,
        remote: project.repoUrl ?? '',
      },
    };
  }
}
