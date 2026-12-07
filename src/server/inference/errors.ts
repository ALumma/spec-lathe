export type InferenceErrorCode =
  | 'TENSORFOLD_INVALID_CONFIG'
  | 'TENSORFOLD_UNAVAILABLE'
  | 'TENSORFOLD_TIMEOUT'
  | 'TENSORFOLD_HTTP_ERROR'
  | 'TENSORFOLD_PROTOCOL_ERROR'
  | 'TENSORFOLD_MODEL_NOT_FOUND';

export class InferenceError extends Error {
  readonly code: InferenceErrorCode;
  readonly status?: number;
  readonly details?: unknown;

  constructor(
    message: string,
    options: {
      code: InferenceErrorCode;
      status?: number;
      details?: unknown;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = 'InferenceError';
    this.code = options.code;
    this.status = options.status;
    this.details = options.details;
  }
}
