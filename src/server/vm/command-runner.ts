import { execFile, spawn } from 'node:child_process';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional stdin content. Used to pass secrets without placing them in argv. */
  input?: string;
}

export interface CommandRunner {
  /**
   * Runs a command to completion. Non-zero exit codes are returned, not
   * thrown, so callers can inspect stderr and decide how to recover.
   */
  run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;

  /**
   * Starts a long-running process in the background and returns its PID.
   * Used for `tart run`, which stays attached to the VM for its lifetime.
   */
  spawnDetached(
    command: string,
    args: string[],
    options?: CommandOptions,
  ): Promise<number | undefined>;
}

export class CommandExecutionError extends Error {
  readonly command: string;
  readonly args: string[];

  constructor(message: string, command: string, args: string[], options: { cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = 'CommandExecutionError';
    this.command = command;
    this.args = args;
  }
}

export class NodeCommandRunner implements CommandRunner {
  run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
    if (options.input !== undefined) {
      return this.runWithInput(command, args, options, options.input);
    }
    return new Promise((resolve, reject) => {
      execFile(
        command,
        args,
        {
          timeout: options.timeoutMs,
          cwd: options.cwd,
          env: options.env ?? process.env,
          maxBuffer: 10 * 1024 * 1024,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout, stderr, exitCode: 0 });
            return;
          }

          if (typeof error.code === 'number') {
            resolve({ stdout, stderr, exitCode: error.code });
            return;
          }

          if (error.killed) {
            reject(
              new CommandExecutionError(
                `Command timed out after ${options.timeoutMs ?? 'the configured limit'} ms: ${command}`,
                command,
                args,
                { cause: error },
              ),
            );
            return;
          }

          reject(
            new CommandExecutionError(
              `Failed to run command "${command}": ${error.message}`,
              command,
              args,
              {
                cause: error,
              },
            ),
          );
        },
      );
    });
  }

  private runWithInput(
    command: string,
    args: string[],
    options: CommandOptions,
    input: string,
  ): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const maxBuffer = 10 * 1024 * 1024;
      let timer: NodeJS.Timeout | undefined;

      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        callback();
      };

      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          child.kill('SIGTERM');
          finish(() =>
            reject(
              new CommandExecutionError(
                `Command timed out after ${options.timeoutMs} ms: ${command}`,
                command,
                args,
              ),
            ),
          );
        }, options.timeoutMs);
      }

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.length > maxBuffer) child.kill('SIGTERM');
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        if (stderr.length > maxBuffer) child.kill('SIGTERM');
      });
      child.once('error', (error) => {
        finish(() =>
          reject(
            new CommandExecutionError(
              `Failed to run command "${command}": ${error.message}`,
              command,
              args,
              { cause: error },
            ),
          ),
        );
      });
      child.once('close', (code, signal) => {
        finish(() => {
          if (code === null) {
            reject(
              new CommandExecutionError(
                `Command terminated by signal ${signal ?? 'unknown'}: ${command}`,
                command,
                args,
              ),
            );
            return;
          }
          resolve({ stdout, stderr, exitCode: code });
        });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
  }

  spawnDetached(
    command: string,
    args: string[],
    options: CommandOptions = {},
  ): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        cwd: options.cwd,
        env: options.env ?? process.env,
      });

      const onError = (error: Error) => {
        reject(
          new CommandExecutionError(
            `Failed to start command "${command}": ${error.message}`,
            command,
            args,
            { cause: error },
          ),
        );
      };

      child.once('error', onError);
      child.once('spawn', () => {
        child.removeListener('error', onError);
        // Once detached, late errors cannot be handled by the caller. Keep an
        // error listener attached so the process does not crash the server.
        child.on('error', () => undefined);
        child.unref();
        resolve(child.pid);
      });
    });
  }
}
