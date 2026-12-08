import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildApp } from './app';
import { loadLocalEnv } from './env';
import { loadVmConfig } from './vm/config';

loadLocalEnv();

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 4310);
const dbPath = process.env.SPEC_LATHE_DB_PATH ?? 'data/spec-lathe.db';
const agentsDir = process.env.SPEC_LATHE_AGENTS_DIR ?? 'agents';
const staticDir = resolve(process.env.SPEC_LATHE_STATIC_DIR ?? 'dist/client');

if (dbPath !== ':memory:') {
  mkdirSync(dirname(dbPath), { recursive: true });
}

const vmConfig = loadVmConfig();

const app = await buildApp({
  dbPath,
  agentsDir,
  staticDir,
  logger: true,
  vmConfig,
});

try {
  await app.listen({ host, port });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
