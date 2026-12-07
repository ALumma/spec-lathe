import { z } from 'zod';

export const REPO_ACCESS_LEVELS = ['read', 'write'] as const;
export type RepoAccess = (typeof REPO_ACCESS_LEVELS)[number];

export const repoAccessSchema = z.enum(REPO_ACCESS_LEVELS);
export const DEFAULT_BASE_BRANCH = 'main';

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]+$/;
const HTTPS_PATTERN = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/;
const SSH_URL_PATTERN = /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/;
const SCP_PATTERN = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/;

function isGitHubPath(owner: string, repo: string): boolean {
  return (
    owner.length <= 39 &&
    OWNER_PATTERN.test(owner) &&
    repo.length <= 100 &&
    REPO_PATTERN.test(repo) &&
    repo !== '.' &&
    repo !== '..'
  );
}

/**
 * Accepts the GitHub remote forms Git itself accepts without embedding a
 * secret in the URL: HTTPS, ssh://, and scp-style SSH.
 */
export function isAllowedGitHubRemoteUrl(value: string): boolean {
  const remote = value.trim();
  if (!remote) return false;

  const match =
    HTTPS_PATTERN.exec(remote) ?? SSH_URL_PATTERN.exec(remote) ?? SCP_PATTERN.exec(remote);
  return match ? isGitHubPath(match[1]!, match[2]!) : false;
}

/**
 * Applies the parts of git-check-ref-format that matter for a base branch.
 */
export function isValidBranchName(value: string): boolean {
  const branch = value.trim();
  if (!branch || branch.length > 255) return false;
  if (branch === '@' || branch.startsWith('-')) return false;
  if (branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;

  const forbiddenCharacters = new Set(['~', '^', ':', '?', '*', '[', '\\']);
  for (const character of branch) {
    const code = character.codePointAt(0)!;
    if (code <= 0x20 || code === 0x7f || forbiddenCharacters.has(character)) return false;
  }

  return branch
    .split('/')
    .every(
      (part) =>
        part.length > 0 &&
        part !== '.' &&
        part !== '..' &&
        !part.startsWith('.') &&
        !part.endsWith('.') &&
        !part.endsWith('.lock'),
    );
}

export const gitHubRemoteUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(isAllowedGitHubRemoteUrl, {
    message: 'Use an HTTPS or SSH GitHub remote URL without embedded credentials',
  });

export const gitBranchNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(isValidBranchName, { message: 'Use a valid Git branch name' });
