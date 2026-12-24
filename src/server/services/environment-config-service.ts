import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { EnvironmentState, VmPublicConfig } from '../../shared/environment';
import {
  environmentSecretValueSchema,
  isValidEnvironmentVariableName,
} from '../../shared/environment';
import { AppError, conflict, notFound, unprocessable } from '../errors';
import type { Store } from '../persistence/store';
import { redactValue, registerSecretValue } from '../redaction';
import type { VmCommandExecutor } from '../vm/command-executor';
import type { VmConfig } from '../vm/config';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';
import type { VmService } from '../vm/service';
import { ConfigurationLock, defaultConfigurationLock } from './configuration-lock';

const SECRET_COMMAND_TIMEOUT_MS = 60_000;
const SECRET_HYDRATE_TIMEOUT_MS = 10_000;

export interface EnvironmentConfigServiceOptions {
  store: Store;
  vmService?: VmService | null;
  vm?: VmCommandExecutor | null;
  vmConfig?: VmConfig | null;
  workspaceRoot?: string | null;
  configurationLock?: ConfigurationLock;
}

export interface AppliedEnvironmentVariable {
  name: string;
  value: string;
}

export interface AppliedEnvironmentSecret {
  name: string;
  vmPath: string;
}

export interface AppliedEnvironment {
  variables: AppliedEnvironmentVariable[];
  secrets: AppliedEnvironmentSecret[];
}

export function environmentSecretPathFor(workspaceRoot: string, name: string): string {
  return posix.join(workspaceRoot, '.spec-lathe', 'secrets', name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function liveEnvironment(store: Store): AppliedEnvironment {
  return {
    variables: store.listEnvironmentVariables().map((variable) => ({
      name: variable.name,
      value: variable.value,
    })),
    secrets: store.listEnvironmentSecrets().map((secret) => ({
      name: secret.name,
      vmPath: secret.vmPath,
    })),
  };
}

/**
 * Resolves the environment applied to a run. New snapshots embed the variable
 * values and secret VM paths so agent commands keep using the applied version
 * even if the stopped run's pending environment is edited before resume.
 * Legacy snapshots without values fall back to the corresponding live store row.
 */
export function resolveAppliedEnvironment(store: Store, runId: string): AppliedEnvironment {
  const config = store.getRunConfig(runId);
  const snapshot = isRecord(config?.environment) ? config.environment : null;
  if (!snapshot || (!Array.isArray(snapshot.variables) && !Array.isArray(snapshot.secrets))) {
    return liveEnvironment(store);
  }

  const variables: AppliedEnvironmentVariable[] = [];
  if (Array.isArray(snapshot.variables)) {
    for (const entry of snapshot.variables) {
      if (!isRecord(entry) || typeof entry.name !== 'string') continue;
      const value =
        typeof entry.value === 'string'
          ? entry.value
          : (store.getEnvironmentVariable(entry.name)?.value ?? '');
      variables.push({ name: entry.name, value });
    }
  }

  const secrets: AppliedEnvironmentSecret[] = [];
  if (Array.isArray(snapshot.secrets)) {
    for (const entry of snapshot.secrets) {
      if (!isRecord(entry) || typeof entry.name !== 'string') continue;
      const vmPath =
        typeof entry.vmPath === 'string'
          ? entry.vmPath
          : store.getEnvironmentSecret(entry.name)?.vmPath;
      if (vmPath) secrets.push({ name: entry.name, vmPath });
    }
  }

  return { variables, secrets };
}

export function buildEnvironmentPreludeFor(environment: AppliedEnvironment): string {
  const lines: string[] = [];
  for (const variable of environment.variables) {
    if (!isValidEnvironmentVariableName(variable.name)) continue;
    lines.push(`export ${variable.name}=${shellQuote(variable.value)}`);
  }
  for (const secret of environment.secrets) {
    if (!isValidEnvironmentVariableName(secret.name)) continue;
    const failure = shellQuote(`Spec Lathe secret ${secret.name} is missing or unreadable`);
    lines.push(
      `${secret.name}=$(cat -- ${shellQuote(secret.vmPath)}) || { echo ${failure} >&2; exit 1; }`,
    );
    lines.push(`export ${secret.name}`);
  }
  return lines.join('\n');
}

/**
 * Builds shell exports from the current live environment tables. Runtime
 * execution should prefer `buildRunEnvironmentPrelude` so commands use the
 * run's applied configuration snapshot.
 */
export function buildEnvironmentPrelude(store: Store): string {
  return buildEnvironmentPreludeFor(liveEnvironment(store));
}

export function buildRunEnvironmentPrelude(store: Store, runId: string): string {
  return buildEnvironmentPreludeFor(resolveAppliedEnvironment(store, runId));
}

/**
 * Reads VM-backed secret files into the in-process redaction registry. This
 * restores exact-value redaction after a server restart without persisting
 * secret values in SQLite. Missing/unreadable files are surfaced later by the
 * guarded command prelude in the VM.
 */
export async function hydrateEnvironmentSecrets(
  vm: VmCommandExecutor,
  environment: AppliedEnvironment,
): Promise<void> {
  for (const secret of environment.secrets) {
    if (!isValidEnvironmentVariableName(secret.name)) continue;
    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await vm.run(`cat -- ${shellQuote(secret.vmPath)}`, {
        timeoutMs: SECRET_HYDRATE_TIMEOUT_MS,
      });
    } catch (error) {
      throw new AppError(
        502,
        'ENVIRONMENT_SECRET_HYDRATION_FAILED',
        `Could not read secret ${secret.name} from the VM for redaction: ${errorMessage(error)}`,
      );
    }
    if (result.exitCode !== 0 || result.stdout.length === 0) {
      throw new AppError(
        502,
        'ENVIRONMENT_SECRET_HYDRATION_FAILED',
        `Could not read secret ${secret.name} from the VM for redaction`,
        redactValue({ exitCode: result.exitCode, stderr: result.stderr }),
      );
    }
    registerSecretValue(result.stdout);
  }
}

export class EnvironmentConfigService {
  private readonly workspaceRoot: string | null;
  private readonly configurationLock: ConfigurationLock;

  constructor(private readonly options: EnvironmentConfigServiceOptions) {
    this.workspaceRoot = options.workspaceRoot ?? options.vmConfig?.workspaceRoot ?? null;
    this.configurationLock = options.configurationLock ?? defaultConfigurationLock;
  }

  getState(): EnvironmentState {
    const activeRun = this.options.store.findActiveRun();
    return {
      vm: {
        configured: Boolean(this.options.vmConfig || this.options.vmService),
        config: this.options.vmConfig ? toPublicVmConfig(this.options.vmConfig) : null,
        instance: this.getVmInstance(),
      },
      variables: this.options.store.listEnvironmentVariables(),
      secrets: this.options.store.listEnvironmentSecrets(),
      canEdit: activeRun === null,
      activeRunId: activeRun?.id ?? null,
    };
  }

  async setVariable(name: string, value: string): Promise<EnvironmentState> {
    const normalized = name.trim();
    this.assertValidName(normalized);
    return this.configurationLock.runExclusive(() => {
      this.assertEditable();
      this.options.store.upsertEnvironmentVariable({ name: normalized, value });
      if (/(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)$/i.test(normalized)) {
        registerSecretValue(value);
      }
      return this.getState();
    });
  }

  async deleteVariable(name: string): Promise<EnvironmentState> {
    const normalized = name.trim();
    this.assertValidName(normalized);
    return this.configurationLock.runExclusive(() => {
      this.assertEditable();
      if (!this.options.store.deleteEnvironmentVariable(normalized)) {
        throw notFound(
          'ENVIRONMENT_VARIABLE_NOT_FOUND',
          `Environment variable not found: ${normalized}`,
        );
      }
      return this.getState();
    });
  }

  async setSecret(name: string, value: string): Promise<EnvironmentState> {
    const normalized = name.trim();
    this.assertValidName(normalized);
    const validation = environmentSecretValueSchema.safeParse(value);
    if (!validation.success) {
      throw unprocessable(
        'ENVIRONMENT_SECRET_INVALID',
        validation.error.issues[0]?.message ?? 'Invalid secret value',
      );
    }
    return this.configurationLock.runExclusive(async () => {
      this.assertEditable();
      const vm = this.requireSecretVm();
      const workspaceRoot = this.requireWorkspaceRoot();
      const vmPath = environmentSecretPathFor(workspaceRoot, normalized);
      const directory = posix.dirname(vmPath);
      const tempPattern = posix.join(directory, '.secret.XXXXXX');
      const script = [
        'set -e',
        'umask 077',
        `mkdir -p ${shellQuote(directory)}`,
        `chmod 700 ${shellQuote(directory)}`,
        `tmp=$(mktemp ${shellQuote(tempPattern)})`,
        `trap 'rm -f "$tmp"' EXIT`,
        'cat > "$tmp"',
        '[ -s "$tmp" ] || { echo EMPTY_SECRET >&2; exit 4; }',
        'chmod 600 "$tmp"',
        `mv "$tmp" ${shellQuote(vmPath)}`,
        'trap - EXIT',
        'echo SECRET_STORED',
      ].join('\n');

      let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
      try {
        result = await vm.run(script, {
          timeoutMs: SECRET_COMMAND_TIMEOUT_MS,
          input: value,
        });
      } catch (error) {
        throw new AppError(
          502,
          'ENVIRONMENT_SECRET_STORAGE_FAILED',
          `Could not store the secret inside the VM: ${errorMessage(error)}`,
        );
      }
      if (result.exitCode !== 0 || !result.stdout.includes('SECRET_STORED')) {
        throw new AppError(
          502,
          'ENVIRONMENT_SECRET_STORAGE_FAILED',
          'Could not store the secret inside the VM',
          redactValue({
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          }),
        );
      }

      if (this.options.store.findActiveRun()) {
        await vm
          .run(`rm -f -- ${shellQuote(vmPath)}`, {
            timeoutMs: SECRET_COMMAND_TIMEOUT_MS,
          })
          .catch(() => undefined);
        this.assertEditable();
      }
      registerSecretValue(value);
      this.options.store.upsertEnvironmentSecret({ name: normalized, vmPath });
      return this.getState();
    });
  }

  async deleteSecret(name: string): Promise<EnvironmentState> {
    const normalized = name.trim();
    this.assertValidName(normalized);
    return this.configurationLock.runExclusive(async () => {
      this.assertEditable();
      const secret = this.options.store.getEnvironmentSecret(normalized);
      if (!secret) {
        throw notFound(
          'ENVIRONMENT_SECRET_NOT_FOUND',
          `Environment secret not found: ${normalized}`,
        );
      }
      const vm = this.requireSecretVm();
      const backupPath = `${secret.vmPath}.delete-${randomUUID()}`;
      const stageScript = [
        'set -e',
        `if [ -e ${shellQuote(secret.vmPath)} ]; then`,
        `  mv -- ${shellQuote(secret.vmPath)} ${shellQuote(backupPath)}`,
        '  echo SECRET_MOVED',
        'else',
        '  echo SECRET_ABSENT',
        'fi',
      ].join('\n');
      let stage: Awaited<ReturnType<VmCommandExecutor['run']>>;
      try {
        stage = await vm.run(stageScript, { timeoutMs: SECRET_COMMAND_TIMEOUT_MS });
      } catch (error) {
        throw new AppError(
          502,
          'ENVIRONMENT_SECRET_DELETE_FAILED',
          `Could not remove the secret from the VM: ${errorMessage(error)}`,
        );
      }
      if (
        stage.exitCode !== 0 ||
        (!stage.stdout.includes('SECRET_MOVED') && !stage.stdout.includes('SECRET_ABSENT'))
      ) {
        throw new AppError(
          502,
          'ENVIRONMENT_SECRET_DELETE_FAILED',
          'Could not remove the secret from the VM',
          redactValue({
            exitCode: stage.exitCode,
            stdout: stage.stdout,
            stderr: stage.stderr,
          }),
        );
      }
      const moved = stage.stdout.includes('SECRET_MOVED');

      if (this.options.store.findActiveRun()) {
        if (moved) {
          await this.restoreSecretBackup(vm, backupPath, secret.vmPath);
        }
        this.assertEditable();
      }

      if (moved) {
        let cleanup: Awaited<ReturnType<VmCommandExecutor['run']>>;
        try {
          cleanup = await vm.run(`rm -f -- ${shellQuote(backupPath)}`, {
            timeoutMs: SECRET_COMMAND_TIMEOUT_MS,
          });
        } catch (error) {
          await this.restoreSecretBackup(vm, backupPath, secret.vmPath);
          throw new AppError(
            502,
            'ENVIRONMENT_SECRET_DELETE_FAILED',
            `Could not remove the secret from the VM: ${errorMessage(error)}`,
          );
        }
        if (cleanup.exitCode !== 0) {
          await this.restoreSecretBackup(vm, backupPath, secret.vmPath);
          throw new AppError(
            502,
            'ENVIRONMENT_SECRET_DELETE_FAILED',
            'Could not remove the secret from the VM',
            redactValue({
              exitCode: cleanup.exitCode,
              stderr: cleanup.stderr,
            }),
          );
        }
      }

      this.options.store.deleteEnvironmentSecret(normalized);
      return this.getState();
    });
  }

  private async restoreSecretBackup(
    vm: VmCommandExecutor,
    backupPath: string,
    originalPath: string,
  ): Promise<void> {
    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await vm.run(`mv -- ${shellQuote(backupPath)} ${shellQuote(originalPath)}`, {
        timeoutMs: SECRET_COMMAND_TIMEOUT_MS,
      });
    } catch (error) {
      throw new AppError(
        502,
        'ENVIRONMENT_SECRET_DELETE_FAILED',
        `Could not restore the secret after delete failure: ${errorMessage(error)}`,
      );
    }
    if (result.exitCode !== 0) {
      throw new AppError(
        502,
        'ENVIRONMENT_SECRET_DELETE_FAILED',
        'Could not restore the secret after delete failure',
        redactValue({ exitCode: result.exitCode, stderr: result.stderr }),
      );
    }
  }

  async startVm(): Promise<EnvironmentState> {
    return this.configurationLock.runExclusive(async () => {
      const vm = this.requireVmService();
      await vm.start();
      return this.getState();
    });
  }

  async stopVm(): Promise<EnvironmentState> {
    return this.configurationLock.runExclusive(async () => {
      const activeRun = this.options.store.findActiveRun();
      if (activeRun) {
        throw conflict('VM_STOP_BLOCKED_ACTIVE_RUN', 'Stop the active run before stopping the VM', {
          runId: activeRun.id,
          status: activeRun.status,
        });
      }
      const vm = this.requireVmService();
      await vm.stop();
      return this.getState();
    });
  }

  async checkVmHealth(): Promise<EnvironmentState> {
    return this.configurationLock.runExclusive(async () => {
      const vm = this.requireVmService();
      await vm.health();
      return this.getState();
    });
  }

  private assertValidName(name: string): void {
    if (isValidEnvironmentVariableName(name)) return;
    throw unprocessable(
      'ENVIRONMENT_NAME_INVALID',
      'Environment names must start with a letter or underscore and contain only letters, digits, and underscores',
    );
  }

  private assertEditable(): void {
    const activeRun = this.options.store.findActiveRun();
    if (!activeRun) return;
    throw conflict(
      'ACTIVE_RUN_CONFIGURATION_FROZEN',
      'Stop the active run before changing environment variables or secrets',
      { runId: activeRun.id, status: activeRun.status },
    );
  }

  private getVmInstance() {
    const vm = this.options.vmService;
    if (!vm || typeof vm.getInstance !== 'function') return null;
    try {
      return vm.getInstance();
    } catch {
      return null;
    }
  }

  private requireVmService(): VmService {
    const vm = this.options.vmService;
    if (!vm) {
      throw new AppError(
        503,
        'VM_NOT_CONFIGURED',
        'Tart VM access is not configured; VM lifecycle controls are unavailable',
      );
    }
    return vm;
  }

  private requireSecretVm(): VmCommandExecutor {
    const vm = this.options.vm;
    if (!vm || !this.workspaceRoot) {
      throw new AppError(
        503,
        'VM_NOT_CONFIGURED',
        'Tart VM access is not configured; secrets cannot be stored in the VM',
      );
    }
    return vm;
  }

  private requireWorkspaceRoot(): string {
    if (!this.workspaceRoot) {
      throw new AppError(
        503,
        'VM_NOT_CONFIGURED',
        'Tart VM workspace root is not configured; secrets cannot be stored in the VM',
      );
    }
    return this.workspaceRoot;
  }
}

function toPublicVmConfig(config: VmConfig): VmPublicConfig {
  return {
    provider: config.provider,
    vmName: config.vmName,
    sshUser: config.sshUser,
    sshPort: config.sshPort,
    sshKeyPath: config.sshKeyPath,
    sshKnownHostsPath: config.sshKnownHostsPath,
    workspaceRoot: config.workspaceRoot,
    healthCommand: config.healthCommand,
    idleStopMs: config.idleStopMs,
  };
}
