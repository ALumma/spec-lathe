import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { AppError } from './errors';
import { openDatabase } from './persistence/database';
import { Store } from './persistence/store';
import { registerApi } from './routes';
import { RunService } from './services/run-service';

export interface BuildAppOptions {
  dbPath: string;
  agentsDir: string;
  staticDir?: string;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const database = openDatabase(options.dbPath);
  const store = new Store(database);
  const service = new RunService(store, options.agentsDir);
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 2_000_000,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      });
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'issues' in error &&
      Array.isArray(error.issues)
    ) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid request',
        },
      });
    }

    request.log.error({ err: error }, 'Unhandled request error');
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An internal error occurred',
      },
    });
  });

  await app.register(async (instance) => registerApi(instance, service), { prefix: '/api' });

  if (options.staticDir) {
    const staticDir = resolve(options.staticDir);
    if (existsSync(resolve(staticDir, 'index.html'))) {
      await app.register(fastifyStatic, {
        root: staticDir,
        prefix: '/',
        wildcard: false,
      });

      app.setNotFoundHandler((request, reply) => {
        if (request.url.startsWith('/api/')) {
          return reply.code(404).send({
            error: { code: 'NOT_FOUND', message: 'API route not found' },
          });
        }
        return reply.sendFile('index.html');
      });
    }
  }

  app.addHook('onClose', async () => {
    database.close();
  });

  return app;
}
