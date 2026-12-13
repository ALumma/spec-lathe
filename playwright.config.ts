import { defineConfig, devices } from '@playwright/test';

const appPort = 4312;
const inferencePort = 4311;

export default defineConfig({
  testDir: './src/test/e2e',
  testMatch: '**/*.spec.ts',
  outputDir: 'test-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${appPort}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'npx tsx src/test/e2e/fake-inference-server.ts',
      port: inferencePort,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        FAKE_INFERENCE_PORT: String(inferencePort),
      },
    },
    {
      command: 'npm run build && node dist/server/main.js',
      port: appPort,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        HOST: '127.0.0.1',
        PORT: String(appPort),
        SPEC_LATHE_SKIP_DOTENV: '1',
        SPEC_LATHE_DB_PATH: ':memory:',
        SPEC_LATHE_AGENTS_DIR: 'agents',
        SPEC_LATHE_STATIC_DIR: 'dist/client',
        SPEC_LATHE_TART_VM_NAME: '',
        SPEC_LATHE_VM_SSH_KEY_PATH: '',
        TENSORFOLD_BASE_URL: `http://127.0.0.1:${inferencePort}`,
        TENSORFOLD_MODEL: 'fake-model',
        TENSORFOLD_API_KEY: '',
        TENSORFOLD_TIMEOUT_MS: '10000',
        TENSORFOLD_MAX_TOKENS: '4096',
      },
    },
  ],
});
