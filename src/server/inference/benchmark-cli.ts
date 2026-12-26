import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadLocalEnv } from '../env';
import { formatBenchmarkReport, runTensorFoldBenchmark } from './benchmark';
import { loadRoleInferenceConfigs, type InferenceRole } from './config';
import { TensorFoldClient } from './tensorfold';

const HELP = `Spec Lathe inference benchmark (OpenAI-compatible)

Usage:
  npm run benchmark:tensorfold -- [options]
  npm run benchmark:worker -- [options]

Options:
  --role ROLE         Inference role to test: planner or worker (default: planner)
  --base-url URL      Server URL (default: role base URL; planner falls back to
                      http://127.0.0.1:8080/v1, worker falls back to planner)
  --model ID          Served model name (default: role model or first model listed)
  --concurrency N     Concurrent sessions to verify, 1-8 (default: 8)
  --timeout MS        Request timeout in milliseconds (default: role timeout or 300000)
  --out PATH          Write the full JSON report to a file
  --json              Print the JSON report instead of the human-readable summary
  --help              Show this help

The planner role uses PLANNER_INFERENCE_* with legacy TENSORFOLD_* variables accepted.
The worker role uses WORKER_INFERENCE_* and falls back to the planner configuration when
WORKER_INFERENCE_BASE_URL is unset. API keys are never written to the report.
`;

function positiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseRole(value: string | undefined): InferenceRole {
  if (value === undefined || value === 'planner') {
    return 'planner';
  }
  if (value === 'worker') {
    return 'worker';
  }
  throw new Error('--role must be either planner or worker');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      role: { type: 'string' },
      'base-url': { type: 'string' },
      model: { type: 'string' },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(HELP);
    return;
  }

  loadLocalEnv();

  const role = parseRole(values.role);
  const overrides = {
    baseUrl: values['base-url'],
    model: values.model,
    timeoutMs: positiveInteger(values.timeout, '--timeout'),
  };
  const configs = loadRoleInferenceConfigs(
    process.env,
    role === 'worker' ? { worker: overrides } : { planner: overrides },
  );
  const config = configs[role];

  const client = new TensorFoldClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    timeoutMs: config.timeoutMs,
    maxTokens: config.maxTokens,
  });

  const report = await runTensorFoldBenchmark(client, {
    model: config.model,
    concurrency: positiveInteger(values.concurrency, '--concurrency'),
  });

  if (values.out) {
    const outputPath = resolve(values.out);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  console.log(values.json ? JSON.stringify(report, null, 2) : formatBenchmarkReport(report));
  if (values.out && !values.json) {
    console.log(`\nReport written to ${resolve(values.out)}`);
  }

  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(message);
  process.exitCode = 1;
});
