import { posix } from 'node:path';

export interface CredentialPaths {
  directory: string;
  privateKeyPath: string;
  publicKeyPath: string;
  tokenPath: string;
  gitAskPassPath: string;
  githubApiHelperPath: string;
  knownHostsPath: string;
}

/**
 * Non-secret paths for a project's VM-local repository credentials. The token
 * and private key stay inside the guest; only these paths are persisted.
 */
export function credentialPathsFor(workspaceRoot: string, projectId: string): CredentialPaths {
  const directory = posix.join(workspaceRoot, '.spec-lathe', 'credentials', projectId);
  return {
    directory,
    privateKeyPath: posix.join(directory, 'id_ed25519'),
    publicKeyPath: posix.join(directory, 'id_ed25519.pub'),
    tokenPath: posix.join(directory, 'github_token'),
    gitAskPassPath: posix.join(directory, 'git-askpass.sh'),
    githubApiHelperPath: posix.join(directory, 'github-api.sh'),
    knownHostsPath: posix.join(workspaceRoot, '.spec-lathe', 'known_hosts', 'github'),
  };
}
