import { z } from 'zod';
import type { InferenceSnapshot, RoleInferenceSnapshot } from '../../shared/types';
import type { InferenceClient } from './types';

export type { InferenceSnapshot, RoleInferenceSnapshot } from '../../shared/types';

export interface TensorFoldConfig {
  baseUrl: string;
  apiKey?: string;
  model?: string;
  timeoutMs: number;
  maxTokens: number;
}

export interface TensorFoldConfigOverrides {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  maxTokens?: number;
}

export type InferenceRole = 'planner' | 'worker';

export interface RoleInferenceConfigs {
  planner: TensorFoldConfig;
  worker: TensorFoldConfig;
}

export interface RoleInferenceConfigOverrides {
  planner?: TensorFoldConfigOverrides;
  worker?: TensorFoldConfigOverrides;
}

export interface InferenceSnapshotClients {
  planner?: InferenceClient;
  worker?: InferenceClient;
}

export interface ResolveInferenceSnapshotOptions {
  discoveryTimeoutMs?: number;
}

export const DEFAULT_TENSORFOLD_BASE_URL = 'http://127.0.0.1:8080/v1';
export const DEFAULT_TENSORFOLD_TIMEOUT_MS = 300_000;
export const DEFAULT_TENSORFOLD_MAX_TOKENS = 16_384;
export const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 2_000;

const roleInferenceSnapshotSchema = z.object({
  model: z.string().nullable(),
  baseUrl: z.string().min(1),
  maxTokens: z.number().int().positive(),
  timeoutMs: z.number().int().positive(),
  modelSource: z.enum(['configured', 'discovered', 'unresolved']).optional(),
});

const inferenceSnapshotSchema = z.object({
  planner: roleInferenceSnapshotSchema,
  worker: roleInferenceSnapshotSchema,
});

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function optionalValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function roleEnvValue(
  env: NodeJS.ProcessEnv,
  primary: string,
  legacy?: string,
): string | undefined {
  return optionalValue(env[primary]) ?? (legacy ? optionalValue(env[legacy]) : undefined);
}

function rolePositiveInteger(
  env: NodeJS.ProcessEnv,
  primary: string,
  legacy: string | undefined,
  fallback: number,
): number {
  if (optionalValue(env[primary]) !== undefined) {
    return positiveInteger(env[primary], fallback, primary);
  }
  if (legacy && optionalValue(env[legacy]) !== undefined) {
    return positiveInteger(env[legacy], fallback, legacy);
  }
  return fallback;
}

export function validateInferenceBaseUrl(value: string, name: string): string {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https`);
  }
  if (url.username || url.password) {
    throw new Error(`${name} must not contain credentials`);
  }
  return trimmed;
}

function comparableBaseUrl(value: string): string {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    url.search = '';
    url.hash = '';
    let pathname = url.pathname.replace(/\/+$/, '');
    if (!pathname) {
      pathname = '/v1';
    } else if (!pathname.endsWith('/v1')) {
      pathname = `${pathname}/v1`;
    }
    url.pathname = pathname;
    return url.toString().replace(/\/$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function sameInferenceEndpoint(a: string, b: string): boolean {
  return comparableBaseUrl(a) === comparableBaseUrl(b);
}

/**
 * Loads the planner inference configuration.
 *
 * Planner inference uses the original TENSORFOLD_* variables; the
 * PLANNER_INFERENCE_* variables take precedence so the planner can move to
 * another OpenAI-compatible server without renaming the legacy settings.
 */
export function loadPlannerInferenceConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: TensorFoldConfigOverrides = {},
): TensorFoldConfig {
  const overrideBaseUrl = overrides.baseUrl?.trim();
  const primaryBaseUrl = optionalValue(env.PLANNER_INFERENCE_BASE_URL);
  const legacyBaseUrl = optionalValue(env.TENSORFOLD_BASE_URL);
  const baseUrl = overrideBaseUrl
    ? validateInferenceBaseUrl(overrideBaseUrl, 'PLANNER_INFERENCE_BASE_URL')
    : primaryBaseUrl
      ? validateInferenceBaseUrl(primaryBaseUrl, 'PLANNER_INFERENCE_BASE_URL')
      : legacyBaseUrl
        ? validateInferenceBaseUrl(legacyBaseUrl, 'TENSORFOLD_BASE_URL')
        : DEFAULT_TENSORFOLD_BASE_URL;
  return {
    baseUrl,
    apiKey:
      overrides.apiKey ?? roleEnvValue(env, 'PLANNER_INFERENCE_API_KEY', 'TENSORFOLD_API_KEY'),
    model: overrides.model ?? roleEnvValue(env, 'PLANNER_INFERENCE_MODEL', 'TENSORFOLD_MODEL'),
    timeoutMs:
      overrides.timeoutMs ??
      rolePositiveInteger(
        env,
        'PLANNER_INFERENCE_TIMEOUT_MS',
        'TENSORFOLD_TIMEOUT_MS',
        DEFAULT_TENSORFOLD_TIMEOUT_MS,
      ),
    maxTokens:
      overrides.maxTokens ??
      rolePositiveInteger(
        env,
        'PLANNER_INFERENCE_MAX_TOKENS',
        'TENSORFOLD_MAX_TOKENS',
        DEFAULT_TENSORFOLD_MAX_TOKENS,
      ),
  };
}

export const loadTensorFoldConfig = loadPlannerInferenceConfig;

/**
 * Loads the worker inference configuration.
 *
 * Workers use WORKER_INFERENCE_*. When no worker endpoint is configured they
 * fall back to the planner endpoint and model, preserving the single-endpoint
 * setup. A distinct worker endpoint never receives the planner API key unless
 * WORKER_INFERENCE_API_KEY is explicitly set.
 */
export function loadWorkerInferenceConfig(
  env: NodeJS.ProcessEnv = process.env,
  planner?: TensorFoldConfig,
  overrides: TensorFoldConfigOverrides = {},
): TensorFoldConfig {
  const overrideBaseUrl = overrides.baseUrl?.trim();
  const envBaseUrl = optionalValue(env.WORKER_INFERENCE_BASE_URL);
  const baseUrl = overrideBaseUrl
    ? validateInferenceBaseUrl(overrideBaseUrl, 'WORKER_INFERENCE_BASE_URL')
    : envBaseUrl
      ? validateInferenceBaseUrl(envBaseUrl, 'WORKER_INFERENCE_BASE_URL')
      : (planner?.baseUrl ?? DEFAULT_TENSORFOLD_BASE_URL);
  const sameEndpoint = planner ? sameInferenceEndpoint(baseUrl, planner.baseUrl) : false;
  return {
    baseUrl,
    apiKey:
      overrides.apiKey ??
      optionalValue(env.WORKER_INFERENCE_API_KEY) ??
      (sameEndpoint ? planner?.apiKey : undefined),
    model:
      overrides.model ??
      optionalValue(env.WORKER_INFERENCE_MODEL) ??
      (sameEndpoint ? planner?.model : undefined),
    timeoutMs:
      overrides.timeoutMs ??
      positiveInteger(
        env.WORKER_INFERENCE_TIMEOUT_MS,
        planner?.timeoutMs ?? DEFAULT_TENSORFOLD_TIMEOUT_MS,
        'WORKER_INFERENCE_TIMEOUT_MS',
      ),
    maxTokens:
      overrides.maxTokens ??
      positiveInteger(
        env.WORKER_INFERENCE_MAX_TOKENS,
        planner?.maxTokens ?? DEFAULT_TENSORFOLD_MAX_TOKENS,
        'WORKER_INFERENCE_MAX_TOKENS',
      ),
  };
}

export function loadRoleInferenceConfigs(
  env: NodeJS.ProcessEnv = process.env,
  overrides: RoleInferenceConfigOverrides = {},
): RoleInferenceConfigs {
  const planner = loadPlannerInferenceConfig(env, overrides.planner);
  const worker = loadWorkerInferenceConfig(env, planner, overrides.worker);
  return { planner, worker };
}

export function describeInferenceSnapshot(configs: RoleInferenceConfigs): InferenceSnapshot {
  const describeRole = (config: TensorFoldConfig): RoleInferenceSnapshot => {
    const model = config.model?.trim() || null;
    return {
      model,
      modelSource: model ? 'configured' : 'unresolved',
      baseUrl: config.baseUrl,
      maxTokens: config.maxTokens,
      timeoutMs: config.timeoutMs,
    };
  };
  return {
    planner: describeRole(configs.planner),
    worker: describeRole(configs.worker),
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Model discovery timed out')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function discoverClientModel(
  client: InferenceClient | undefined,
  timeoutMs: number,
): Promise<string | null> {
  if (!client) return null;
  const defaultModel = client.defaultModel?.trim();
  if (defaultModel) return defaultModel;
  try {
    if (typeof client.resolveModel === 'function') {
      const model = await withTimeout(client.resolveModel({ timeoutMs }), timeoutMs);
      return model.trim() || null;
    }
    const models = await withTimeout(client.listModels(), timeoutMs);
    return models[0]?.id?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Resolves role snapshots with the actual served model IDs. Explicit model
 * configuration wins; auto-discovered models are recorded as discovered when
 * the endpoint answers and as unresolved (null) if discovery fails.
 */
export async function resolveInferenceSnapshot(
  configs: RoleInferenceConfigs,
  clients: InferenceSnapshotClients = {},
  options: ResolveInferenceSnapshotOptions = {},
): Promise<InferenceSnapshot> {
  const timeoutMs = Math.max(1, options.discoveryTimeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS);
  const resolveRole = async (
    config: TensorFoldConfig,
    client: InferenceClient | undefined,
  ): Promise<RoleInferenceSnapshot> => {
    const configuredModel = config.model?.trim() || null;
    if (configuredModel) {
      return {
        model: configuredModel,
        modelSource: 'configured',
        baseUrl: config.baseUrl,
        maxTokens: config.maxTokens,
        timeoutMs: config.timeoutMs,
      };
    }
    const discovered = await discoverClientModel(client, timeoutMs);
    return {
      model: discovered,
      modelSource: discovered ? 'discovered' : 'unresolved',
      baseUrl: config.baseUrl,
      maxTokens: config.maxTokens,
      timeoutMs: config.timeoutMs,
    };
  };
  const [planner, worker] = await Promise.all([
    resolveRole(configs.planner, clients.planner),
    resolveRole(configs.worker, clients.worker),
  ]);
  return { planner, worker };
}

export function parseStoredInferenceSnapshot(value: unknown): InferenceSnapshot | null {
  if (typeof value === 'string' || value === null || value === undefined) {
    return null;
  }
  const parsed = inferenceSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function inferenceConfigsEqual(a: TensorFoldConfig, b: TensorFoldConfig): boolean {
  return (
    sameInferenceEndpoint(a.baseUrl, b.baseUrl) &&
    (a.apiKey ?? '') === (b.apiKey ?? '') &&
    (a.model ?? '') === (b.model ?? '') &&
    a.timeoutMs === b.timeoutMs &&
    a.maxTokens === b.maxTokens
  );
}
