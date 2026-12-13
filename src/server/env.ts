import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Loads the workspace .env file when it exists.
 *
 * Variables already present in the host environment take precedence.
 */
export function loadLocalEnv(path = resolve(process.cwd(), '.env')): void {
  if (process.env.SPEC_LATHE_SKIP_DOTENV === '1') return;
  if (existsSync(path)) {
    process.loadEnvFile(path);
  }
}
