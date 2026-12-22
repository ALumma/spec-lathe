import { describe, expect, it } from 'vitest';
import { CommandExecutionError, NodeCommandRunner } from './command-runner';

describe('NodeCommandRunner', () => {
  const runner = new NodeCommandRunner();

  it('returns stdout and a successful exit code', async () => {
    const result = await runner.run(process.execPath, ['-e', 'process.stdout.write("hello")']);

    expect(result).toEqual({ stdout: 'hello', stderr: '', exitCode: 0 });
  });

  it('returns non-zero exit codes instead of throwing', async () => {
    const result = await runner.run(process.execPath, [
      '-e',
      'process.stderr.write("nope"); process.exit(7)',
    ]);

    expect(result.exitCode).toBe(7);
    expect(result.stderr).toBe('nope');
  });

  it('throws when the executable cannot be started', async () => {
    await expect(runner.run('spec-lathe-command-that-does-not-exist', [])).rejects.toBeInstanceOf(
      CommandExecutionError,
    );
  });

  it('passes optional stdin input without placing it in argv', async () => {
    const result = await runner.run(
      process.execPath,
      [
        '-e',
        'let data=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (c) => data += c); process.stdin.on("end", () => process.stdout.write(data.toUpperCase()));',
      ],
      { input: 'secret-token' },
    );

    expect(result).toEqual({ stdout: 'SECRET-TOKEN', stderr: '', exitCode: 0 });
  });

  it('returns non-zero exit codes for stdin commands too', async () => {
    const result = await runner.run(
      process.execPath,
      ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(5));'],
      { input: 'x' },
    );

    expect(result.exitCode).toBe(5);
  });
});
