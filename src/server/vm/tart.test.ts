import { describe, expect, it } from 'vitest';
import type { CommandOptions, CommandResult, CommandRunner } from './command-runner';
import { TartVmProvider } from './tart';

class FakeRunner implements CommandRunner {
  readonly runs: { command: string; args: string[]; options?: CommandOptions }[] = [];
  readonly spawns: { command: string; args: string[]; options?: CommandOptions }[] = [];
  runResults: CommandResult[] = [];

  async run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult> {
    this.runs.push({ command, args, options });
    const result = this.runResults.shift();
    if (!result) throw new Error('No fake command result queued');
    return result;
  }

  async spawnDetached(
    command: string,
    args: string[],
    options?: CommandOptions,
  ): Promise<number | undefined> {
    this.spawns.push({ command, args, options });
    return 1234;
  }
}

function ok(stdout = ''): CommandResult {
  return { stdout, stderr: '', exitCode: 0 };
}

describe('TartVmProvider', () => {
  it('lists local VMs from JSON output', async () => {
    const runner = new FakeRunner();
    runner.runResults.push(
      ok(
        JSON.stringify([
          {
            Source: 'local',
            Name: 'spec-lathe-base',
            Running: true,
            State: 'Running',
          },
          {
            Source: 'local',
            Name: 'stopped-vm',
            Running: false,
            State: 'Stopped',
          },
        ]),
      ),
    );
    const provider = new TartVmProvider(runner, {
      tartBin: '/opt/homebrew/bin/tart',
      commandTimeoutMs: 5_000,
    });

    const vms = await provider.list();

    expect(vms).toEqual([
      { name: 'spec-lathe-base', source: 'local', running: true, state: 'Running' },
      { name: 'stopped-vm', source: 'local', running: false, state: 'Stopped' },
    ]);
    expect(runner.runs[0]).toMatchObject({
      command: '/opt/homebrew/bin/tart',
      args: ['list', '--source', 'local', '--format', 'json'],
    });
  });

  it('rejects invalid Tart list output', async () => {
    const runner = new FakeRunner();
    runner.runResults.push(ok('not json'));
    const provider = new TartVmProvider(runner, {
      tartBin: 'tart',
      commandTimeoutMs: 5_000,
    });

    await expect(provider.list()).rejects.toMatchObject({ code: 'VM_LIST_INVALID' });
  });

  it('starts a VM headlessly and stops it by name', async () => {
    const runner = new FakeRunner();
    runner.runResults.push(ok());
    const provider = new TartVmProvider(runner, {
      tartBin: 'tart',
      commandTimeoutMs: 5_000,
    });

    await provider.start('spec-lathe-base');
    await provider.stop('spec-lathe-base');

    expect(runner.spawns[0]?.args).toEqual(['run', '--no-graphics', 'spec-lathe-base']);
    expect(runner.runs[0]?.args).toEqual(['stop', 'spec-lathe-base']);
  });

  it('waits for an IP and rejects an empty answer', async () => {
    const runner = new FakeRunner();
    runner.runResults.push(ok('192.168.64.4\n'), ok(''));
    const provider = new TartVmProvider(runner, {
      tartBin: 'tart',
      commandTimeoutMs: 5_000,
    });

    await expect(provider.ip('spec-lathe-base', 30)).resolves.toBe('192.168.64.4');
    expect(runner.runs[0]?.args).toEqual(['ip', 'spec-lathe-base', '--wait', '30']);
    expect(runner.runs[0]?.options?.timeoutMs).toBe(40_000);
    await expect(provider.ip('spec-lathe-base', 30)).rejects.toMatchObject({
      code: 'VM_IP_UNAVAILABLE',
    });
  });

  it('surfaces failed Tart commands', async () => {
    const runner = new FakeRunner();
    runner.runResults.push({ stdout: '', stderr: 'no such VM', exitCode: 1 });
    const provider = new TartVmProvider(runner, {
      tartBin: 'tart',
      commandTimeoutMs: 5_000,
    });

    await expect(provider.stop('missing-vm')).rejects.toMatchObject({
      name: 'VmError',
      code: 'VM_COMMAND_FAILED',
    });
  });
});
