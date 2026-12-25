import { effectiveIntegrationPolicy, isAutoMergeAllowed } from '../../shared/remediation';
import type { IntegrationPolicy, Plan } from '../../shared/plan';
import type {
  PullRequestFeedback,
  PullRequestRemediationInfo,
  RepoCredential,
  Run,
  RunIntegrationResult,
} from '../../shared/types';
import { parseGitHubRepository, toGitHubHttpsUrl } from '../../shared/repository';
import { notFound } from '../errors';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';
import { credentialPathsFor } from './credential-paths';
import { buildGitPatEnvironment } from './git-remote';
import {
  analyzePullRequestFeedback,
  buildPrFeedbackRemediationTaskInput,
  findExistingPrFeedbackTask,
  loadPrFeedbackRemediationState,
  MAX_PR_FEEDBACK_REMEDIATION_ROUNDS,
  nextPrFeedbackRemediationPlanTaskId,
  selectPrFeedbackRemediationRole,
  serializePrFeedbackIssue,
} from './pr-feedback-remediation';
import {
  GitHubApiError,
  VmGitHubClient,
  type GitHubClient,
  type GitHubPullRequestInfo,
} from './github-client';
import type { TaskIntegrator } from './integration-service';
import {
  integrationBranchName,
  taskBranchName,
  type TaskWorktreeCleaner,
} from './worktree-service';

export interface RunFinalizer {
  finalizeRun(runId: string): Promise<RunIntegrationResult>;
}

export interface GitHubClientFactoryInput {
  projectId: string;
  credential: RepoCredential;
  workspaceRoot: string;
}

export interface RunFinalizationServiceOptions {
  store: Store;
  vm: VmCommandExecutor;
  workspaceRoot: string;
  githubClientFactory?: (input: GitHubClientFactoryInput) => GitHubClient;
  worktreeCleaner?: TaskWorktreeCleaner;
  integrator?: TaskIntegrator;
}

const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/i;
const HEAD_TIMEOUT_MS = 60_000;
const PUSH_TIMEOUT_MS = 2 * 60_000;
const LS_REMOTE_TIMEOUT_MS = 60_000;

function redactSecrets(message: string): string {
  return message.replace(/github_pat_[A-Za-z0-9_-]+/g, '[redacted]');
}

function pullRequestTitle(run: Run, plan: Plan): string {
  const suffix = plan.summary.trim() || 'Implementation';
  return `Spec Lathe run ${run.id.slice(0, 8)}: ${suffix}`.slice(0, 200);
}

function pullRequestBody(input: {
  run: Run;
  plan: Plan;
  policy: IntegrationPolicy;
  integrationBranch: string;
  baseBranch: string;
  headCommit: string;
  tasks: { planTaskId: string; title: string; status: string }[];
}): string {
  const tasks =
    input.tasks.length > 0
      ? input.tasks.map((task) => `- ${task.planTaskId}: ${task.title} (${task.status})`).join('\n')
      : '- No persisted tasks';
  return [
    `Spec Lathe run \`${input.run.id}\``,
    '',
    input.plan.summary,
    '',
    '### Integration',
    `- Effective policy: ${input.policy}`,
    `- Branch: \`${input.integrationBranch}\` → \`${input.baseBranch}\``,
    `- Plan version: v${input.plan.version}`,
    `- Head commit: \`${input.headCommit}\``,
    '',
    '### Tasks',
    tasks,
  ].join('\n');
}

/**
 * Deterministic orchestrator-owned finalization: pushes the integration
 * branch, creates/updates the GitHub pull request, fetches PR feedback, and
 * merges under the approved effective integration policy. Every external side
 * effect has a persisted idempotency record and is reconciled against remote
 * state before retrying.
 */
export class RunFinalizationService implements RunFinalizer {
  constructor(private readonly options: RunFinalizationServiceOptions) {}

  async finalizeRun(runId: string): Promise<RunIntegrationResult> {
    const run = this.options.store.getRun(runId);
    if (!run) throw notFound('RUN_NOT_FOUND', `Run not found: ${runId}`);
    const plan = this.options.store.getPlan(runId);
    const workspace = this.options.store.getRunWorkspace(runId);
    const policy = effectiveIntegrationPolicy(
      plan?.integrationPolicy ?? 'review',
      run.remediationDecision,
    );
    const autoMergeAllowed = isAutoMergeAllowed(
      plan?.integrationPolicy ?? 'review',
      run.remediationDecision,
    );
    const integrationBranch = integrationBranchName(runId);
    const baseBranch = run.repository?.baseBranch ?? workspace?.baseBranch ?? '';
    const baseResult: RunIntegrationResult = {
      policy,
      autoMergeAllowed,
      status: 'blocked',
      branch: integrationBranch,
      baseBranch,
      headCommit: null,
      prNumber: null,
      prUrl: null,
      prState: null,
      mergeCommit: null,
      error: null,
      feedback: null,
    };

    const block = (
      error: string,
      patch: Partial<RunIntegrationResult> = {},
    ): RunIntegrationResult => {
      const result: RunIntegrationResult = {
        ...baseResult,
        ...patch,
        status: 'blocked',
        error: redactSecrets(error),
      };
      this.options.store.appendEvent({
        runId,
        type: 'run.integration.blocked',
        payload: result,
      });
      return result;
    };

    const complete = (result: RunIntegrationResult): RunIntegrationResult => {
      this.options.store.appendEvent({
        runId,
        type: 'run.integration.completed',
        payload: result,
      });
      return result;
    };

    try {
      if (!plan) return block('Run has no approved plan to integrate');
      if (!workspace || workspace.cloneStatus !== 'ready') {
        return block('Run workspace is not ready for integration');
      }
      if (!baseBranch) return block('Run has no base branch configured for integration');

      const integration = this.options.store.getRunWorktree(runId, integrationBranch);
      if (!integration || integration.status !== 'ready') {
        return block('Run integration worktree is not ready for integration');
      }

      const project = this.options.store.getProject(run.projectId);
      const repoAccess = run.repository?.repoAccess ?? project?.repoAccess ?? null;
      if (repoAccess !== 'write') {
        return block(
          'Repository access for this run is read-only. Write access is required before the orchestrator can push branches, create pull requests, or merge.',
        );
      }

      const repoUrl = run.repository?.repoUrl ?? workspace.repoUrl;
      const parsedRepository = parseGitHubRepository(repoUrl);
      const httpsRemote = toGitHubHttpsUrl(repoUrl);
      if (!parsedRepository || !httpsRemote) {
        return block('Run repository URL is not a supported GitHub remote');
      }

      // Prefer a PAT captured in the run snapshot, but allow a project PAT
      // configured after a deploy-key-snapshotted run was created.
      const snapshottedCredential = run.repository?.credentialRef
        ? this.options.store.getRepoCredentialById(run.repository.credentialRef)
        : null;
      const credential =
        snapshottedCredential?.kind === 'pat' && snapshottedCredential.projectId === run.projectId
          ? snapshottedCredential
          : this.options.store.getRepoCredential(run.projectId, 'pat');
      if (!credential || credential.kind !== 'pat') {
        return block(
          'PR integration requires a verified fine-grained GitHub PAT. Configure and verify one for the project, then retry execution.',
        );
      }
      if (credential.status !== 'verified' || !credential.vmKeyPath) {
        return block(
          'The project GitHub PAT must be verified before push, pull request, and merge operations. Verify the PAT, then retry execution.',
        );
      }
      if (credential.accessLevel !== 'write') {
        return block(
          'The verified GitHub PAT is not authorized for write access. Verify a write-capable PAT, then retry execution.',
        );
      }

      const recoveryError = await this.reconcileSucceededTaskWorktrees(runId);
      if (recoveryError) return block(recoveryError);

      const paths = credentialPathsFor(this.options.workspaceRoot, credential.projectId);
      const patEnvironment = buildGitPatEnvironment(paths.gitAskPassPath);

      const headResult = await this.options.vm.run(
        `git -C ${shellQuote(integration.path)} rev-parse HEAD`,
        { timeoutMs: HEAD_TIMEOUT_MS },
      );
      const headCommit = headResult.stdout.trim();
      if (headResult.exitCode !== 0 || !COMMIT_PATTERN.test(headCommit)) {
        return block(
          headResult.stderr.trim() ||
            'Could not resolve the integration branch HEAD commit before pushing',
        );
      }

      const pushKey = `push:${runId}:${integrationBranch}:${headCommit}`;
      let pushOperation = this.options.store.getGitOperationByKey(pushKey);
      const newPushOperation = pushOperation === null;
      if (!pushOperation) {
        pushOperation = this.options.store.beginGitOperation({
          runId,
          kind: 'push',
          sourceBranch: integrationBranch,
          targetBranch: integrationBranch,
          sourceCommit: headCommit,
          idempotencyKey: pushKey,
          status: 'running',
          metadata: { remote: httpsRemote },
        });
      }

      let pushed = pushOperation.status === 'succeeded';
      if (!pushed && !newPushOperation) {
        const remote = await this.remoteBranchSha(httpsRemote, integrationBranch, patEnvironment);
        if (remote.error) {
          pushOperation = this.options.store.updateGitOperation(pushOperation.id, {
            status: 'failed',
            error: redactSecrets(remote.error),
          });
          return block(`Could not inspect remote branch ${integrationBranch}: ${remote.error}`, {
            headCommit,
          });
        }
        if (remote.sha === headCommit) {
          pushOperation = this.options.store.updateGitOperation(pushOperation.id, {
            status: 'succeeded',
            targetCommit: headCommit,
            error: null,
            metadata: { ...pushOperation.metadata, remote: httpsRemote, recovered: true },
          });
          pushed = true;
        }
      }

      if (!pushed) {
        if (pushOperation.status !== 'running') {
          pushOperation = this.options.store.updateGitOperation(pushOperation.id, {
            status: 'running',
            error: null,
          });
        }
        const pushResult = await this.options.vm.run(
          [
            patEnvironment,
            `git -C ${shellQuote(integration.path)} push ${shellQuote(
              httpsRemote,
            )} HEAD:${shellQuote(`refs/heads/${integrationBranch}`)}`,
          ].join('\n'),
          { timeoutMs: PUSH_TIMEOUT_MS },
        );
        if (pushResult.exitCode !== 0) {
          const message = redactSecrets(
            pushResult.stderr.trim() ||
              pushResult.stdout.trim() ||
              `git push failed with exit code ${pushResult.exitCode}`,
          );
          this.options.store.updateGitOperation(pushOperation.id, {
            status: 'failed',
            error: message,
          });
          return block(`Push to ${integrationBranch} failed: ${message}`, { headCommit });
        }
        pushOperation = this.options.store.updateGitOperation(pushOperation.id, {
          status: 'succeeded',
          targetCommit: headCommit,
          error: null,
          metadata: { ...pushOperation.metadata, remote: httpsRemote },
        });
      }

      const client = this.clientFor(credential);
      const title = pullRequestTitle(run, plan);
      const body = pullRequestBody({
        run,
        plan,
        policy,
        integrationBranch,
        baseBranch,
        headCommit,
        tasks: this.options.store.listRunTasks(runId),
      });

      const prCreateKey = `pr_create:${runId}:${integrationBranch}:${baseBranch}`;
      let prOperation = this.options.store.getGitOperationByKey(prCreateKey);
      let pr: GitHubPullRequestInfo | null = null;
      if (prOperation?.prNumber) {
        try {
          pr = await client.getPullRequest({
            owner: parsedRepository.owner,
            repo: parsedRepository.repo,
            number: prOperation.prNumber,
          });
        } catch (error) {
          if (!(error instanceof GitHubApiError && error.status === 404)) {
            return block(
              `Could not read pull request #${prOperation.prNumber}: ${errorMessage(error)}`,
              {
                headCommit,
                prNumber: prOperation.prNumber,
                prUrl: prOperation.prUrl,
              },
            );
          }
        }
      }
      if (!pr) {
        try {
          pr = await client.findOpenPullRequest({
            owner: parsedRepository.owner,
            repo: parsedRepository.repo,
            headBranch: integrationBranch,
            baseBranch,
          });
        } catch (error) {
          return block(`Could not look up an existing pull request: ${errorMessage(error)}`, {
            headCommit,
          });
        }
      }

      let created = false;
      if (!pr) {
        if (!prOperation) {
          prOperation = this.options.store.beginGitOperation({
            runId,
            kind: 'pr_create',
            sourceBranch: integrationBranch,
            targetBranch: baseBranch,
            sourceCommit: headCommit,
            idempotencyKey: prCreateKey,
            status: 'running',
            metadata: { title },
          });
        } else {
          prOperation = this.options.store.updateGitOperation(prOperation.id, {
            status: 'running',
            error: null,
          });
        }
        try {
          pr = await client.createPullRequest({
            owner: parsedRepository.owner,
            repo: parsedRepository.repo,
            headBranch: integrationBranch,
            baseBranch,
            title,
            body,
          });
          created = true;
        } catch (error) {
          if (error instanceof GitHubApiError && error.status === 422) {
            const existing = await client
              .findOpenPullRequest({
                owner: parsedRepository.owner,
                repo: parsedRepository.repo,
                headBranch: integrationBranch,
                baseBranch,
              })
              .catch(() => null);
            if (existing) pr = existing;
          }
          if (!pr) {
            const message = `Pull request creation failed: ${errorMessage(error)}`;
            this.options.store.updateGitOperation(prOperation.id, {
              status: 'failed',
              error: redactSecrets(message),
            });
            return block(message, { headCommit });
          }
        }
      }
      const mismatch = this.pullRequestMismatch(pr, headCommit, integrationBranch, baseBranch);
      if (mismatch) {
        const blockedFields = {
          headCommit,
          prNumber: pr.number,
          prUrl: pr.htmlUrl,
          prState: pr.merged ? ('merged' as const) : pr.state,
        };
        if (!prOperation) {
          prOperation = this.options.store.beginGitOperation({
            runId,
            kind: 'pr_create',
            sourceBranch: integrationBranch,
            targetBranch: baseBranch,
            sourceCommit: headCommit,
            idempotencyKey: prCreateKey,
            status: 'failed',
            prNumber: pr.number,
            prUrl: pr.htmlUrl,
            error: redactSecrets(mismatch),
            metadata: { recovered: true, mismatch: true },
          });
        } else {
          prOperation = this.options.store.updateGitOperation(prOperation.id, {
            status: 'failed',
            prNumber: pr.number,
            prUrl: pr.htmlUrl,
            error: redactSecrets(mismatch),
            metadata: { ...prOperation.metadata, mismatch: true },
          });
        }
        return block(mismatch, blockedFields);
      }
      if (!prOperation) {
        prOperation = this.options.store.beginGitOperation({
          runId,
          kind: 'pr_create',
          sourceBranch: integrationBranch,
          targetBranch: baseBranch,
          sourceCommit: headCommit,
          idempotencyKey: prCreateKey,
          status: 'succeeded',
          prNumber: pr.number,
          prUrl: pr.htmlUrl,
          metadata: { recovered: true },
        });
      }
      prOperation = this.options.store.updateGitOperation(prOperation.id, {
        status: 'succeeded',
        sourceBranch: integrationBranch,
        targetBranch: baseBranch,
        sourceCommit: headCommit,
        targetCommit: headCommit,
        prNumber: pr.number,
        prUrl: pr.htmlUrl,
        error: null,
        metadata: { ...prOperation.metadata, title, baseBranch, integrationBranch },
      });

      const earlyMergeKey = `pr_merge:${runId}:${pr.number}:${headCommit}`;
      if (pr.merged) {
        const existingMerge = this.options.store.getGitOperationByKey(earlyMergeKey);
        if (existingMerge && existingMerge.status !== 'succeeded') {
          this.options.store.updateGitOperation(existingMerge.id, {
            status: 'succeeded',
            targetCommit: pr.mergeCommitSha ?? existingMerge.targetCommit,
            error: null,
            prNumber: pr.number,
            prUrl: pr.htmlUrl,
          });
        }
        return complete({
          ...baseResult,
          headCommit,
          prNumber: pr.number,
          prUrl: pr.htmlUrl,
          prState: 'merged',
          feedback: null,
          status: 'merged',
          mergeCommit: pr.mergeCommitSha,
          error: null,
        });
      }
      if (pr.state === 'closed') {
        return block(`Pull request #${pr.number} was closed without merging`, {
          headCommit,
          prNumber: pr.number,
          prUrl: pr.htmlUrl,
          prState: 'closed',
        });
      }

      if (!created) {
        const updateKey = `pr_update:${runId}:${pr.number}:${headCommit}`;
        let updateOperation = this.options.store.getGitOperationByKey(updateKey);
        if (!updateOperation || updateOperation.status !== 'succeeded') {
          if (!updateOperation) {
            updateOperation = this.options.store.beginGitOperation({
              runId,
              kind: 'pr_update',
              sourceBranch: integrationBranch,
              targetBranch: baseBranch,
              sourceCommit: headCommit,
              prNumber: pr.number,
              prUrl: pr.htmlUrl,
              idempotencyKey: updateKey,
              status: 'running',
            });
          } else {
            updateOperation = this.options.store.updateGitOperation(updateOperation.id, {
              status: 'running',
              error: null,
            });
          }
          try {
            const updated = await client.updatePullRequest({
              owner: parsedRepository.owner,
              repo: parsedRepository.repo,
              number: pr.number,
              title,
              body,
            });
            pr = { ...pr, ...updated, number: updated.number || pr.number };
            const updatedMismatch = this.pullRequestMismatch(
              pr,
              headCommit,
              integrationBranch,
              baseBranch,
            );
            if (updatedMismatch) {
              this.options.store.updateGitOperation(updateOperation.id, {
                status: 'failed',
                error: redactSecrets(updatedMismatch),
                targetCommit: pr.headSha || null,
              });
              return block(updatedMismatch, {
                headCommit,
                prNumber: pr.number,
                prUrl: pr.htmlUrl,
                prState: pr.merged ? 'merged' : pr.state,
              });
            }
            updateOperation = this.options.store.updateGitOperation(updateOperation.id, {
              status: 'succeeded',
              targetCommit: headCommit,
              error: null,
            });
          } catch (error) {
            const message = `Pull request update failed: ${errorMessage(error)}`;
            this.options.store.updateGitOperation(updateOperation.id, {
              status: 'failed',
              error: redactSecrets(message),
            });
            return block(message, {
              headCommit,
              prNumber: pr.number,
              prUrl: pr.htmlUrl,
              prState: pr.state,
            });
          }
        }
      }

      const prState: RunIntegrationResult['prState'] = pr.merged ? 'merged' : pr.state;
      let feedback: PullRequestFeedback;
      try {
        feedback = await client.getPullRequestFeedback({
          owner: parsedRepository.owner,
          repo: parsedRepository.repo,
          number: pr.number,
          headSha: headCommit,
        });
      } catch (error) {
        // Fail closed: missing feedback (revoked PAT, GitHub outage, missing
        // Checks permission, etc.) must never be treated as clean feedback and
        // auto-merge the pull request.
        return block(`Could not fetch pull request feedback: ${errorMessage(error)}`, {
          headCommit,
          prNumber: pr.number,
          prUrl: pr.htmlUrl,
          prState,
          feedback: null,
        });
      }
      const prFields = {
        headCommit,
        prNumber: pr.number,
        prUrl: pr.htmlUrl,
        prState,
        feedback,
      };
      const mergeKey = `pr_merge:${runId}:${pr.number}:${headCommit}`;

      if (pr.merged) {
        const existingMerge = this.options.store.getGitOperationByKey(mergeKey);
        if (existingMerge && existingMerge.status !== 'succeeded') {
          this.options.store.updateGitOperation(existingMerge.id, {
            status: 'succeeded',
            targetCommit: pr.mergeCommitSha ?? existingMerge.targetCommit,
            error: null,
            prNumber: pr.number,
            prUrl: pr.htmlUrl,
          });
        }
        return complete({
          ...baseResult,
          ...prFields,
          status: 'merged',
          prState: 'merged',
          mergeCommit: pr.mergeCommitSha,
          error: null,
        });
      }

      if (pr.state === 'closed') {
        return block(`Pull request #${pr.number} was closed without merging`, prFields);
      }

      const feedbackRemediation = this.evaluatePullRequestFeedback({
        runId,
        plan,
        prNumber: pr.number,
        prUrl: pr.htmlUrl,
        headCommit,
        feedback,
      });
      if (feedbackRemediation.kind === 'remediating') {
        const result: RunIntegrationResult = {
          ...baseResult,
          ...prFields,
          status: 'remediating',
          mergeCommit: null,
          error: null,
          remediation: feedbackRemediation.remediation,
        };
        this.options.store.appendEvent({
          runId,
          type: 'run.integration.remediating',
          payload: result,
        });
        return result;
      }
      if (feedbackRemediation.kind === 'blocked') {
        return block(feedbackRemediation.error, prFields);
      }

      if (policy !== 'auto-merge' || !autoMergeAllowed) {
        return complete({
          ...baseResult,
          ...prFields,
          status: 'pr_open',
          mergeCommit: null,
          error: null,
        });
      }

      let mergeOperation = this.options.store.getGitOperationByKey(mergeKey);
      if (mergeOperation?.status === 'succeeded') {
        try {
          pr = await client.getPullRequest({
            owner: parsedRepository.owner,
            repo: parsedRepository.repo,
            number: pr.number,
          });
        } catch {
          // Fall through and retry the idempotent merge call.
        }
        const refreshedMismatch = this.pullRequestMismatch(
          pr,
          headCommit,
          integrationBranch,
          baseBranch,
        );
        if (refreshedMismatch) {
          this.options.store.updateGitOperation(mergeOperation.id, {
            status: 'failed',
            error: redactSecrets(refreshedMismatch),
          });
          return block(refreshedMismatch, prFields);
        }
        if (pr.merged) {
          return complete({
            ...baseResult,
            ...prFields,
            prState: 'merged',
            status: 'merged',
            mergeCommit: pr.mergeCommitSha ?? mergeOperation.targetCommit,
            error: null,
          });
        }
      }
      if (!mergeOperation) {
        mergeOperation = this.options.store.beginGitOperation({
          runId,
          kind: 'pr_merge',
          sourceBranch: integrationBranch,
          targetBranch: baseBranch,
          sourceCommit: headCommit,
          prNumber: pr.number,
          prUrl: pr.htmlUrl,
          idempotencyKey: mergeKey,
          status: 'running',
        });
      } else {
        mergeOperation = this.options.store.updateGitOperation(mergeOperation.id, {
          status: 'running',
          error: null,
          sourceBranch: integrationBranch,
          targetBranch: baseBranch,
          sourceCommit: headCommit,
          prNumber: pr.number,
          prUrl: pr.htmlUrl,
        });
      }

      try {
        const merged = await client.mergePullRequest({
          owner: parsedRepository.owner,
          repo: parsedRepository.repo,
          number: pr.number,
          sha: headCommit,
        });
        if (!merged.merged) {
          const message = merged.message ?? 'GitHub declined to merge the pull request';
          this.options.store.updateGitOperation(mergeOperation.id, {
            status: 'failed',
            error: redactSecrets(message),
          });
          return block(`Pull request #${pr.number} could not be merged: ${message}`, prFields);
        }
        const mergeCommit = merged.sha ?? null;
        this.options.store.updateGitOperation(mergeOperation.id, {
          status: 'succeeded',
          targetCommit: mergeCommit,
          error: null,
          metadata: {
            ...mergeOperation.metadata,
            mergeMethod: 'merge',
            message: merged.message,
          },
        });
        return complete({
          ...baseResult,
          ...prFields,
          status: 'merged',
          prState: 'merged',
          mergeCommit,
          error: null,
        });
      } catch (error) {
        const message = redactSecrets(errorMessage(error));
        this.options.store.updateGitOperation(mergeOperation.id, {
          status: 'failed',
          error: message,
        });
        return block(`Pull request #${pr.number} could not be merged: ${message}`, prFields);
      }
    } catch (error) {
      return block(errorMessage(error));
    }
  }

  private evaluatePullRequestFeedback(input: {
    runId: string;
    plan: Plan;
    prNumber: number;
    prUrl: string;
    headCommit: string;
    feedback: PullRequestFeedback | null;
  }):
    | { kind: 'proceed' }
    | { kind: 'remediating'; remediation: PullRequestRemediationInfo }
    | { kind: 'blocked'; error: string } {
    const analysis = analyzePullRequestFeedback(input.feedback, input.headCommit);
    if (!analysis.actionable) return { kind: 'proceed' };

    const state = loadPrFeedbackRemediationState(this.options.store, input.runId);
    const pending = analysis.issues.filter((issue) => !state.processedKeys.has(issue.key));
    if (pending.length === 0) {
      const unresolvedChecks = analysis.issues.filter(
        (issue) => issue.kind === 'failing_check' && state.processedKeys.has(issue.key),
      );
      if (unresolvedChecks.length > 0) {
        return {
          kind: 'blocked',
          error: `PR checks are still failing after remediation: ${unresolvedChecks
            .map((issue) => issue.summary)
            .join('; ')}`,
        };
      }
      return { kind: 'proceed' };
    }

    const nextRound = state.rounds + 1;
    if (nextRound > MAX_PR_FEEDBACK_REMEDIATION_ROUNDS) {
      this.options.store.appendEvent({
        runId: input.runId,
        type: 'run.pr_feedback.remediation_exhausted',
        payload: {
          round: state.rounds,
          maxRounds: MAX_PR_FEEDBACK_REMEDIATION_ROUNDS,
          prNumber: input.prNumber,
          prUrl: input.prUrl,
          headCommit: input.headCommit,
          issues: pending.map(serializePrFeedbackIssue),
          issueKeys: pending.map((issue) => issue.key),
        },
      });
      return {
        kind: 'blocked',
        error: `PR feedback remediation reached its ${MAX_PR_FEEDBACK_REMEDIATION_ROUNDS}-round limit; human action is required before integration can continue`,
      };
    }

    const role = selectPrFeedbackRemediationRole(this.options.store, input.runId);
    if (!role) {
      return {
        kind: 'blocked',
        error:
          'PR feedback requires remediation, but no writable agent role is available in this run',
      };
    }

    const tasks = this.options.store.listRunTasks(input.runId);
    const planTaskId = nextPrFeedbackRemediationPlanTaskId(tasks, nextRound);
    const existing = findExistingPrFeedbackTask(tasks, planTaskId);
    const task =
      existing ??
      this.options.store.createSyntheticTasks([
        buildPrFeedbackRemediationTaskInput({
          runId: input.runId,
          planVersion: input.plan.version,
          planTaskId,
          round: nextRound,
          role,
          prNumber: input.prNumber,
          prUrl: input.prUrl,
          headCommit: input.headCommit,
          issues: pending,
        }),
      ])[0]!;
    const remediation: PullRequestRemediationInfo = {
      round: nextRound,
      maxRounds: MAX_PR_FEEDBACK_REMEDIATION_ROUNDS,
      taskId: task.id,
      planTaskId: task.planTaskId,
      issueCount: pending.length,
    };
    this.options.store.appendEvent({
      runId: input.runId,
      taskId: task.id,
      type: 'run.pr_feedback.remediation_started',
      payload: {
        ...remediation,
        prNumber: input.prNumber,
        prUrl: input.prUrl,
        headCommit: input.headCommit,
        role,
        issues: pending.map(serializePrFeedbackIssue),
        issueKeys: pending.map((issue) => issue.key),
      },
    });
    return { kind: 'remediating', remediation };
  }

  private pullRequestMismatch(
    pr: GitHubPullRequestInfo,
    headCommit: string,
    headBranch: string,
    baseBranch: string,
  ): string | null {
    if (pr.headSha !== headCommit) {
      return `Pull request #${pr.number} head commit ${pr.headSha || 'unknown'} does not match integration head ${headCommit}; refusing to update or merge it.`;
    }
    if (pr.headRef && pr.headRef !== headBranch) {
      return `Pull request #${pr.number} head branch ${pr.headRef} does not match integration branch ${headBranch}; refusing to update or merge it.`;
    }
    if (pr.baseRef && pr.baseRef !== baseBranch) {
      return `Pull request #${pr.number} base branch ${pr.baseRef} does not match ${baseBranch}; refusing to update or merge it.`;
    }
    return null;
  }

  /**
   * Reconciles succeeded tasks whose worktree/branch cleanup was interrupted,
   * or that succeeded before their branch was integrated when the server
   * stopped. The task integration step is idempotent; only after it succeeds
   * (or confirms ancestry) is cleanup attempted.
   */
  private async reconcileSucceededTaskWorktrees(runId: string): Promise<string | null> {
    const tasks = this.options.store.listRunTasks(runId);
    for (const task of tasks) {
      if (task.status !== 'succeeded') continue;
      const branch = taskBranchName(runId, task);
      const worktree = this.options.store.getRunWorktree(runId, branch);
      if (worktree?.status !== 'ready') continue;

      if (this.options.integrator) {
        try {
          await this.options.integrator.integrateTask(runId, task.id);
        } catch (error) {
          const message = `Could not recover integration for succeeded task ${task.planTaskId}: ${errorMessage(error)}`;
          this.options.store.appendEvent({
            runId,
            taskId: task.id,
            type: 'run.task.integration_failed',
            payload: { error: redactSecrets(message), recovery: true },
          });
          return message;
        }
        const afterIntegration = this.options.store.getRunWorktree(runId, branch);
        if (afterIntegration?.status !== 'ready') continue;
      }

      if (this.options.worktreeCleaner) {
        try {
          await this.options.worktreeCleaner.cleanupTaskWorktree(runId, task.id);
        } catch (error) {
          const message = `Could not clean up merged task worktree for ${task.planTaskId}: ${errorMessage(error)}`;
          this.options.store.appendEvent({
            runId,
            taskId: task.id,
            type: 'run.task.worktree_cleanup_failed',
            payload: { error: redactSecrets(message), recovery: true },
          });
          return message;
        }
      }
    }
    return null;
  }

  private clientFor(credential: RepoCredential): GitHubClient {
    if (this.options.githubClientFactory) {
      return this.options.githubClientFactory({
        projectId: credential.projectId,
        credential,
        workspaceRoot: this.options.workspaceRoot,
      });
    }
    const paths = credentialPathsFor(this.options.workspaceRoot, credential.projectId);
    return new VmGitHubClient({
      vm: this.options.vm,
      helperPath: paths.githubApiHelperPath,
    });
  }

  private async remoteBranchSha(
    remote: string,
    branch: string,
    patEnvironment: string,
  ): Promise<{ sha: string | null; error?: string }> {
    try {
      const result = await this.options.vm.run(
        [
          patEnvironment,
          `git ls-remote ${shellQuote(remote)} ${shellQuote(`refs/heads/${branch}`)}`,
        ].join('\n'),
        { timeoutMs: LS_REMOTE_TIMEOUT_MS },
      );
      if (result.exitCode !== 0) {
        return {
          sha: null,
          error: result.stderr.trim() || `git ls-remote failed with exit code ${result.exitCode}`,
        };
      }
      const line = result.stdout
        .split('\n')
        .map((entry) => entry.trim())
        .find(Boolean);
      if (!line) return { sha: null };
      const sha = line.split(/\s+/)[0] ?? '';
      if (!COMMIT_PATTERN.test(sha)) {
        return { sha: null, error: 'git ls-remote returned an invalid commit SHA' };
      }
      return { sha };
    } catch (error) {
      return { sha: null, error: errorMessage(error) };
    }
  }
}
