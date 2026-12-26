import { describe, expect, it } from 'vitest';
import { InferenceError } from './errors';
import { TensorFoldClient, type FetchLike } from './tensorfold';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
}

const chatResponse = {
  id: 'chat-1',
  model: 'local-model',
  choices: [
    {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: {
              name: 'record_benchmark',
              arguments: '{"label":"spec-lathe","slots":8}',
            },
          },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: {
    prompt_tokens: 12,
    completion_tokens: 7,
    total_tokens: 19,
    prompt_tokens_details: { cached_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 2 },
  },
};

describe('TensorFoldClient', () => {
  it('discovers the served model and normalizes chat usage and tool calls', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = requestUrl(input);
      requests.push({ url, init });
      if (url === 'http://127.0.0.1:8080/v1/models') {
        return json({ data: [{ id: 'local-model', capabilities: { structures: true } }] });
      }
      if (url === 'http://127.0.0.1:8080/health') {
        return json({ status: 'ok', model: 'local-model' });
      }
      if (url === 'http://127.0.0.1:8080/v1/chat/completions') {
        return json(chatResponse);
      }
      throw new Error(`Unexpected URL ${url}`);
    };
    const client = new TensorFoldClient({
      baseUrl: 'http://127.0.0.1:8080',
      apiKey: 'secret',
      timeoutMs: 1000,
      maxTokens: 512,
      fetch: fetchImpl,
    });

    expect(client.baseUrl).toBe('http://127.0.0.1:8080/v1');
    const health = await client.health();
    expect(health).toEqual({ status: 'ok', model: 'local-model' });

    const response = await client.chat({
      messages: [{ role: 'user', content: 'Call the tool.' }],
      maxTokens: 128,
      temperature: 0,
    });

    expect(requests.map((request) => request.url)).toEqual([
      'http://127.0.0.1:8080/health',
      'http://127.0.0.1:8080/v1/models',
      'http://127.0.0.1:8080/v1/chat/completions',
    ]);
    const chatRequest = requests[2];
    expect(chatRequest).toBeDefined();
    if (!chatRequest) {
      throw new Error('Missing chat request');
    }
    expect(new Headers(chatRequest.init?.headers).get('authorization')).toBe('Bearer secret');
    expect(requestBody(chatRequest.init)).toMatchObject({
      model: 'local-model',
      stream: false,
      max_tokens: 128,
      temperature: 0,
    });

    expect(response).toMatchObject({
      id: 'chat-1',
      model: 'local-model',
      content: '',
      finishReason: 'tool_calls',
      usage: {
        inputTokens: 12,
        outputTokens: 7,
        totalTokens: 19,
        reasoningTokens: 2,
        cachedInputTokens: 3,
      },
    });
    expect(response.toolCalls).toEqual([
      {
        id: 'call-1',
        name: 'record_benchmark',
        argumentsText: '{"label":"spec-lathe","slots":8}',
        arguments: { label: 'spec-lathe', slots: 8 },
        argumentsError: null,
      },
    ]);
  });

  it('normalizes the inferd ok/vision health response', async () => {
    const client = new TensorFoldClient({
      baseUrl: 'http://127.0.0.1:8300/v1',
      fetch: async (input) => {
        expect(requestUrl(input)).toBe('http://127.0.0.1:8300/health');
        return json({ ok: true, vision: { state: 'off', failed_attempts: 0 } });
      },
    });

    await expect(client.health()).resolves.toEqual({ status: 'ok', model: undefined });
  });

  it('serializes structured output and tool selection in the OpenAI wire format', async () => {
    let captured: Record<string, unknown> = {};
    const fetchImpl: FetchLike = async (_input, init) => {
      captured = requestBody(init);
      return json({
        id: 'chat-2',
        model: 'local-model',
        choices: [
          {
            message: { role: 'assistant', content: '{"status":"ok","agentSlots":8}' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 8,
          total_tokens: 28,
        },
      });
    };
    const client = new TensorFoldClient({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'local-model',
      fetch: fetchImpl,
    });

    await client.chat({
      messages: [{ role: 'user', content: 'Return JSON.' }],
      responseFormat: {
        name: 'probe',
        strict: true,
        schema: {
          type: 'object',
          required: ['status'],
          properties: { status: { type: 'string' } },
        },
      },
      tools: [
        {
          type: 'function',
          function: {
            name: 'record',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      toolChoice: { type: 'function', function: { name: 'record' } },
      parallelToolCalls: false,
      maxTokens: 64,
    });

    expect(captured.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'probe',
        schema: {
          type: 'object',
          required: ['status'],
          properties: { status: { type: 'string' } },
        },
        strict: true,
      },
    });
    expect(captured.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'record',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
    expect(captured.tool_choice).toEqual({
      type: 'function',
      function: { name: 'record' },
    });
    expect(captured.parallel_tool_calls).toBe(false);
  });

  it('preserves malformed tool arguments for caller recovery', async () => {
    const fetchImpl: FetchLike = async () =>
      json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call-bad',
                  function: { name: 'record', arguments: '{not-json' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    const client = new TensorFoldClient({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'local-model',
      fetch: fetchImpl,
    });

    const response = await client.chat({
      messages: [{ role: 'user', content: 'Call the tool.' }],
    });

    expect(response.toolCalls[0]).toMatchObject({
      name: 'record',
      argumentsText: '{not-json',
      arguments: null,
      argumentsError: 'Tool arguments were not valid JSON',
    });
  });

  it('maps HTTP errors without exposing the API key', async () => {
    const fetchImpl: FetchLike = async () =>
      json({ error: { message: 'Invalid API key', type: 'authentication_error' } }, 401);
    const client = new TensorFoldClient({
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: 'do-not-leak',
      model: 'local-model',
      fetch: fetchImpl,
    });

    await expect(
      client.chat({ messages: [{ role: 'user', content: 'Hello' }] }),
    ).rejects.toMatchObject({
      name: 'InferenceError',
      code: 'TENSORFOLD_HTTP_ERROR',
      status: 401,
      message: 'Invalid API key',
    });
    await expect(
      client.chat({ messages: [{ role: 'user', content: 'Hello' }] }),
    ).rejects.not.toThrow('do-not-leak');
  });

  it('turns request timeouts into a typed error', async () => {
    const fetchImpl: FetchLike = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    const client = new TensorFoldClient({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'local-model',
      timeoutMs: 5,
      fetch: fetchImpl,
    });

    await expect(
      client.chat({ messages: [{ role: 'user', content: 'Hello' }] }),
    ).rejects.toMatchObject({ code: 'TENSORFOLD_TIMEOUT' });
  });

  it('rejects invalid base URLs', () => {
    expect(
      () =>
        new TensorFoldClient({
          baseUrl: 'ftp://127.0.0.1:8080',
        }),
    ).toThrow(InferenceError);
  });
});
