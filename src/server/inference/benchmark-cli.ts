import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadLocalEnv } from '../env';
import { formatBenchmarkReport, runTensorFoldBenchmark } from './benchmark';
import { loadTensorFoldConfig } from './config';
import { TensorFoldClient } from './tensorfold';

const HELP = `Spec Lathe TensorFold benchmark

Usage:
  npm run benchmark:tensorfold -- [options]

Options:
  --base-url URL      TensorFold server URL (default: TENSORFOLD_BASE_URL or http://127.0.0.1:8080/v1)
  --model ID          Served model name (default: TENSORFOLD_MODEL or first model listed)
  --concurrency N     Concurrent sessions to verify, 1-8 (default: 8)
  --timeout MS        Request timeout in milliseconds (default: TENSORFOLD_TIMEOUT_MS or 300000)
  --out PATH          Write the full JSON report to a file
  --json              Print the JSON report instead of the human-readable summary
  --help              Show this help

The API key is read from TENSORFOLD_API_KEY and is never written to the report.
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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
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

  const config = loadTensorFoldConfig(process.env, {
    baseUrl: values['base-url'],
    model: values.model,
    timeoutMs: positiveInteger(values.timeout, '--timeout'),
  });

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
