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
});
