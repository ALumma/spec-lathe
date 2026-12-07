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

export const DEFAULT_TENSORFOLD_BASE_URL = 'http://127.0.0.1:8080/v1';
export const DEFAULT_TENSORFOLD_TIMEOUT_MS = 120_000;
export const DEFAULT_TENSORFOLD_MAX_TOKENS = 4096;

function positiveInteger(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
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

export function loadTensorFoldConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: TensorFoldConfigOverrides = {},
): TensorFoldConfig {
  return {
    baseUrl:
      overrides.baseUrl?.trim() ||
      optionalValue(env.TENSORFOLD_BASE_URL) ||
      DEFAULT_TENSORFOLD_BASE_URL,
    apiKey: overrides.apiKey ?? optionalValue(env.TENSORFOLD_API_KEY),
    model: overrides.model ?? optionalValue(env.TENSORFOLD_MODEL),
    timeoutMs:
      overrides.timeoutMs ??
      positiveInteger(
        env.TENSORFOLD_TIMEOUT_MS,
        DEFAULT_TENSORFOLD_TIMEOUT_MS,
        'TENSORFOLD_TIMEOUT_MS',
      ),
    maxTokens:
      overrides.maxTokens ??
      positiveInteger(
        env.TENSORFOLD_MAX_TOKENS,
        DEFAULT_TENSORFOLD_MAX_TOKENS,
        'TENSORFOLD_MAX_TOKENS',
      ),
  };
}
