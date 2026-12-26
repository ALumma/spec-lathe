import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TENSORFOLD_BASE_URL,
  DEFAULT_TENSORFOLD_MAX_TOKENS,
  DEFAULT_TENSORFOLD_TIMEOUT_MS,
  describeInferenceSnapshot,
  inferenceConfigsEqual,
  loadRoleInferenceConfigs,
  loadTensorFoldConfig,
  parseStoredInferenceSnapshot,
  resolveInferenceSnapshot,
} from './config';
import type { InferenceClient } from './types';

function fakeClient(options: {
  defaultModel?: string;
  models?: string[];
  fail?: boolean;
  hang?: boolean;
}): InferenceClient {
  return {
    baseUrl: 'http://fake.local/v1',
    defaultModel: options.defaultModel,
    async health() {
      return { status: 'ok' };
    },
    async listModels() {
      if (options.hang) return new Promise(() => undefined);
      if (options.fail) throw new Error('offline');
      return (options.models ?? []).map((id) => ({ id }));
    },
    async chat() {
      throw new Error('chat not used');
    },
  };
}

describe('inference role configuration', () => {
  it('uses legacy TENSORFOLD_* variables for the planner and falls back the worker to the same endpoint', () => {
    const configs = loadRoleInferenceConfigs({
      TENSORFOLD_BASE_URL: 'http://127.0.0.1:8080/v1',
      TENSORFOLD_MODEL: 'DeepSeek-V4.1-Flash-1214',
      TENSORFOLD_API_KEY: 'planner-secret',
      TENSORFOLD_TIMEOUT_MS: '120000',
      TENSORFOLD_MAX_TOKENS: '8192',
    });

    expect(configs.planner).toEqual({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'DeepSeek-V4.1-Flash-1214',
      apiKey: 'planner-secret',
      timeoutMs: 120_000,
      maxTokens: 8_192,
    });
    expect(configs.worker).toEqual(configs.planner);
  });

  it('prefers PLANNER_INFERENCE_* variables over legacy TENSORFOLD_* variables', () => {
    const config = loadTensorFoldConfig({
      TENSORFOLD_BASE_URL: 'http://127.0.0.1:8080/v1',
      TENSORFOLD_MODEL: 'legacy-model',
      TENSORFOLD_API_KEY: 'legacy-key',
      TENSORFOLD_TIMEOUT_MS: '1000',
      TENSORFOLD_MAX_TOKENS: '100',
      PLANNER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
      PLANNER_INFERENCE_MODEL: 'planner-model',
      PLANNER_INFERENCE_API_KEY: 'planner-key',
      PLANNER_INFERENCE_TIMEOUT_MS: '60000',
      PLANNER_INFERENCE_MAX_TOKENS: '4096',
    });

    expect(config).toEqual({
      baseUrl: 'http://127.0.0.1:8300/v1',
      model: 'planner-model',
      apiKey: 'planner-key',
      timeoutMs: 60_000,
      maxTokens: 4_096,
    });
  });

  it('defaults to the original single-endpoint configuration when no role variables are set', () => {
    const configs = loadRoleInferenceConfigs({});

    expect(configs.planner).toEqual({
      baseUrl: DEFAULT_TENSORFOLD_BASE_URL,
      timeoutMs: DEFAULT_TENSORFOLD_TIMEOUT_MS,
      maxTokens: DEFAULT_TENSORFOLD_MAX_TOKENS,
    });
    expect(configs.worker).toEqual(configs.planner);
    expect(inferenceConfigsEqual(configs.worker, configs.planner)).toBe(true);
  });

  it('uses a distinct worker endpoint without inheriting the planner API key or model', () => {
    const configs = loadRoleInferenceConfigs({
      TENSORFOLD_BASE_URL: 'http://127.0.0.1:8080/v1',
      TENSORFOLD_MODEL: 'DeepSeek-V4.1-Flash-1214',
      TENSORFOLD_API_KEY: 'planner-secret',
      TENSORFOLD_TIMEOUT_MS: '120000',
      TENSORFOLD_MAX_TOKENS: '8192',
      WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
    });

    expect(configs.worker).toEqual({
      baseUrl: 'http://127.0.0.1:8300/v1',
      timeoutMs: 120_000,
      maxTokens: 8_192,
    });
    expect(configs.worker.apiKey).toBeUndefined();
    expect(configs.worker.model).toBeUndefined();
    expect(inferenceConfigsEqual(configs.worker, configs.planner)).toBe(false);
  });

  it('loads explicit worker endpoint, model, API key, timeout, and output budget', () => {
    const configs = loadRoleInferenceConfigs(
      {
        TENSORFOLD_BASE_URL: 'http://127.0.0.1:8080/v1',
        TENSORFOLD_MODEL: 'planner-model',
        TENSORFOLD_API_KEY: 'planner-secret',
        WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
        WORKER_INFERENCE_MODEL: 'Qwen4-35B-A3B',
        WORKER_INFERENCE_API_KEY: 'worker-secret',
        WORKER_INFERENCE_TIMEOUT_MS: '180000',
        WORKER_INFERENCE_MAX_TOKENS: '16384',
      },
      {
        worker: { model: 'override-worker-model' },
      },
    );

    expect(configs.worker).toEqual({
      baseUrl: 'http://127.0.0.1:8300/v1',
      model: 'override-worker-model',
      apiKey: 'worker-secret',
      timeoutMs: 180_000,
      maxTokens: 16_384,
    });
  });

  it('lets the worker override the model on the shared endpoint while keeping the planner key', () => {
    const configs = loadRoleInferenceConfigs({
      PLANNER_INFERENCE_BASE_URL: 'http://127.0.0.1:8080/v1/',
      PLANNER_INFERENCE_MODEL: 'planner-model',
      PLANNER_INFERENCE_API_KEY: 'shared-secret',
      WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8080/v1',
      WORKER_INFERENCE_MODEL: 'worker-model',
    });

    expect(configs.worker).toMatchObject({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'worker-model',
      apiKey: 'shared-secret',
    });
  });

  it('accepts an explicit empty worker API key for a distinct endpoint', () => {
    const configs = loadRoleInferenceConfigs({
      TENSORFOLD_API_KEY: 'planner-secret',
      WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
      WORKER_INFERENCE_API_KEY: '',
    });

    expect(configs.worker.apiKey).toBeUndefined();
  });

  it('rejects invalid worker timeout or output budgets with the worker variable name', () => {
    expect(() =>
      loadRoleInferenceConfigs({
        WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
        WORKER_INFERENCE_TIMEOUT_MS: '0',
      }),
    ).toThrow('WORKER_INFERENCE_TIMEOUT_MS must be a positive integer');
    expect(() =>
      loadRoleInferenceConfigs({
        WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
        WORKER_INFERENCE_MAX_TOKENS: '-1',
      }),
    ).toThrow('WORKER_INFERENCE_MAX_TOKENS must be a positive integer');
  });

  it('describes an API-key-free role snapshot for run configuration records', () => {
    const configs = loadRoleInferenceConfigs({
      PLANNER_INFERENCE_BASE_URL: 'http://127.0.0.1:8080/v1',
      PLANNER_INFERENCE_MODEL: 'DeepSeek-V4.1-Flash-1214',
      PLANNER_INFERENCE_API_KEY: 'planner-secret',
      WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
      WORKER_INFERENCE_MODEL: 'Qwen4-35B-A3B',
      WORKER_INFERENCE_API_KEY: 'worker-secret',
    });

    const snapshot = describeInferenceSnapshot(configs);
    expect(snapshot).toEqual({
      planner: {
        model: 'DeepSeek-V4.1-Flash-1214',
        modelSource: 'configured',
        baseUrl: 'http://127.0.0.1:8080/v1',
        maxTokens: DEFAULT_TENSORFOLD_MAX_TOKENS,
        timeoutMs: DEFAULT_TENSORFOLD_TIMEOUT_MS,
      },
      worker: {
        model: 'Qwen4-35B-A3B',
        modelSource: 'configured',
        baseUrl: 'http://127.0.0.1:8300/v1',
        maxTokens: DEFAULT_TENSORFOLD_MAX_TOKENS,
        timeoutMs: DEFAULT_TENSORFOLD_TIMEOUT_MS,
      },
    });
    expect(JSON.stringify(snapshot)).not.toContain('secret');
  });

  it('validates role base URLs with the role-specific variable name', () => {
    expect(() =>
      loadRoleInferenceConfigs({
        WORKER_INFERENCE_BASE_URL: 'not-a-url',
      }),
    ).toThrow('WORKER_INFERENCE_BASE_URL is not a valid URL');
    expect(() =>
      loadRoleInferenceConfigs({
        PLANNER_INFERENCE_BASE_URL: 'ftp://127.0.0.1:8080/v1',
        WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
      }),
    ).toThrow('PLANNER_INFERENCE_BASE_URL must use http or https');
    expect(() =>
      loadRoleInferenceConfigs({
        TENSORFOLD_BASE_URL: 'http://user:pass@127.0.0.1:8080/v1',
        WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
      }),
    ).toThrow('TENSORFOLD_BASE_URL must not contain credentials');
    expect(() =>
      loadRoleInferenceConfigs({
        TENSORFOLD_BASE_URL: 'http://127.0.0.1:8080/v1',
        WORKER_INFERENCE_BASE_URL: 'http://user:pass@127.0.0.1:8300/v1',
      }),
    ).toThrow('WORKER_INFERENCE_BASE_URL must not contain credentials');
  });

  it('resolves discovered and configured model IDs for snapshots', async () => {
    const autoConfigs = loadRoleInferenceConfigs({
      PLANNER_INFERENCE_BASE_URL: 'http://127.0.0.1:8080/v1',
      WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
    });
    const discovered = await resolveInferenceSnapshot(autoConfigs, {
      planner: fakeClient({ defaultModel: 'planner-auto' }),
      worker: fakeClient({ models: ['worker-auto'] }),
    });
    expect(discovered.planner).toMatchObject({
      model: 'planner-auto',
      modelSource: 'discovered',
      baseUrl: 'http://127.0.0.1:8080/v1',
    });
    expect(discovered.worker).toMatchObject({
      model: 'worker-auto',
      modelSource: 'discovered',
      baseUrl: 'http://127.0.0.1:8300/v1',
    });

    const configuredConfigs = loadRoleInferenceConfigs({
      PLANNER_INFERENCE_BASE_URL: 'http://127.0.0.1:8080/v1',
      PLANNER_INFERENCE_MODEL: 'planner-explicit',
      WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
      WORKER_INFERENCE_MODEL: 'worker-explicit',
    });
    const configured = await resolveInferenceSnapshot(configuredConfigs, {
      planner: fakeClient({ fail: true }),
      worker: fakeClient({ fail: true }),
    });
    expect(configured.planner).toMatchObject({
      model: 'planner-explicit',
      modelSource: 'configured',
    });
    expect(configured.worker).toMatchObject({
      model: 'worker-explicit',
      modelSource: 'configured',
    });
  });

  it('records unresolved models when discovery fails or times out', async () => {
    const configs = loadRoleInferenceConfigs({
      PLANNER_INFERENCE_BASE_URL: 'http://127.0.0.1:8080/v1',
      WORKER_INFERENCE_BASE_URL: 'http://127.0.0.1:8300/v1',
    });
    const snapshot = await resolveInferenceSnapshot(
      configs,
      {
        planner: fakeClient({ fail: true }),
        worker: fakeClient({ hang: true }),
      },
      { discoveryTimeoutMs: 10 },
    );
    expect(snapshot.planner).toMatchObject({ model: null, modelSource: 'unresolved' });
    expect(snapshot.worker).toMatchObject({ model: null, modelSource: 'unresolved' });
  });

  it('parses valid stored inference snapshots and ignores legacy or malformed values', () => {
    const valid = {
      planner: {
        model: 'planner-model',
        modelSource: 'configured' as const,
        baseUrl: 'http://127.0.0.1:8080/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
      worker: {
        model: null,
        modelSource: 'unresolved' as const,
        baseUrl: 'http://127.0.0.1:8300/v1',
        maxTokens: 16_384,
        timeoutMs: 300_000,
      },
    };
    expect(parseStoredInferenceSnapshot(valid)).toEqual(valid);
    expect(parseStoredInferenceSnapshot('standard')).toBeNull();
    expect(parseStoredInferenceSnapshot({ planner: {}, worker: {} })).toBeNull();
  });
});
