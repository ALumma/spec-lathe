import { describe, expect, it } from 'vitest';
import { runTensorFoldBenchmark } from './benchmark';
import type {
  InferenceChatRequest,
  InferenceChatResponse,
  InferenceClient,
  InferenceHealth,
  InferenceModel,
} from './types';

function chatResponse(
  content: string,
  toolCalls: InferenceChatResponse['toolCalls'] = [],
): InferenceChatResponse {
  return {
    id: 'benchmark-response',
    model: 'fake-model',
    content,
    reasoning: null,
    toolCalls,
    finishReason: 'stop',
    usage: {
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
    },
  };
}

class FakeInferenceClient implements InferenceClient {
  readonly baseUrl = 'http://fake.test/v1';
  readonly defaultModel = 'fake-model';
  readonly requests: InferenceChatRequest[] = [];

  constructor(private readonly structuredContent = '{"status":"ok","agentSlots":8}') {}

  async health(): Promise<InferenceHealth> {
    return { status: 'ok', model: 'fake-model' };
  }

  async listModels(): Promise<InferenceModel[]> {
    return [{ id: 'fake-model', capabilities: { structures: false } }];
  }

  async chat(request: InferenceChatRequest): Promise<InferenceChatResponse> {
    this.requests.push(request);
    const lastMessage = request.messages.at(-1)?.content ?? '';

    if (request.tools?.length) {
      return chatResponse('', [
        {
          id: 'call-1',
          name: 'record_benchmark',
          argumentsText: '{"label":"spec-lathe","slots":8}',
          arguments: { label: 'spec-lathe', slots: 8 },
          argumentsError: null,
        },
      ]);
    }

    if (request.responseFormat) {
      return chatResponse(this.structuredContent);
    }

    if (lastMessage.includes('SPEC_LATHE_OK')) {
      return chatResponse('SPEC_LATHE_OK');
    }

    const slot = lastMessage.match(/SLOT-(\d+)/)?.[0];
    return chatResponse(slot ?? 'SLOT-0');
  }
}

describe('TensorFold benchmark', () => {
  it('passes the capability checks and uses automatic tool choice', async () => {
    const client = new FakeInferenceClient();
    const report = await runTensorFoldBenchmark(client, { concurrency: 8 });

    expect(report.passed).toBe(true);
    expect(report.checks).toHaveLength(7);
    expect(report.checks.every((check) => check.status === 'passed')).toBe(true);
    expect(report.usage.totalTokens).toBe(33);

    const toolRequest = client.requests.find((request) => request.tools?.length);
    expect(toolRequest?.toolChoice).toBe('auto');
  });

  it('records a failed native structured-output check without aborting the benchmark', async () => {
    const client = new FakeInferenceClient('not json');
    const report = await runTensorFoldBenchmark(client, { concurrency: 2 });

    expect(report.passed).toBe(false);
    const structured = report.checks.find((check) => check.id === 'structured-json');
    expect(structured?.status).toBe('failed');
    expect(structured?.detail).toContain('not raw JSON');
    expect(report.checks.find((check) => check.id === 'tool-calling')?.status).toBe('passed');
    expect(report.checks.find((check) => check.id === 'concurrency')?.status).toBe('passed');
  });
});
