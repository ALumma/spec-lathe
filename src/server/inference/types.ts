export type InferenceMessageRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool';

export type InferenceToolChoice =
  'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

export interface InferenceToolCall {
  id: string;
  name: string;
  argumentsText: string;
  arguments: unknown;
  argumentsError: string | null;
}

export interface InferenceMessage {
  role: InferenceMessageRole;
  content: string | null;
  name?: string;
  toolCallId?: string;
  toolCalls?: InferenceToolCall[];
}

export interface InferenceFunctionTool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface InferenceJsonSchema {
  name: string;
  description?: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

export interface InferenceChatRequest {
  messages: InferenceMessage[];
  tools?: InferenceFunctionTool[];
  toolChoice?: InferenceToolChoice;
  parallelToolCalls?: boolean;
  responseFormat?: InferenceJsonSchema;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  seed?: number;
  stop?: string[];
}

export interface InferenceUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
}

export interface InferenceChatResponse {
  id: string;
  model: string;
  content: string;
  reasoning: string | null;
  toolCalls: InferenceToolCall[];
  finishReason: string | null;
  usage: InferenceUsage;
}

export interface InferenceModel {
  id: string;
  created?: number;
  capabilities?: Record<string, boolean>;
}

export interface InferenceHealth {
  status: string;
  model?: string;
}

/**
 * The single inference contract used by the planner and all agent sessions.
 * Model and sampling choices belong to the deployment configuration, not to
 * individual agents.
 */
export interface InferenceClient {
  readonly baseUrl: string;
  readonly defaultModel?: string;
  health(): Promise<InferenceHealth>;
  listModels(timeoutMs?: number): Promise<InferenceModel[]>;
  resolveModel?(options?: { timeoutMs?: number }): Promise<string>;
  chat(request: InferenceChatRequest): Promise<InferenceChatResponse>;
}
