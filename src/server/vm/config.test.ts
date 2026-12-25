import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VM_HEALTH_COMMAND,
  DEFAULT_VM_HEALTH_ATTEMPTS,
  DEFAULT_VM_HEALTH_INTERVAL_MS,
  DEFAULT_VM_IDLE_STOP_MS,
  DEFAULT_VM_IP_WAIT_SECONDS,
  loadVmConfig,
} from './config';

describe('VM configuration', () => {
  it('is disabled when no Tart VM is configured', () => {
    expect(loadVmConfig({})).toBeNull();
  });

  it('applies sensible defaults for a configured VM', () => {
    const config = loadVmConfig({
      SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base',
      SPEC_LATHE_VM_SSH_KEY_PATH: '~/.ssh/spec-lathe',
    });

    expect(config).toMatchObject({
      provider: 'tart',
      tartBin: 'tart',
      vmName: 'spec-lathe-base',
      sshUser: 'admin',
      sshKeyPath: join(homedir(), '.ssh/spec-lathe'),
      sshPort: 22,
      sshKnownHostsPath: null,
      workspaceRoot: '/Users/admin/spec-lathe',
      ipWaitSeconds: DEFAULT_VM_IP_WAIT_SECONDS,
      healthCommand: DEFAULT_VM_HEALTH_COMMAND,
      healthAttempts: DEFAULT_VM_HEALTH_ATTEMPTS,
      healthIntervalMs: DEFAULT_VM_HEALTH_INTERVAL_MS,
      idleStopMs: DEFAULT_VM_IDLE_STOP_MS,
    });
  });

  it('accepts explicit host and health settings', () => {
    const config = loadVmConfig({
      SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base',
      SPEC_LATHE_TART_BIN: '/opt/homebrew/bin/tart',
      SPEC_LATHE_VM_SSH_USER: 'builder',
      SPEC_LATHE_VM_SSH_KEY_PATH: '/keys/spec-lathe',
      SPEC_LATHE_VM_SSH_PORT: '2222',
      SPEC_LATHE_VM_SSH_KNOWN_HOSTS_PATH: '/data/known_hosts',
      SPEC_LATHE_VM_WORKSPACE_ROOT: '/Users/builder/work',
      SPEC_LATHE_VM_IP_WAIT_SECONDS: '30',
      SPEC_LATHE_VM_SSH_CONNECT_TIMEOUT_SECONDS: '5',
      SPEC_LATHE_VM_HEALTH_COMMAND: 'test -d /Users/builder',
      SPEC_LATHE_VM_HEALTH_ATTEMPTS: '4',
      SPEC_LATHE_VM_HEALTH_INTERVAL_MS: '250',
      SPEC_LATHE_VM_IDLE_STOP_MS: '600000',
    });

    expect(config).toMatchObject({
      tartBin: '/opt/homebrew/bin/tart',
      sshUser: 'builder',
      sshKeyPath: '/keys/spec-lathe',
      sshPort: 2222,
      sshKnownHostsPath: '/data/known_hosts',
      workspaceRoot: '/Users/builder/work',
      ipWaitSeconds: 30,
      sshConnectTimeoutSeconds: 5,
      healthCommand: 'test -d /Users/builder',
      healthAttempts: 4,
      healthIntervalMs: 250,
      idleStopMs: 600000,
    });
  });

  it('expands a guest home path using the configured SSH user', () => {
    const config = loadVmConfig({
      SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base',
      SPEC_LATHE_VM_SSH_USER: 'builder',
      SPEC_LATHE_VM_SSH_KEY_PATH: '/keys/spec-lathe',
      SPEC_LATHE_VM_WORKSPACE_ROOT: '~/work',
    });

    expect(config?.workspaceRoot).toBe('/Users/builder/work');
  });

  it('requires an SSH key when a VM name is set', () => {
    expect(() => loadVmConfig({ SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base' })).toThrow(
      'SPEC_LATHE_VM_SSH_KEY_PATH is required',
    );
  });

  it('rejects invalid numeric settings', () => {
    expect(() =>
      loadVmConfig({
        SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base',
        SPEC_LATHE_VM_SSH_KEY_PATH: '/keys/spec-lathe',
        SPEC_LATHE_VM_SSH_PORT: '0',
      }),
    ).toThrow('SPEC_LATHE_VM_SSH_PORT must be a positive integer');

    expect(() =>
      loadVmConfig({
        SPEC_LATHE_TART_VM_NAME: 'spec-lathe-base',
        SPEC_LATHE_VM_SSH_KEY_PATH: '/keys/spec-lathe',
        SPEC_LATHE_VM_HEALTH_ATTEMPTS: '1.5',
      }),
    ).toThrow('SPEC_LATHE_VM_HEALTH_ATTEMPTS must be a positive integer');
  });
});
