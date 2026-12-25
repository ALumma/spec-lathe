import { homedir } from 'node:os';

export interface VmConfig {
  provider: 'tart';
  tartBin: string;
  vmName: string;
  sshUser: string;
  sshKeyPath: string;
  sshPort: number;
  sshKnownHostsPath: string | null;
  workspaceRoot: string;
  ipWaitSeconds: number;
  sshConnectTimeoutSeconds: number;
  commandTimeoutMs: number;
  healthCommand: string;
  healthAttempts: number;
  healthIntervalMs: number;
  idleStopMs: number;
}

export const DEFAULT_VM_SSH_USER = 'admin';
export const DEFAULT_VM_HEALTH_COMMAND = 'uname -s';
export const DEFAULT_VM_IP_WAIT_SECONDS = 180;
export const DEFAULT_VM_HEALTH_ATTEMPTS = 30;
export const DEFAULT_VM_HEALTH_INTERVAL_MS = 2_000;
export const DEFAULT_VM_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_VM_IDLE_STOP_MS = 15 * 60 * 1000;

function optionalValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return `${homedir()}/${value.slice(2)}`;
  return value;
}

function expandGuestHome(value: string, sshUser: string): string {
  const guestHome = `/Users/${sshUser}`;
  if (value === '~') return guestHome;
  if (value.startsWith('~/')) return `${guestHome}/${value.slice(2)}`;
  return value;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function nonNegativeInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return parsed;
}

/**
 * Loads the local Tart VM contract.
 *
 * VM features are disabled when SPEC_LATHE_TART_VM_NAME is unset. This keeps
 * the development server usable on machines where Tart is not installed.
 */
export function loadVmConfig(env: NodeJS.ProcessEnv = process.env): VmConfig | null {
  const vmName = optionalValue(env.SPEC_LATHE_TART_VM_NAME);
  if (!vmName) return null;

  const sshUser = optionalValue(env.SPEC_LATHE_VM_SSH_USER) ?? DEFAULT_VM_SSH_USER;
  const sshKeyPath = optionalValue(env.SPEC_LATHE_VM_SSH_KEY_PATH);
  if (!sshKeyPath) {
    throw new Error(
      'SPEC_LATHE_VM_SSH_KEY_PATH is required when SPEC_LATHE_TART_VM_NAME is configured',
    );
  }

  const knownHostsPath = optionalValue(env.SPEC_LATHE_VM_SSH_KNOWN_HOSTS_PATH);

  return {
    provider: 'tart',
    tartBin: expandHome(optionalValue(env.SPEC_LATHE_TART_BIN) ?? 'tart'),
    vmName,
    sshUser,
    sshKeyPath: expandHome(sshKeyPath),
    sshPort: positiveInteger(env.SPEC_LATHE_VM_SSH_PORT, 22, 'SPEC_LATHE_VM_SSH_PORT'),
    sshKnownHostsPath: knownHostsPath ? expandHome(knownHostsPath) : null,
    workspaceRoot: expandGuestHome(
      optionalValue(env.SPEC_LATHE_VM_WORKSPACE_ROOT) ?? '~/spec-lathe',
      sshUser,
    ),
    ipWaitSeconds: positiveInteger(
      env.SPEC_LATHE_VM_IP_WAIT_SECONDS,
      DEFAULT_VM_IP_WAIT_SECONDS,
      'SPEC_LATHE_VM_IP_WAIT_SECONDS',
    ),
    sshConnectTimeoutSeconds: positiveInteger(
      env.SPEC_LATHE_VM_SSH_CONNECT_TIMEOUT_SECONDS,
      10,
      'SPEC_LATHE_VM_SSH_CONNECT_TIMEOUT_SECONDS',
    ),
    commandTimeoutMs: positiveInteger(
      env.SPEC_LATHE_VM_COMMAND_TIMEOUT_MS,
      DEFAULT_VM_COMMAND_TIMEOUT_MS,
      'SPEC_LATHE_VM_COMMAND_TIMEOUT_MS',
    ),
    healthCommand: optionalValue(env.SPEC_LATHE_VM_HEALTH_COMMAND) ?? DEFAULT_VM_HEALTH_COMMAND,
    healthAttempts: positiveInteger(
      env.SPEC_LATHE_VM_HEALTH_ATTEMPTS,
      DEFAULT_VM_HEALTH_ATTEMPTS,
      'SPEC_LATHE_VM_HEALTH_ATTEMPTS',
    ),
    healthIntervalMs: nonNegativeInteger(
      env.SPEC_LATHE_VM_HEALTH_INTERVAL_MS,
      DEFAULT_VM_HEALTH_INTERVAL_MS,
      'SPEC_LATHE_VM_HEALTH_INTERVAL_MS',
    ),
    idleStopMs: nonNegativeInteger(
      env.SPEC_LATHE_VM_IDLE_STOP_MS,
      DEFAULT_VM_IDLE_STOP_MS,
      'SPEC_LATHE_VM_IDLE_STOP_MS',
    ),
  };
}
