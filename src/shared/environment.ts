import { z } from 'zod';
import type { VmInstance } from './vm';

export const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidEnvironmentVariableName(value: string): boolean {
  return ENVIRONMENT_VARIABLE_NAME_PATTERN.test(value.trim());
}

export const environmentVariableNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(
    ENVIRONMENT_VARIABLE_NAME_PATTERN,
    'Environment variable names must start with a letter or underscore and contain only letters, digits, and underscores',
  );

export const environmentVariableValueSchema = z
  .string()
  .max(16_384)
  .refine((value) => !value.includes('\0'), 'Environment variable values cannot contain NUL');

export const MIN_ENVIRONMENT_SECRET_LENGTH = 8;

export const environmentSecretValueSchema = z
  .string()
  .min(
    MIN_ENVIRONMENT_SECRET_LENGTH,
    `Secret values must be at least ${MIN_ENVIRONMENT_SECRET_LENGTH} characters`,
  )
  .max(16_384)
  .refine((value) => value.trim().length > 0, 'Secret values cannot be blank')
  .refine((value) => !value.includes('\0'), 'Secret values cannot contain NUL')
  .refine(
    (value) => !/[\r\n]$/.test(value),
    'Secret values cannot end with a newline because shell variables drop trailing newlines',
  );

export const setEnvironmentVariableSchema = z.object({
  value: environmentVariableValueSchema,
});

export const setEnvironmentSecretSchema = z.object({
  value: environmentSecretValueSchema,
});

export interface VmPublicConfig {
  provider: 'tart';
  vmName: string;
  sshUser: string;
  sshPort: number;
  sshKeyPath: string;
  sshKnownHostsPath: string | null;
  workspaceRoot: string;
  healthCommand: string;
  idleStopMs: number;
}

export interface EnvironmentVariable {
  name: string;
  value: string;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentSecretSummary {
  name: string;
  vmPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentOverview {
  configured: boolean;
  config: VmPublicConfig | null;
  instance: VmInstance | null;
}

export interface EnvironmentState {
  vm: EnvironmentOverview;
  variables: EnvironmentVariable[];
  secrets: EnvironmentSecretSummary[];
  canEdit: boolean;
  activeRunId: string | null;
}
