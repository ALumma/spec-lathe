import { z } from 'zod';
import { InferenceError } from './errors';
import type {
  InferenceChatRequest,
  InferenceChatResponse,
  InferenceClient,
  InferenceHealth,
  InferenceMessage,
  InferenceModel,
  InferenceToolCall,
  InferenceUsage,
} from './types';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface TensorFoldClientOptions {
  baseUrl: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  maxTokens?: number;
  fetch?: FetchLike;
}

const contentPartSchema = z
  .object({
    type: z.string().optional(),
    text: z.string().optional(),
  })
  .passthrough();

const contentSchema = z.union([z.string(), z.array(contentPartSchema), z.null()]);

const rawToolCallSchema = z
  .object({
    id: z.string().optional(),
    type: z.string().optional(),
    function: z.object({
      name: z.string(),
      arguments: z.unknown(),
    }),
  })
  .passthrough();

const usageSchema = z
  .object({
    prompt_tokens: z.number().int().nonnegative().optional(),
    completion_tokens: z.number().int().nonnegative().optional(),
    total_tokens: z.number().int().nonnegative().optional(),
    input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
    prompt_tokens_details: z
      .object({ cached_tokens: z.number().int().nonnegative().optional() })
      .passthrough()
      .optional(),
    completion_tokens_details: z
      .object({ reasoning_tokens: z.number().int().nonnegative().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const chatResponseSchema = z
  .object({
    id: z.string().optional(),
    model: z.string().optional(),
    choices: z
      .array(
        z
          .object({
            message: z
              .object({
                content: contentSchema.optional(),
                reasoning_content: z.string().optional(),
                reasoning: z.string().optional(),
                tool_calls: z.array(rawToolCallSchema).optional(),
              })
              .passthrough(),
            finish_reason: z.string().nullable().optional(),
          })
          .passthrough(),
      )
      .min(1),
    usage: usageSchema.optional(),
  })
  .passthrough();

const modelEntrySchema = z
  .object({
    id: z.string(),
    created: z.number().optional(),
    capabilities: z.record(z.string(), z.boolean()).optional(),
  })
  .passthrough();

const modelListSchema = z
  .object({
    data: z.array(modelEntrySchema),
  })
  .passthrough();

const healthSchema = z
  .object({
    status: z.string().optional(),
    ok: z.boolean().optional(),
    model: z.string().optional(),
  })
  .passthrough();

const errorBodySchema = z
  .object({
    error: z
      .object({
        message: z.string().optional(),
        type: z.string().optional(),
        code: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

function normalizeBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new InferenceError('TENSORFOLD_BASE_URL is not a valid URL', {
      code: 'TENSORFOLD_INVALID_CONFIG',
    });
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InferenceError('TENSORFOLD_BASE_URL must use http or https', {
      code: 'TENSORFOLD_INVALID_CONFIG',
    });
  }
  if (url.username || url.password) {
    throw new InferenceError('TENSORFOLD_BASE_URL must not contain credentials', {
      code: 'TENSORFOLD_INVALID_CONFIG',
    });
  }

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
}

function normalizeContent(content: string | Array<{ text?: string }> | null): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => part.text ?? '')
      .filter(Boolean)
      .join('');
  }
  return '';
}

function normalizeToolCall(
  raw: z.infer<typeof rawToolCallSchema>,
  index: number,
): InferenceToolCall {
  const argumentsText =
    typeof raw.function.arguments === 'string'
      ? raw.function.arguments
      : JSON.stringify(raw.function.arguments ?? {});
  let parsedArguments: unknown = null;
  let argumentsError: string | null = null;

  const source =
    typeof raw.function.arguments === 'string'
      ? raw.function.arguments.trim()
      : raw.function.arguments;

  if (typeof source === 'string') {
    if (!source) {
      argumentsError = 'Tool arguments were empty';
    } else {
      try {
        parsedArguments = JSON.parse(source);
      } catch {
        argumentsError = 'Tool arguments were not valid JSON';
      }
    }
  } else {
    parsedArguments = source;
  }

  if (
    !argumentsError &&
    (parsedArguments === null ||
      typeof parsedArguments !== 'object' ||
      Array.isArray(parsedArguments))
  ) {
    argumentsError = 'Tool arguments must be a JSON object';
  }

  return {
    id: raw.id ?? `tool-call-${index + 1}`,
    name: raw.function.name,
    argumentsText,
    arguments: argumentsError ? null : parsedArguments,
    argumentsError,
  };
}

function normalizeUsage(raw: z.infer<typeof usageSchema> | undefined): InferenceUsage {
  if (!raw) {
    throw new InferenceError('Inference response did not include token usage', {
      code: 'TENSORFOLD_PROTOCOL_ERROR',
    });
  }

  const inputTokens = raw.prompt_tokens ?? raw.input_tokens;
  const outputTokens = raw.completion_tokens ?? raw.output_tokens;
  if (inputTokens === undefined || outputTokens === undefined) {
    throw new InferenceError('Inference response included incomplete token usage', {
      code: 'TENSORFOLD_PROTOCOL_ERROR',
    });
  }

  const usage: InferenceUsage = {
    inputTokens,
    outputTokens,
    totalTokens: raw.total_tokens ?? inputTokens + outputTokens,
  };
  const reasoningTokens = raw.completion_tokens_details?.reasoning_tokens;
  const cachedInputTokens = raw.prompt_tokens_details?.cached_tokens;
  if (reasoningTokens !== undefined) {
    usage.reasoningTokens = reasoningTokens;
  }
  if (cachedInputTokens !== undefined) {
    usage.cachedInputTokens = cachedInputTokens;
  }
  return usage;
}

function toWireMessage(message: InferenceMessage): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    role: message.role,
    content: message.content,
  };
  if (message.name) {
    wire.name = message.name;
  }
  if (message.toolCallId) {
    wire.tool_call_id = message.toolCallId;
  }
  if (message.toolCalls?.length) {
    wire.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: call.argumentsText,
      },
    }));
  }
  return wire;
}

export class TensorFoldClient implements InferenceClient {
  readonly baseUrl: string;
  readonly defaultModel?: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly fetchImpl: FetchLike;
  private modelPromise?: Promise<string>;

  constructor(options: TensorFoldClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey?.trim() || undefined;
    this.defaultModel = options.model?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.maxTokens = options.maxTokens ?? 16_384;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);

    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new InferenceError('TENSORFOLD_TIMEOUT_MS must be a positive number', {
        code: 'TENSORFOLD_INVALID_CONFIG',
      });
    }
    if (!Number.isInteger(this.maxTokens) || this.maxTokens <= 0) {
      throw new InferenceError('TENSORFOLD_MAX_TOKENS must be a positive integer', {
        code: 'TENSORFOLD_INVALID_CONFIG',
      });
    }
  }

  async health(): Promise<InferenceHealth> {
    const body = await this.requestJson(this.healthUrl());
    const parsed = healthSchema.safeParse(body);
    if (!parsed.success) {
      throw new InferenceError('Inference server returned an invalid health response', {
        code: 'TENSORFOLD_PROTOCOL_ERROR',
        details: parsed.error.issues,
      });
    }
    const status =
      parsed.data.status ??
      (parsed.data.ok === true ? 'ok' : parsed.data.ok === false ? 'error' : 'unknown');
    return {
      status,
      model: parsed.data.model,
    };
  }

  async listModels(timeoutMs?: number): Promise<InferenceModel[]> {
    const body = await this.requestJson(this.endpoint('/models'), {}, timeoutMs);
    const parsed = modelListSchema.safeParse(body);
    if (!parsed.success) {
      throw new InferenceError('Inference server returned an invalid model list', {
        code: 'TENSORFOLD_PROTOCOL_ERROR',
        details: parsed.error.issues,
      });
    }
    return parsed.data.data.map((model) => ({
      id: model.id,
      created: model.created,
      capabilities: model.capabilities,
    }));
  }

  async chat(request: InferenceChatRequest): Promise<InferenceChatResponse> {
    const model = await this.resolveModel();
    const payload: Record<string, unknown> = {
      model,
      messages: request.messages.map(toWireMessage),
      stream: false,
      max_tokens: request.maxTokens ?? this.maxTokens,
    };

    if (request.temperature !== undefined) {
      payload.temperature = request.temperature;
    }
    if (request.topP !== undefined) {
      payload.top_p = request.topP;
    }
    if (request.seed !== undefined) {
      payload.seed = request.seed;
    }
    if (request.stop !== undefined) {
      payload.stop = request.stop;
    }
    if (request.parallelToolCalls !== undefined) {
      payload.parallel_tool_calls = request.parallelToolCalls;
    }
    if (request.tools !== undefined) {
      payload.tools = request.tools;
    }
    if (request.toolChoice !== undefined) {
      payload.tool_choice = request.toolChoice;
    }
    if (request.responseFormat !== undefined) {
      payload.response_format = {
        type: 'json_schema',
        json_schema: {
          name: request.responseFormat.name,
          description: request.responseFormat.description,
          schema: request.responseFormat.schema,
          strict: request.responseFormat.strict ?? true,
        },
      };
    }

    const body = await this.requestJson(this.endpoint('/chat/completions'), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const parsed = chatResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new InferenceError('Inference server returned an invalid chat response', {
        code: 'TENSORFOLD_PROTOCOL_ERROR',
        details: parsed.error.issues,
      });
    }

    const choice = parsed.data.choices[0];
    if (!choice) {
      throw new InferenceError('Inference server returned no choices', {
        code: 'TENSORFOLD_PROTOCOL_ERROR',
      });
    }

    return {
      id: parsed.data.id ?? '',
      model: parsed.data.model ?? model,
      content: normalizeContent(choice.message.content ?? null),
      reasoning: choice.message.reasoning_content ?? choice.message.reasoning ?? null,
      toolCalls: (choice.message.tool_calls ?? []).map(normalizeToolCall),
      finishReason: choice.finish_reason ?? null,
      usage: normalizeUsage(parsed.data.usage),
    };
  }

  async resolveModel(options: { timeoutMs?: number } = {}): Promise<string> {
    if (this.defaultModel) {
      return this.defaultModel;
    }
    if (!this.modelPromise) {
      const pending = this.discoverModel(options.timeoutMs);
      let tracked: Promise<string>;
      tracked = pending.catch((error: unknown) => {
        if (this.modelPromise === tracked) this.modelPromise = undefined;
        throw error;
      });
      this.modelPromise = tracked;
    }
    return this.modelPromise;
  }

  private async discoverModel(timeoutMs?: number): Promise<string> {
    const models = await this.listModels(timeoutMs);
    const first = models[0];
    if (!first) {
      throw new InferenceError('Inference server is not serving any models', {
        code: 'TENSORFOLD_MODEL_NOT_FOUND',
      });
    }
    return first.id;
  }

  private endpoint(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private healthUrl(): string {
    const url = new URL(this.baseUrl);
    const root = url.pathname.endsWith('/v1') ? url.pathname.slice(0, -'/v1'.length) : url.pathname;
    url.pathname = `${root.replace(/\/+$/, '')}/health`;
    return url.toString();
  }

  private async requestJson(
    url: string,
    init: RequestInit = {},
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;

    try {
      response = await this.fetchImpl(url, {
        ...init,
        headers: {
          accept: 'application/json',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new InferenceError(`Inference request timed out after ${timeoutMs}ms`, {
          code: 'TENSORFOLD_TIMEOUT',
          cause: error,
        });
      }
      throw new InferenceError('Could not reach inference server', {
        code: 'TENSORFOLD_UNAVAILABLE',
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new InferenceError('Inference server returned invalid JSON', {
            code: 'TENSORFOLD_PROTOCOL_ERROR',
          });
        }
      }
    }

    if (!response.ok) {
      const parsedError = errorBodySchema.safeParse(body);
      const serverMessage = parsedError.success ? parsedError.data.error.message : undefined;
      throw new InferenceError(
        serverMessage ?? `Inference request failed with status ${response.status}`,
        {
          code: 'TENSORFOLD_HTTP_ERROR',
          status: response.status,
          details: parsedError.success ? parsedError.data.error : undefined,
        },
      );
    }

    if (body === null) {
      throw new InferenceError('Inference server returned an empty response', {
        code: 'TENSORFOLD_PROTOCOL_ERROR',
      });
    }
    return body;
  }
}
