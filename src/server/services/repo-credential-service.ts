import { posix } from 'node:path';
import {
  isValidGitHubPatToken,
  parseGitHubRepository,
  toGitHubHttpsUrl,
  toGitHubSshUrl,
  type RepoPullRequestAccess,
} from '../../shared/repository';
import type { Project, RepoCredential, RepositoryAccessVerification } from '../../shared/types';
import { AppError, notFound, unprocessable } from '../errors';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';
import { credentialPathsFor } from './credential-paths';
import {
  buildDefaultGitSshCommand,
  buildGitHubApiCommand,
  buildGitPatEnvironment,
  buildGitSshCommand,
  buildPatAskPassScript,
  buildPatGitHubApiHelperScript,
  parseGitHubApiOutput,
} from './git-remote';

const DEPLOY_KEY_KIND = 'ssh_deploy_key' as const;
const PAT_KIND = 'pat' as const;
const GIT_LS_REMOTE_TIMEOUT_MS = 60_000;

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

    const paths = credentialPathsFor(this.options.workspaceRoot, projectId);
    const existing = this.options.store.getRepoCredential(projectId, DEPLOY_KEY_KIND);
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
      kind: DEPLOY_KEY_KIND,
      accessLevel: project.repoAccess,
      vmKeyPath: paths.privateKeyPath,
      publicKey,
      status: unchanged ? existing.status : 'pending',
      pullRequestAccess: 'not_applicable',
    });
    this.options.store.setProjectCredentialRef(projectId, credential.id);
    return credential;
  }

  /**
   * Stores a fine-grained GitHub PAT in the VM over stdin (never in argv,
   * SQLite, events, or logs) and records only its VM path and metadata.
   */
  async configurePat(projectId: string, rawToken: string): Promise<RepoCredential> {
    const project = this.requireProject(projectId);
    if (!project.repoUrl) {
      throw unprocessable(
        'PROJECT_REPOSITORY_MISSING',
        `Project ${projectId} has no repository configured`,
      );
    }
    const token = rawToken.trim();
    if (!isValidGitHubPatToken(token)) {
      throw unprocessable(
        'REPOSITORY_PAT_INVALID',
        'Enter a fine-grained GitHub personal access token beginning with github_pat_',
      );
    }

    const paths = credentialPathsFor(this.options.workspaceRoot, projectId);
    const askPassScript = buildPatAskPassScript(paths.tokenPath);
    const apiHelperScript = buildPatGitHubApiHelperScript(paths.tokenPath);
    const script = [
      'set -e',
      'umask 077',
      `mkdir -p ${shellQuote(paths.directory)}`,
      `chmod 700 ${shellQuote(paths.directory)}`,
      `tmp=${shellQuote(`${paths.tokenPath}.tmp`)}`,
      'trap \'rm -f "$tmp"\' EXIT',
      'rm -f "$tmp"',
      'cat > "$tmp"',
      '[ -s "$tmp" ] || { echo EMPTY_TOKEN >&2; exit 4; }',
      `chmod 600 "$tmp"`,
      `mv "$tmp" ${shellQuote(paths.tokenPath)}`,
      `cat > ${shellQuote(paths.gitAskPassPath)} <<'SPEC_LATHE_ASKPASS'`,
      askPassScript.trimEnd(),
      'SPEC_LATHE_ASKPASS',
      `chmod 700 ${shellQuote(paths.gitAskPassPath)}`,
      `cat > ${shellQuote(paths.githubApiHelperPath)} <<'SPEC_LATHE_GITHUB_API'`,
      apiHelperScript.trimEnd(),
      'SPEC_LATHE_GITHUB_API',
      `chmod 700 ${shellQuote(paths.githubApiHelperPath)}`,
      'echo PAT_CONFIGURED',
    ].join('\n');

    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await this.options.vm.run(script, {
        timeoutMs: GIT_LS_REMOTE_TIMEOUT_MS,
        input: token,
      });
    } catch (error) {
      throw new AppError(
        502,
        'REPOSITORY_PAT_CONFIGURATION_FAILED',
        `Could not store the GitHub token inside the VM: ${errorMessage(error)}`,
      );
    }
    if (result.exitCode !== 0 || !result.stdout.includes('PAT_CONFIGURED')) {
      throw new AppError(
        502,
        'REPOSITORY_PAT_CONFIGURATION_FAILED',
        'Could not store the GitHub token inside the VM',
        {
          exitCode: result.exitCode,
          stderr: result.stderr,
          stdout: result.stdout,
        },
      );
    }

    const credential = this.options.store.upsertRepoCredential({
      projectId,
      kind: PAT_KIND,
      accessLevel: project.repoAccess,
      vmKeyPath: paths.tokenPath,
      publicKey: '',
      status: 'pending',
      pullRequestAccess: 'unchecked',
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

    const credential = this.options.store.getRepoCredential(projectId, DEPLOY_KEY_KIND);
    if (project.repoAccess === 'write' && !credential) {
      return this.result(project, null, {
        ok: false,
        code: 'REPOSITORY_CREDENTIAL_REQUIRED',
        message:
          'Write access requires a generated deploy key or a verified fine-grained GitHub PAT. Configure one and verify again.',
      });
    }

    if (credential && !credential.vmKeyPath) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_CREDENTIAL_INVALID',
        message: 'The stored deploy key has no VM key path.',
      });
    }

    const paths = credentialPathsFor(this.options.workspaceRoot, projectId);
    const remote = credential ? toGitHubSshUrl(project.repoUrl) : project.repoUrl;
    if (!remote) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_UNSUPPORTED_REMOTE',
        message: 'The repository remote cannot be converted to an SSH URL for deploy-key access.',
      });
    }

    const sshCommand = credential
      ? buildGitSshCommand(credential.vmKeyPath, paths.knownHostsPath)
      : buildDefaultGitSshCommand();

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
        undefined,
        project.repoAccess,
      );
    }
    // Do not silently switch an active PAT credential back to the deploy key
    // just because the deploy key was re-verified.
    if (updatedCredential && !project.credentialRef) {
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

  async verifyPat(projectId: string): Promise<RepositoryVerificationResult> {
    const project = this.requireProject(projectId);
    if (!project.repoUrl) {
      throw unprocessable(
        'PROJECT_REPOSITORY_MISSING',
        `Project ${projectId} has no repository configured`,
      );
    }
    const credential = this.options.store.getRepoCredential(projectId, PAT_KIND);
    if (!credential) {
      return this.result(project, null, {
        ok: false,
        code: 'REPOSITORY_CREDENTIAL_REQUIRED',
        message:
          'Configure a fine-grained GitHub PAT with Metadata read, Contents read/write, and Pull requests read/write permissions.',
        pullRequestAccess: 'unchecked',
      });
    }
    if (!credential.vmKeyPath) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_CREDENTIAL_INVALID',
        message: 'The stored GitHub token has no VM secret path.',
        pullRequestAccess: credential.pullRequestAccess,
      });
    }

    const paths = credentialPathsFor(this.options.workspaceRoot, projectId);
    const httpsRemote = toGitHubHttpsUrl(project.repoUrl);
    if (!httpsRemote) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_UNSUPPORTED_REMOTE',
        message: 'The repository remote cannot be converted to an HTTPS URL for PAT access.',
        pullRequestAccess: credential.pullRequestAccess,
      });
    }

    const branchRef = `refs/heads/${project.baseBranch}`;
    const gitScript = [
      buildGitPatEnvironment(paths.gitAskPassPath),
      `git ls-remote --exit-code --heads ${shellQuote(httpsRemote)} ${shellQuote(branchRef)}`,
    ].join('\n');

    let gitResult: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      gitResult = await this.options.vm.run(gitScript, { timeoutMs: GIT_LS_REMOTE_TIMEOUT_MS });
    } catch (error) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_VERIFY_FAILED',
        message: `Could not run git ls-remote inside the VM: ${errorMessage(error)}`,
        pullRequestAccess: credential.pullRequestAccess,
      });
    }

    const gitOk =
      gitResult.exitCode === 0 &&
      gitResult.stdout
        .split('\n')
        .map((line) => line.trim())
        .some((line) => line.split('\t')[1] === branchRef);
    if (!gitOk) {
      const branchMissing = gitResult.exitCode === 2;
      const verification = {
        ok: false,
        code: branchMissing ? 'REPOSITORY_BRANCH_NOT_FOUND' : 'REPOSITORY_ACCESS_DENIED',
        message: branchMissing
          ? `The repository is accessible, but branch ${project.baseBranch} was not found.`
          : gitResult.stderr.trim() || `git ls-remote failed with exit code ${gitResult.exitCode}.`,
        branch: project.baseBranch,
        remote: httpsRemote,
        pullRequestAccess: branchMissing ? credential.pullRequestAccess : ('unavailable' as const),
        stdout: gitResult.stdout,
        stderr: gitResult.stderr,
      };
      if (!branchMissing) {
        const updated = this.options.store.updateRepoCredentialStatus(
          credential.id,
          'error',
          'unavailable',
          project.repoAccess,
        );
        return {
          credential: updated,
          verification: { ...verification, pullRequestAccess: updated.pullRequestAccess },
        };
      }
      return { credential, verification };
    }

    const parsedRepository = parseGitHubRepository(project.repoUrl);
    if (!parsedRepository) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_UNSUPPORTED_REMOTE',
        message: 'The GitHub repository owner and name could not be determined.',
        pullRequestAccess: credential.pullRequestAccess,
      });
    }
    const repoPath = `/repos/${encodeURIComponent(parsedRepository.owner)}/${encodeURIComponent(parsedRepository.repo)}`;

    let repoOutput: ReturnType<typeof parseGitHubApiOutput>;
    let pullsOutput: ReturnType<typeof parseGitHubApiOutput>;
    try {
      const [repoResult, pullsResult] = await Promise.all([
        this.options.vm.run(buildGitHubApiCommand(paths.githubApiHelperPath, 'GET', repoPath), {
          timeoutMs: GIT_LS_REMOTE_TIMEOUT_MS,
        }),
        this.options.vm.run(
          buildGitHubApiCommand(
            paths.githubApiHelperPath,
            'GET',
            `${repoPath}/pulls?state=all&per_page=1`,
          ),
          { timeoutMs: GIT_LS_REMOTE_TIMEOUT_MS },
        ),
      ]);
      if (repoResult.exitCode !== 0 || pullsResult.exitCode !== 0) {
        return this.result(project, credential, {
          ok: false,
          code: 'REPOSITORY_VERIFY_FAILED',
          message:
            repoResult.stderr.trim() ||
            pullsResult.stderr.trim() ||
            'GitHub API permission verification failed inside the VM.',
          pullRequestAccess: 'unavailable',
        });
      }
      repoOutput = parseGitHubApiOutput(repoResult.stdout);
      pullsOutput = parseGitHubApiOutput(pullsResult.stdout);
    } catch (error) {
      return this.result(project, credential, {
        ok: false,
        code: 'REPOSITORY_VERIFY_FAILED',
        message: `Could not verify GitHub API permissions inside the VM: ${errorMessage(error)}`,
        pullRequestAccess: 'unavailable',
      });
    }

    const repoBody =
      typeof repoOutput.body === 'object' && repoOutput.body !== null
        ? (repoOutput.body as { permissions?: { pull?: unknown; push?: unknown } })
        : null;
    const canPull =
      repoBody !== null && repoBody.permissions?.pull !== false && repoOutput.status === 200;
    const canPush = repoBody?.permissions?.push === true && repoOutput.status === 200;
    const prEndpointOk = pullsOutput.status === 200 && Array.isArray(pullsOutput.body);
    const pullRequestAccess: RepoPullRequestAccess =
      project.repoAccess === 'write'
        ? prEndpointOk && canPush
          ? 'verified'
          : 'unavailable'
        : 'not_applicable';
    const accessOk = project.repoAccess === 'write' ? canPush : canPull;

    if (!accessOk) {
      const updated = this.options.store.updateRepoCredentialStatus(
        credential.id,
        'error',
        pullRequestAccess,
        project.repoAccess,
      );
      return {
        credential: updated,
        verification: {
          ok: false,
          code:
            repoOutput.status === 401 || repoOutput.status === 403 || repoOutput.status === 404
              ? 'REPOSITORY_ACCESS_DENIED'
              : 'REPOSITORY_PERMISSION_INSUFFICIENT',
          message:
            repoOutput.status !== 200
              ? `GitHub repository permission check failed with HTTP ${repoOutput.status}.`
              : project.repoAccess === 'write'
                ? 'The GitHub token does not have Contents write permission for this repository.'
                : 'The GitHub token cannot read this repository.',
          branch: project.baseBranch,
          remote: httpsRemote,
          pullRequestAccess,
        },
      };
    }

    if (project.repoAccess === 'write' && pullRequestAccess !== 'verified') {
      const updated = this.options.store.updateRepoCredentialStatus(
        credential.id,
        'error',
        'unavailable',
        project.repoAccess,
      );
      return {
        credential: updated,
        verification: {
          ok: false,
          code: 'REPOSITORY_PR_PERMISSION_MISSING',
          message:
            'The GitHub token needs Pull requests read/write permission (and Contents write) for PR automation.',
          branch: project.baseBranch,
          remote: httpsRemote,
          pullRequestAccess: 'unavailable',
        },
      };
    }

    const updated = this.options.store.updateRepoCredentialStatus(
      credential.id,
      'verified',
      pullRequestAccess,
      project.repoAccess,
    );
    if (project.credentialRef !== updated.id) {
      this.options.store.setProjectCredentialRef(projectId, updated.id);
    }
    return {
      credential: updated,
      verification: {
        ok: true,
        code: 'REPOSITORY_ACCESS_OK',
        message:
          pullRequestAccess === 'verified'
            ? `Repository and pull request access verified for branch ${project.baseBranch}.`
            : `Repository access verified for branch ${project.baseBranch}.`,
        branch: project.baseBranch,
        remote: httpsRemote,
        pullRequestAccess,
        stdout: gitResult.stdout,
      },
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
