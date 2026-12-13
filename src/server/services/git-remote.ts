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
