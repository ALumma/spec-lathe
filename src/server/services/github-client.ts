import type {
  PullRequestCheck,
  PullRequestComment,
  PullRequestFeedback,
  PullRequestReview,
} from '../../shared/types';
import { AppError } from '../errors';
import type { VmCommandExecutor } from '../vm/command-executor';
import {
  buildGitHubApiCommand,
  parseGitHubApiOutput,
  type GitHubApiCommandOutput,
} from './git-remote';

const GITHUB_API_TIMEOUT_MS = 60_000;

export interface GitHubPullRequestInfo {
  number: number;
  htmlUrl: string;
  state: 'open' | 'closed';
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string | null;
  headSha: string;
  headRef?: string | null;
  baseRef?: string | null;
  mergeCommitSha: string | null;
  title: string;
  body: string | null;
}

export interface GitHubClient {
  findOpenPullRequest(input: {
    owner: string;
    repo: string;
    headBranch: string;
    baseBranch: string;
  }): Promise<GitHubPullRequestInfo | null>;
  getPullRequest(input: {
    owner: string;
    repo: string;
    number: number;
  }): Promise<GitHubPullRequestInfo>;
  createPullRequest(input: {
    owner: string;
    repo: string;
    headBranch: string;
    baseBranch: string;
    title: string;
    body: string;
  }): Promise<GitHubPullRequestInfo>;
  updatePullRequest(input: {
    owner: string;
    repo: string;
    number: number;
    title: string;
    body: string;
  }): Promise<GitHubPullRequestInfo>;
  mergePullRequest(input: {
    owner: string;
    repo: string;
    number: number;
    sha: string;
  }): Promise<{ merged: boolean; sha: string | null; message: string | null }>;
  getPullRequestFeedback(input: {
    owner: string;
    repo: string;
    number: number;
    headSha: string;
  }): Promise<PullRequestFeedback>;
}

export class GitHubApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown = null) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.body = body;
  }
}

interface RawPullRequest {
  number?: number;
  html_url?: string;
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
  head?: { sha?: string; ref?: string };
  base?: { ref?: string };
  merge_commit_sha?: string | null;
  title?: string;
  body?: string | null;
}

function mapPullRequest(raw: RawPullRequest): GitHubPullRequestInfo {
  return {
    number: typeof raw.number === 'number' ? raw.number : 0,
    htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : '',
    state: raw.state === 'closed' ? 'closed' : 'open',
    merged: raw.merged === true || Boolean(raw.merged_at),
    mergeable: typeof raw.mergeable === 'boolean' ? raw.mergeable : null,
    mergeableState: typeof raw.mergeable_state === 'string' ? raw.mergeable_state : null,
    headSha: typeof raw.head?.sha === 'string' ? raw.head.sha : '',
    headRef: typeof raw.head?.ref === 'string' ? raw.head.ref : null,
    baseRef: typeof raw.base?.ref === 'string' ? raw.base.ref : null,
    mergeCommitSha: typeof raw.merge_commit_sha === 'string' ? raw.merge_commit_sha : null,
    title: typeof raw.title === 'string' ? raw.title : '',
    body: typeof raw.body === 'string' ? raw.body : null,
  };
}

function apiErrorFrom(response: GitHubApiCommandOutput): GitHubApiError {
  const body = response.body;
  const message =
    typeof body === 'object' && body !== null && 'message' in body
      ? String((body as { message?: unknown }).message)
      : `GitHub API request failed with HTTP ${response.status}`;
  return new GitHubApiError(response.status, message, body);
}

/**
 * GitHub REST client that runs inside the VM through the PAT helper script.
 * The token is injected into a temporary curl config by the helper and never
 * appears in host-side commands, responses, or persisted records.
 */
export class VmGitHubClient implements GitHubClient {
  constructor(
    private readonly options: {
      vm: VmCommandExecutor;
      helperPath: string;
      timeoutMs?: number;
    },
  ) {}

  async findOpenPullRequest(input: {
    owner: string;
    repo: string;
    headBranch: string;
    baseBranch: string;
  }): Promise<GitHubPullRequestInfo | null> {
    const path =
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls` +
      `?state=open&head=${encodeURIComponent(`${input.owner}:${input.headBranch}`)}` +
      `&base=${encodeURIComponent(input.baseBranch)}&per_page=100`;
    const data = await this.request('GET', path);
    if (!Array.isArray(data)) return null;
    const candidates = data as RawPullRequest[];
    const matching =
      candidates.find(
        (candidate) =>
          (!candidate.head?.ref || candidate.head.ref === input.headBranch) &&
          (!candidate.base?.ref || candidate.base.ref === input.baseBranch),
      ) ?? candidates[0];
    return matching ? mapPullRequest(matching) : null;
  }

  async getPullRequest(input: {
    owner: string;
    repo: string;
    number: number;
  }): Promise<GitHubPullRequestInfo> {
    const data = await this.request(
      'GET',
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}`,
    );
    return mapPullRequest((data ?? {}) as RawPullRequest);
  }

  async createPullRequest(input: {
    owner: string;
    repo: string;
    headBranch: string;
    baseBranch: string;
    title: string;
    body: string;
  }): Promise<GitHubPullRequestInfo> {
    const data = await this.request(
      'POST',
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls`,
      {
        title: input.title,
        head: input.headBranch,
        base: input.baseBranch,
        body: input.body,
      },
    );
    return mapPullRequest((data ?? {}) as RawPullRequest);
  }

  async updatePullRequest(input: {
    owner: string;
    repo: string;
    number: number;
    title: string;
    body: string;
  }): Promise<GitHubPullRequestInfo> {
    const data = await this.request(
      'PATCH',
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}`,
      { title: input.title, body: input.body },
    );
    return mapPullRequest((data ?? {}) as RawPullRequest);
  }

  async mergePullRequest(input: {
    owner: string;
    repo: string;
    number: number;
    sha: string;
  }): Promise<{ merged: boolean; sha: string | null; message: string | null }> {
    const data = await this.request(
      'PUT',
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}/merge`,
      { merge_method: 'merge', sha: input.sha },
    );
    const record = (data ?? {}) as { merged?: unknown; sha?: unknown; message?: unknown };
    return {
      merged: record.merged !== false,
      sha: typeof record.sha === 'string' ? record.sha : null,
      message: typeof record.message === 'string' ? record.message : null,
    };
  }

  async getPullRequestFeedback(input: {
    owner: string;
    repo: string;
    number: number;
    headSha: string;
  }): Promise<PullRequestFeedback> {
    const base = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
    const [reviews, comments, checks] = await Promise.all([
      this.optionalArray(() => this.request('GET', `${base}/pulls/${input.number}/reviews`)),
      this.optionalArray(() => this.request('GET', `${base}/issues/${input.number}/comments`)),
      this.optionalCheckRuns(() =>
        this.request('GET', `${base}/commits/${input.headSha}/check-runs`),
      ),
    ]);
    return {
      reviews: (
        reviews as {
          id?: unknown;
          state?: unknown;
          body?: unknown;
          submitted_at?: unknown;
          user?: { login?: unknown };
        }[]
      ).map((review): PullRequestReview => ({
        state: typeof review.state === 'string' ? review.state : 'UNKNOWN',
        body: typeof review.body === 'string' ? review.body : null,
        author: review.user && typeof review.user.login === 'string' ? review.user.login : null,
        ...(typeof review.id === 'number' || typeof review.id === 'string'
          ? { id: review.id }
          : {}),
        ...(typeof review.submitted_at === 'string' ? { submittedAt: review.submitted_at } : {}),
      })),
      comments: (
        comments as {
          id?: unknown;
          body?: unknown;
          created_at?: unknown;
          user?: { login?: unknown };
        }[]
      ).map((comment): PullRequestComment => ({
        body: typeof comment.body === 'string' ? comment.body : '',
        author: comment.user && typeof comment.user.login === 'string' ? comment.user.login : null,
        ...(typeof comment.id === 'number' || typeof comment.id === 'string'
          ? { id: comment.id }
          : {}),
        ...(typeof comment.created_at === 'string' ? { createdAt: comment.created_at } : {}),
      })),
      checks: (
        checks as {
          id?: unknown;
          name?: unknown;
          status?: unknown;
          conclusion?: unknown;
        }[]
      ).map((check): PullRequestCheck => ({
        name: typeof check.name === 'string' ? check.name : 'check',
        status: typeof check.status === 'string' ? check.status : 'unknown',
        conclusion: typeof check.conclusion === 'string' ? check.conclusion : null,
        ...(typeof check.id === 'number' || typeof check.id === 'string' ? { id: check.id } : {}),
      })),
    };
  }

  private async optionalArray(load: () => Promise<unknown>): Promise<unknown[]> {
    try {
      const data = await load();
      return Array.isArray(data) ? data : [];
    } catch (error) {
      if (error instanceof GitHubApiError) return [];
      throw error;
    }
  }

  private async optionalCheckRuns(load: () => Promise<unknown>): Promise<unknown[]> {
    try {
      const data = await load();
      if (
        typeof data === 'object' &&
        data !== null &&
        Array.isArray((data as { check_runs?: unknown }).check_runs)
      ) {
        return (data as { check_runs: unknown[] }).check_runs;
      }
      return [];
    } catch (error) {
      if (error instanceof GitHubApiError) return [];
      throw error;
    }
  }

  private async request(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const command = buildGitHubApiCommand(this.options.helperPath, method, path, body);
    const result = await this.options.vm.run(command, {
      timeoutMs: this.options.timeoutMs ?? GITHUB_API_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      throw new AppError(
        502,
        'GITHUB_API_REQUEST_FAILED',
        result.stderr.trim() || `GitHub API helper failed with exit code ${result.exitCode}`,
        { path: path.split('?')[0] },
      );
    }
    let parsed: GitHubApiCommandOutput;
    try {
      parsed = parseGitHubApiOutput(result.stdout);
    } catch (error) {
      throw new AppError(
        502,
        'GITHUB_API_REQUEST_FAILED',
        error instanceof Error ? error.message : String(error),
      );
    }
    if (parsed.status < 200 || parsed.status >= 300) {
      throw apiErrorFrom(parsed);
    }
    return parsed.body;
  }
}
