import { z } from 'zod';
import type { CommandRunner } from './command-runner';
import { VmError, errorMessage } from './errors';

export interface TartVmInfo {
  name: string;
  source: string;
  running: boolean;
  state: string;
}

export interface VmProvider {
  list(): Promise<TartVmInfo[]>;
  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
  ip(name: string, waitSeconds: number): Promise<string>;
}

const tartListSchema = z.array(
  z.object({
    Name: z.string(),
    Source: z.string().optional(),
    Running: z.boolean().optional(),
    State: z.string().optional(),
  }),
);

export interface TartVmProviderOptions {
  tartBin: string;
  commandTimeoutMs: number;
}

export class TartVmProvider implements VmProvider {
  constructor(
    private readonly runner: CommandRunner,
    private readonly options: TartVmProviderOptions,
  ) {}

  async list(): Promise<TartVmInfo[]> {
    const result = await this.run(['list', '--source', 'local', '--format', 'json']);

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (error) {
      throw new VmError('VM_LIST_INVALID', 'Tart returned invalid JSON for its VM list', {
        cause: error,
        details: { stdout: result.stdout },
      });
    }

    const validation = tartListSchema.safeParse(parsed);
    if (!validation.success) {
      throw new VmError('VM_LIST_INVALID', 'Tart returned an unexpected VM list shape', {
        details: validation.error.issues,
      });
    }

    return validation.data.map((vm) => ({
      name: vm.Name,
      source: vm.Source ?? 'local',
      running: vm.Running === true || vm.State === 'Running',
      state: vm.State ?? (vm.Running ? 'Running' : 'Stopped'),
    }));
  }

  async start(name: string): Promise<void> {
    try {
      await this.runner.spawnDetached(this.options.tartBin, ['run', '--no-graphics', name]);
    } catch (error) {
      throw new VmError(
        'VM_START_FAILED',
        `Could not start Tart VM ${name}: ${errorMessage(error)}`,
        {
          cause: error,
        },
      );
    }
  }

  async stop(name: string): Promise<void> {
    await this.run(['stop', name]);
  }

  async ip(name: string, waitSeconds: number): Promise<string> {
    const result = await this.run(
      ['ip', name, '--wait', String(waitSeconds)],
      Math.max(this.options.commandTimeoutMs, (waitSeconds + 10) * 1_000),
    );
    const address = result.stdout.trim();
    if (!address) {
      throw new VmError('VM_IP_UNAVAILABLE', `Tart VM ${name} did not report an IP address`);
    }
    return address;
  }

  private async run(args: string[], timeoutMs = this.options.commandTimeoutMs) {
    const result = await this.runner.run(this.options.tartBin, args, { timeoutMs });
    if (result.exitCode !== 0) {
      throw new VmError(
        'VM_COMMAND_FAILED',
        `Tart command "${args[0]}" failed with exit code ${result.exitCode}`,
        {
          details: {
            command: `${this.options.tartBin} ${args.join(' ')}`,
            stdout: result.stdout,
            stderr: result.stderr,
          },
        },
      );
    }
    return result;
  }
}
