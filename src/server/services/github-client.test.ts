import { describe, expect, it } from 'vitest';
import type { CommandResult } from '../vm/command-runner';
import type { VmCommandExecutor } from '../vm/command-executor';
import { GitHubApiError, VmGitHubClient } from './github-client';

class RoutingVm implements VmCommandExecutor {
  readonly calls: string[] = [];
  handler: (command: string) => CommandResult = () => ({
    stdout: '',
    stderr: '',
    exitCode: 0,
  });

  async run(command: string): Promise<CommandResult> {
    this.calls.push(command);
    return this.handler(command);
  }
}

function api(status: number, body: unknown): CommandResult {
  return {
    stdout: `${JSON.stringify(body)}\nHTTP_STATUS:${status}\n`,
    stderr: '',
    exitCode: 0,
  };
}

const rawPr = {
  number: 17,
  html_url: 'https://github.com/example/spec-lathe/pull/17',
  state: 'open',
  merged: false,
  mergeable: true,
  mergeable_state: 'clean',
  head: { sha: 'a'.repeat(40), ref: 'spec-lathe/run-1/integration' },
  base: { ref: 'main' },
  merge_commit_sha: null,
  title: 'Spec Lathe run',
  body: 'Body',
};

describe('VmGitHubClient', () => {
  it('finds and creates pull requests through the VM API helper', async () => {
    const vm = new RoutingVm();
    const client = new VmGitHubClient({
      vm,
      helperPath: '/vm/.spec-lathe/credentials/project/github-api.sh',
    });
    vm.handler = (command) => {
      if (command.includes('/pulls?')) return api(200, [rawPr]);
      if (command.includes('POST')) return api(201, rawPr);
      return api(200, {});
    };

    const found = await client.findOpenPullRequest({
      owner: 'example',
      repo: 'spec-lathe',
      headBranch: 'spec-lathe/run-1/integration',
      baseBranch: 'main',
    });
    expect(found).toMatchObject({ number: 17, state: 'open', merged: false });
    expect(vm.calls[0]).toContain(
      "GET '/repos/example/spec-lathe/pulls?state=open&head=example%3Aspec-lathe%2Frun-1%2Fintegration&base=main&per_page=100'",
    );

    const created = await client.createPullRequest({
      owner: 'example',
      repo: 'spec-lathe',
      headBranch: 'spec-lathe/run-1/integration',
      baseBranch: 'main',
      title: 'Title',
      body: "Body with quotes ' and newline\nline 2",
    });
    expect(created.number).toBe(17);
    expect(vm.calls[1]).toContain('POST');
    expect(vm.calls[1]).toContain('github-api.sh');
    expect(vm.calls[1]).toContain('"head":"spec-lathe/run-1/integration"');
  });

  it('updates, merges, and fetches PR feedback', async () => {
    const vm = new RoutingVm();
    const client = new VmGitHubClient({ vm, helperPath: '/helper.sh' });
    vm.handler = (command) => {
      if (command.includes('/merge')) return api(200, { merged: true, sha: 'b'.repeat(40) });
      if (command.includes('/reviews'))
        return api(200, [
          {
            id: 11,
            state: 'APPROVED',
            body: 'LGTM',
            submitted_at: '2026-12-20T00:00:00.000Z',
            user: { login: 'reviewer' },
          },
        ]);
      if (command.includes('/comments'))
        return api(200, [
          {
            id: 22,
            body: 'Note',
            created_at: '2026-12-20T00:00:01.000Z',
            user: { login: 'reviewer' },
          },
        ]);
      if (command.includes('/check-runs')) {
        return api(200, {
          check_runs: [{ id: 33, name: 'test', status: 'completed', conclusion: 'success' }],
        });
      }
      if (command.includes('PATCH')) return api(200, { ...rawPr, title: 'Updated' });
      return api(200, rawPr);
    };

    const updated = await client.updatePullRequest({
      owner: 'example',
      repo: 'spec-lathe',
      number: 17,
      title: 'Updated',
      body: 'New body',
    });
    expect(updated.title).toBe('Updated');
    const merged = await client.mergePullRequest({
      owner: 'example',
      repo: 'spec-lathe',
      number: 17,
      sha: 'a'.repeat(40),
    });
    expect(merged).toEqual({ merged: true, sha: 'b'.repeat(40), message: null });
    const mergeCall = vm.calls.find((command) => command.includes('/merge'))!;
    expect(mergeCall).toContain('PUT');
    expect(mergeCall).toContain('"merge_method":"merge"');
    expect(mergeCall).toContain(`"sha":"${'a'.repeat(40)}"`);

    const feedback = await client.getPullRequestFeedback({
      owner: 'example',
      repo: 'spec-lathe',
      number: 17,
      headSha: 'a'.repeat(40),
    });
    expect(feedback).toEqual({
      reviews: [
        {
          id: 11,
          author: 'reviewer',
          state: 'APPROVED',
          body: 'LGTM',
          submittedAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      comments: [
        {
          id: 22,
          author: 'reviewer',
          body: 'Note',
          createdAt: '2026-12-20T00:00:01.000Z',
        },
      ],
      checks: [{ id: 33, name: 'test', status: 'completed', conclusion: 'success' }],
    });
  });

  it('propagates PR feedback endpoint failures instead of returning empty feedback', async () => {
    for (const [status, message] of [
      [403, 'Resource not accessible by personal access token'],
      [500, 'Server Error'],
    ] as const) {
      const vm = new RoutingVm();
      const client = new VmGitHubClient({ vm, helperPath: '/helper.sh' });
      vm.handler = (command) => {
        if (command.includes('/reviews')) return api(status, { message });
        if (command.includes('/comments')) return api(200, []);
        if (command.includes('/check-runs')) return api(200, { check_runs: [] });
        return api(200, []);
      };

      await expect(
        client.getPullRequestFeedback({
          owner: 'example',
          repo: 'spec-lathe',
          number: 17,
          headSha: 'a'.repeat(40),
        }),
      ).rejects.toMatchObject({ name: 'GitHubApiError', status, message });
    }
  });

  it('surface GitHub API errors with status and message', async () => {
    const vm = new RoutingVm();
    vm.handler = () => api(405, { message: 'Required status check "test" is expected.' });
    const client = new VmGitHubClient({ vm, helperPath: '/helper.sh' });

    await expect(
      client.mergePullRequest({
        owner: 'example',
        repo: 'spec-lathe',
        number: 17,
        sha: 'a'.repeat(40),
      }),
    ).rejects.toMatchObject({
      name: 'GitHubApiError',
      status: 405,
      message: 'Required status check "test" is expected.',
    });
    await expect(
      client.mergePullRequest({
        owner: 'example',
        repo: 'spec-lathe',
        number: 17,
        sha: 'a'.repeat(40),
      }),
    ).rejects.toBeInstanceOf(GitHubApiError);
  });

  it('reports helper failures without exposing command output secrets', async () => {
    const vm = new RoutingVm();
    vm.handler = () => ({ stdout: '', stderr: 'curl failed', exitCode: 7 });
    const client = new VmGitHubClient({ vm, helperPath: '/helper.sh' });

    await expect(
      client.getPullRequest({ owner: 'example', repo: 'spec-lathe', number: 17 }),
    ).rejects.toMatchObject({
      code: 'GITHUB_API_REQUEST_FAILED',
      message: 'curl failed',
    });
  });
});
