import { z } from 'zod';
import { InferenceError } from './errors';
import type { InferenceClient, InferenceModel, InferenceUsage } from './types';

export type BenchmarkCheckStatus = 'passed' | 'failed';

export interface BenchmarkCheck {
  id: string;
  label: string;
  status: BenchmarkCheckStatus;
  detail: string;
  durationMs: number;
  evidence?: unknown;
}

export interface TensorFoldBenchmarkReport {
  generatedAt: string;
  target: string;
  model: string | null;
  concurrency: number;
  passed: boolean;
  usage: InferenceUsage;
  checks: BenchmarkCheck[];
}

export interface TensorFoldBenchmarkOptions {
  model?: string;
  concurrency?: number;
  maxTokens?: number;
}

const structuredResultSchema = z
  .object({
    status: z.literal('ok'),
    agentSlots: z.literal(8),
  })
  .strict();

const toolArgumentsSchema = z
  .object({
    label: z.literal('spec-lathe'),
    slots: z.literal(8),
  })
  .strict();

const structuredJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'agentSlots'],
  properties: {
    status: { type: 'string', enum: ['ok'] },
    agentSlots: { type: 'integer', enum: [8] },
  },
} as const;

const benchmarkTool = {
  type: 'function' as const,
  function: {
    name: 'record_benchmark',
    description: 'Record a Spec Lathe concurrency benchmark observation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['label', 'slots'],
      properties: {
        label: { type: 'string', enum: ['spec-lathe'] },
        slots: { type: 'integer', enum: [8] },
      },
    },
    strict: true,
  },
};

function errorMessage(error: unknown): string {
  if (error instanceof InferenceError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function addUsage(total: InferenceUsage, usage: InferenceUsage): void {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  total.totalTokens += usage.totalTokens;
  total.reasoningTokens = (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
  total.cachedInputTokens =
    (total.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
}

async function runCheck(
  id: string,
  label: string,
  run: () => Promise<{ detail: string; evidence?: unknown }>,
): Promise<BenchmarkCheck> {
  const startedAt = Date.now();
  try {
    const result = await run();
    return {
      id,
      label,
      status: 'passed',
      detail: result.detail,
      durationMs: Date.now() - startedAt,
      evidence: result.evidence,
    };
  } catch (error) {
    return {
      id,
      label,
      status: 'failed',
      detail: errorMessage(error),
      durationMs: Date.now() - startedAt,
    };
  }
}

function normalizeConcurrency(value: number | undefined): number {
  const concurrency = value ?? 8;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error('Benchmark concurrency must be an integer from 1 to 8');
  }
  return concurrency;
}

export async function runTensorFoldBenchmark(
  client: InferenceClient,
  options: TensorFoldBenchmarkOptions = {},
): Promise<TensorFoldBenchmarkReport> {
  const concurrency = normalizeConcurrency(options.concurrency);
  const checks: BenchmarkCheck[] = [];
  const usage: InferenceUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  let model = options.model?.trim() || client.defaultModel || null;
  let models: InferenceModel[] = [];

  checks.push(
    await runCheck('health', 'Server health', async () => {
      const health = await client.health();
      model = model ?? health.model ?? null;
      if (health.status !== 'ok') {
        throw new Error(`Health endpoint returned status "${health.status}"`);
      }
      return { detail: `status=${health.status}`, evidence: health };
    }),
  );

  checks.push(
    await runCheck('models', 'Model discovery', async () => {
      models = await client.listModels();
      model = model ?? models[0]?.id ?? null;
      if (!model) {
        throw new Error('TensorFold returned no served models');
      }
      if (!models.some((entry) => entry.id === model)) {
        throw new Error(`Configured model "${model}" is not listed by /v1/models`);
      }
      return {
        detail: `${models.length} model(s); selected ${model}`,
        evidence: models,
      };
    }),
  );

  checks.push(
    await runCheck('chat', 'Basic chat completion', async () => {
      const response = await client.chat({
        messages: [
          {
            role: 'system',
            content: 'You are a capability probe. Follow the instruction exactly.',
          },
          {
            role: 'user',
            content: 'Reply with exactly SPEC_LATHE_OK and no other text.',
          },
        ],
        maxTokens: options.maxTokens ?? 64,
        temperature: 0,
      });
      addUsage(usage, response.usage);
      if (!response.content.includes('SPEC_LATHE_OK')) {
        throw new Error(`Unexpected completion: ${response.content.slice(0, 120)}`);
      }
      return {
        detail: `finish=${response.finishReason ?? 'unknown'} tokens=${response.usage.totalTokens}`,
        evidence: { id: response.id, model: response.model, usage: response.usage },
      };
    }),
  );

  checks.push(
    await runCheck('structured-json', 'Structured JSON schema', async () => {
      const response = await client.chat({
        messages: [
          {
            role: 'user',
            content:
              'Return one JSON object with status set to "ok" and agentSlots set to 8. ' +
              'Do not include Markdown fences or any other text.',
          },
        ],
        responseFormat: {
          name: 'spec_lathe_capability',
          description: 'Spec Lathe structured output capability probe.',
          strict: true,
          schema: structuredJsonSchema,
        },
        maxTokens: options.maxTokens ?? 128,
        temperature: 0,
      });
      addUsage(usage, response.usage);

      let parsed: unknown;
      try {
        parsed = JSON.parse(response.content);
      } catch {
        throw new Error(`Completion was not raw JSON: ${response.content.slice(0, 120)}`);
      }
      const result = structuredResultSchema.safeParse(parsed);
      if (!result.success) {
        throw new Error(`JSON did not match the requested schema: ${result.error.message}`);
      }
      return {
        detail: `structured result accepted (${response.usage.totalTokens} tokens)`,
        evidence: { result: result.data, usage: response.usage },
      };
    }),
  );

  checks.push(
    await runCheck('tool-calling', 'Tool calling', async () => {
      const response = await client.chat({
        messages: [
          {
            role: 'user',
            content:
              'Call the record_benchmark tool exactly once with label "spec-lathe" and slots 8. ' +
              'Do not answer with prose.',
          },
        ],
        tools: [benchmarkTool],
        toolChoice: { type: 'function', function: { name: 'record_benchmark' } },
        parallelToolCalls: false,
        maxTokens: options.maxTokens ?? 128,
        temperature: 0,
      });
      addUsage(usage, response.usage);

      const call = response.toolCalls.find(
        (candidate) => candidate.name === 'record_benchmark',
      );
      if (!call) {
        throw new Error('Model did not return a record_benchmark tool call');
      }
      if (call.argumentsError) {
        throw new Error(call.argumentsError);
      }
      const argumentsResult = toolArgumentsSchema.safeParse(call.arguments);
      if (!argumentsResult.success) {
        throw new Error(
          `Tool arguments did not match the requested schema: ${argumentsResult.error.message}`,
        );
      }
      return {
        detail: `record_benchmark called with valid arguments (${response.usage.totalTokens} tokens)`,
        evidence: {
          name: call.name,
          arguments: argumentsResult.data,
          usage: response.usage,
        },
      };
    }),
  );

  checks.push(
    await runCheck('concurrency', `${concurrency} concurrent sessions`, async () => {
      const startedAt = Date.now();
      const outcomes = await Promise.allSettled(
        Array.from({ length: concurrency }, (_, index) =>
          client.chat({
            messages: [
              {
                role: 'user',
                content: `Reply with exactly SLOT-${index} and no other text.`,
              },
            ],
            maxTokens: options.maxTokens ?? 32,
            temperature: 0,
          }),
        ),
      );

      let succeeded = 0;
      const evidence = outcomes.map((outcome, index) => {
        if (outcome.status === 'rejected') {
          return {
            index,
            ok: false,
            error: errorMessage(outcome.reason),
          };
        }
        addUsage(usage, outcome.value.usage);
        const ok = outcome.value.content.includes(`SLOT-${index}`);
        if (ok) {
          succeeded += 1;
        }
        return {
          index,
          ok,
          finish: outcome.value.finishReason,
          usage: outcome.value.usage,
          ...(ok ? {} : { content: outcome.value.content.slice(0, 80) }),
        };
      });

      const wallMs = Date.now() - startedAt;
      if (succeeded !== concurrency) {
        throw new Error(
          `Only ${succeeded}/${concurrency} concurrent sessions completed successfully`,
        );
      }
      return {
        detail: `${succeeded}/${concurrency} sessions in ${wallMs}ms`,
        evidence: { wallMs, outcomes: evidence },
      };
    }),
  );

  checks.push(
    await runCheck('usage', 'Token usage accounting', async () => {
      if (usage.totalTokens <= 0) {
        throw new Error('No token usage was reported by TensorFold');
      }
      if (usage.inputTokens <= 0 || usage.outputTokens <= 0) {
        throw new Error(
          `Incomplete usage totals: input=${usage.inputTokens}, output=${usage.outputTokens}`,
        );
      }
      return {
        detail:
          `input=${usage.inputTokens}, output=${usage.outputTokens}, ` +
          `total=${usage.totalTokens}`,
        evidence: usage,
      };
    }),
  );

  return {
    generatedAt: new Date().toISOString(),
    target: client.baseUrl,
    model,
    concurrency,
    passed: checks.every((check) => check.status === 'passed'),
    usage,
    checks,
  };
}

export function formatBenchmarkReport(report: TensorFoldBenchmarkReport): string {
  const lines = [
    'Spec Lathe TensorFold benchmark',
    `Target: ${report.target}`,
    `Model: ${report.model ?? 'unknown'}`,
    `Concurrency: ${report.concurrency}`,
    '',
  ];
  for (const check of report.checks) {
    lines.push(
      `${check.status === 'passed' ? 'PASS' : 'FAIL'}  ${check.label} (${check.durationMs}ms)`,
    );
    lines.push(`      ${check.detail}`);
  }
  lines.push('');
  const passedChecks = report.checks.filter((check) => check.status === 'passed').length;
  lines.push(
    `Result: ${report.passed ? 'PASS' : 'FAIL'} (${passedChecks}/${report.checks.length} checks)`,
  );
  lines.push(
    `Usage: input=${report.usage.inputTokens}, output=${report.usage.outputTokens}, total=${report.usage.totalTokens}`,
  );
  return lines.join('\n');
}
