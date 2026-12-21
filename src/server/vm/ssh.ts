import type { CommandResult, CommandRunner } from './command-runner';

export interface SshExecutorOptions {
  user: string;
  port: number;
  keyPath: string;
  knownHostsPath?: string | null;
  connectTimeoutSeconds: number;
  commandTimeoutMs: number;
}

export interface RemoteExecutor {
  run(
    host: string,
    command: string,
    options?: { timeoutMs?: number; input?: string },
  ): Promise<CommandResult>;
}

/**
 * Runs commands in the shared VM over SSH.
 *
 * Host keys use trust-on-first-use against the configured known-hosts file.
 * The VM is local and owned by Spec Lathe; host-key verification is still
 * enabled to catch a changed VM identity.
 */
export class SshExecutor implements RemoteExecutor {
  constructor(
    private readonly runner: CommandRunner,
    private readonly options: SshExecutorOptions,
  ) {}

  run(
    host: string,
    command: string,
    options: { timeoutMs?: number; input?: string } = {},
  ): Promise<CommandResult> {
    const args = [
      '-o',
      'BatchMode=yes',
      '-o',
      'LogLevel=ERROR',
      '-o',
      `ConnectTimeout=${this.options.connectTimeoutSeconds}`,
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'IdentitiesOnly=yes',
      '-i',
      this.options.keyPath,
    ];

    if (this.options.knownHostsPath) {
      args.push('-o', `UserKnownHostsFile=${this.options.knownHostsPath}`);
    }
    if (this.options.port !== 22) {
      args.push('-p', String(this.options.port));
    }

    args.push('--', `${this.options.user}@${host}`, command);

    return this.runner.run('ssh', args, {
      timeoutMs: options.timeoutMs ?? this.options.commandTimeoutMs,
      input: options.input,
    });
  }
}
