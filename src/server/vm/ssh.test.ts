import { describe, expect, it } from 'vitest';
import type { CommandOptions, CommandResult, CommandRunner } from './command-runner';
import { SshExecutor } from './ssh';

class FakeRunner implements CommandRunner {
  readonly runs: { command: string; args: string[]; options?: CommandOptions }[] = [];
  result: CommandResult = { stdout: '', stderr: '', exitCode: 0 };

  async run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult> {
    this.runs.push({ command, args, options });
    return this.result;
  }

  async spawnDetached(): Promise<number | undefined> {
    return undefined;
  }
}

describe('SshExecutor', () => {
  it('builds a non-interactive SSH command with explicit identity', async () => {
    const runner = new FakeRunner();
    const executor = new SshExecutor(runner, {
      user: 'admin',
      port: 22,
      keyPath: '/keys/spec-lathe',
      knownHostsPath: '/data/known_hosts',
      connectTimeoutSeconds: 10,
      commandTimeoutMs: 5_000,
    });

    const result = await executor.run('192.168.64.4', 'uname -s');

    expect(result).toEqual({ stdout: '', stderr: '', exitCode: 0 });
    expect(runner.runs[0]).toMatchObject({
      command: 'ssh',
      options: { timeoutMs: 5_000 },
    });
    expect(runner.runs[0]?.args).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'IdentitiesOnly=yes',
      '-i',
      '/keys/spec-lathe',
      '-o',
      'UserKnownHostsFile=/data/known_hosts',
      '--',
      'admin@192.168.64.4',
      'uname -s',
    ]);
  });

  it('passes a non-default SSH port and per-command timeout', async () => {
    const runner = new FakeRunner();
    const executor = new SshExecutor(runner, {
      user: 'builder',
      port: 2222,
      keyPath: '/keys/spec-lathe',
      connectTimeoutSeconds: 5,
      commandTimeoutMs: 5_000,
    });

    await executor.run('192.168.64.9', 'true', { timeoutMs: 250 });

    expect(runner.runs[0]?.args).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'ConnectTimeout=5',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'IdentitiesOnly=yes',
      '-i',
      '/keys/spec-lathe',
      '-p',
      '2222',
      '--',
      'builder@192.168.64.9',
      'true',
    ]);
    expect(runner.runs[0]?.options?.timeoutMs).toBe(250);
  });

  it('forwards stdin input for secret transfer', async () => {
    const runner = new FakeRunner();
    const executor = new SshExecutor(runner, {
      user: 'admin',
      port: 22,
      keyPath: '/keys/spec-lathe',
      connectTimeoutSeconds: 10,
      commandTimeoutMs: 5_000,
    });

    await executor.run('192.168.64.4', 'cat > token', { input: 'github_pat_secret' });

    expect(runner.runs[0]?.options?.input).toBe('github_pat_secret');
  });
});
