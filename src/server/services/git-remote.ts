import { posix } from 'node:path';
import { shellQuote } from '../vm/shell';

export function githubKnownHostsPath(workspaceRoot: string): string {
  return posix.join(workspaceRoot, '.spec-lathe', 'known_hosts', 'github');
}

export function buildGitSshCommand(keyPath: string, knownHostsPath: string): string {
  return [
    'ssh',
    '-i',
    keyPath,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${knownHostsPath}`,
  ]
    .map(shellQuote)
    .join(' ');
}

export function buildDefaultGitSshCommand(): string {
  return ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new']
    .map(shellQuote)
    .join(' ');
}

/**
 * Environment exports for Git HTTPS operations using a VM-local PAT via
 * GIT_ASKPASS. The token is read by the askpass helper and never appears in a
 * command line, remote URL, environment value, or database row.
 */
export function buildGitPatEnvironment(askPassPath: string): string {
  return [
    'export GIT_TERMINAL_PROMPT=0',
    `export GIT_ASKPASS=${shellQuote(askPassPath)}`,
    'export GIT_ASKPASS_REQUIRE=force',
  ].join('\n');
}

export function buildPatAskPassScript(tokenPath: string): string {
  return `#!/bin/sh
case "$1" in
  *sername*) printf '%s\\n' 'x-access-token' ;;
  *) tr -d '\\r\\n' < ${shellQuote(tokenPath)} ;;
esac
`;
}

/**
 * Shell helper for GitHub REST calls inside the VM. It builds a temporary
 * curl config containing the bearer header so the token never appears as an
 * argument or on stdout/stderr. Responses are emitted as body + HTTP_STATUS.
 */
export function buildPatGitHubApiHelperScript(tokenPath: string): string {
  return `#!/bin/sh
set -eu
method="$1"
path="$2"
token_file=${shellQuote(tokenPath)}
cfg="$(mktemp "\${TMPDIR:-/tmp}/spec-lathe-curl.XXXXXX")"
data=""
cleanup() {
  rm -f "$cfg"
  if [ -n "$data" ]; then rm -f "$data"; fi
}
trap cleanup EXIT
umask 077
{
  printf 'header = "Authorization: Bearer '
  tr -d '\\r\\n' < "$token_file"
  printf '"\\n'
  printf 'header = "Accept: application/vnd.github+json"\\n'
  printf 'header = "X-GitHub-Api-Version: 2022-11-28"\\n'
} > "$cfg"
if [ "$method" = "GET" ] || [ "$method" = "HEAD" ]; then
  curl -sS -K "$cfg" -X "$method" -w '\\nHTTP_STATUS:%{http_code}\\n' "https://api.github.com\${path}"
else
  data="$(mktemp "\${TMPDIR:-/tmp}/spec-lathe-curl-body.XXXXXX")"
  cat > "$data"
  curl -sS -K "$cfg" -X "$method" -H "Content-Type: application/json" --data-binary "@$data" -w '\\nHTTP_STATUS:%{http_code}\\n' "https://api.github.com\${path}"
fi
`;
}

export function buildGitHubApiCommand(
  helperPath: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  path: string,
  body?: unknown,
): string {
  const call = `${shellQuote(helperPath)} ${method} ${shellQuote(path)}`;
  if (body === undefined) return call;
  return `printf '%s' ${shellQuote(JSON.stringify(body))} | ${call}`;
}

export interface GitHubApiCommandOutput {
  status: number;
  body: unknown;
}

export function parseGitHubApiOutput(stdout: string): GitHubApiCommandOutput {
  const match = /\n?HTTP_STATUS:(\d{3})\s*$/.exec(stdout);
  if (!match) {
    throw new Error('GitHub API helper returned no HTTP status');
  }
  const status = Number(match[1]);
  const rawBody = stdout.slice(0, match.index).trim();
  let body: unknown = null;
  if (rawBody) {
    try {
      body = JSON.parse(rawBody) as unknown;
    } catch {
      body = rawBody;
    }
  }
  return { status, body };
}
