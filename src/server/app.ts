import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { AppError } from './errors';
import type { InferenceSnapshot } from '../shared/types';
import {
  inferenceConfigsEqual,
  loadPlannerInferenceConfig,
  loadWorkerInferenceConfig,
  resolveInferenceSnapshot,
  type RoleInferenceConfigs,
} from './inference/config';
import { TensorFoldClient } from './inference/tensorfold';
import type { InferenceClient } from './inference/types';
import { openDatabase } from './persistence/database';
import { Store } from './persistence/store';
import { redactText, redactValue } from './redaction';
import { registerApi } from './routes';
import { AgentRuntime } from './services/agent-runtime';
import { ConfigurationLock } from './services/configuration-lock';
import {
  ContextManager,
  loadContextManagementConfig,
  type ContextManagementConfig,
} from './services/context-manager';
import { EnvironmentConfigService } from './services/environment-config-service';
import { ExecutionScheduler } from './services/execution-scheduler';
import { IntegrationService } from './services/integration-service';
import { PlannerService } from './services/planner-service';
import { RepoCredentialService } from './services/repo-credential-service';
import { SshRepositoryInspector, type RepositoryInspector } from './services/repository-inspector';
import { RunFinalizationService, type RunFinalizer } from './services/run-finalization-service';
import { RunService, type RunWorktreeProvisioner } from './services/run-service';
import { RunWorkspaceService } from './services/run-workspace-service';
import { WorktreeService, type TaskWorktreeCleaner } from './services/worktree-service';
import { NodeCommandRunner } from './vm/command-runner';
import { SshVmCommandExecutor } from './vm/command-executor';
import type { VmConfig } from './vm/config';
import { VmError } from './vm/errors';
import { createVmService, type VmService } from './vm/service';
import { SshExecutor } from './vm/ssh';

export interface BuildAppOptions {
  dbPath: string;
  agentsDir: string;
  staticDir?: string;
  logger?: boolean;
  inferenceClient?: InferenceClient;
  plannerInferenceClient?: InferenceClient;
  workerInferenceClient?: InferenceClient;
  inferenceConfigs?: RoleInferenceConfigs;
  vmConfig?: VmConfig | null;
  vmService?: VmService;
  repoCredentialService?: RepoCredentialService;
  environmentConfigService?: EnvironmentConfigService;
  runWorkspaceService?: RunWorkspaceService;
  worktreeService?: RunWorktreeProvisioner;
  worktreeCleaner?: TaskWorktreeCleaner;
  finalizer?: RunFinalizer;
  agentRuntime?: AgentRuntime;
  executionScheduler?: ExecutionScheduler;
  integrationService?: IntegrationService;
  repositoryInspector?: RepositoryInspector;
  contextManager?: ContextManager;
  contextConfig?: Partial<ContextManagementConfig>;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const legacyInjectedClient = options.inferenceClient;
  const injectedPlannerClient = options.plannerInferenceClient ?? legacyInjectedClient;
  const injectedWorkerClient = options.workerInferenceClient ?? legacyInjectedClient;
  const partiallyInjected =
    Boolean(options.plannerInferenceClient || options.workerInferenceClient) &&
    (!injectedPlannerClient || !injectedWorkerClient);
  if (partiallyInjected && !options.inferenceConfigs) {
    throw new Error(
      'inferenceConfigs is required when injecting only plannerInferenceClient or workerInferenceClient',
    );
  }
  const database = openDatabase(options.dbPath);
  const store = new Store(database);
  const configurationLock = new ConfigurationLock();
  let plannerConfig = options.inferenceConfigs?.planner;
  let workerConfig = options.inferenceConfigs?.worker;
  if (!options.inferenceConfigs) {
    if (!injectedPlannerClient) {
      plannerConfig = loadPlannerInferenceConfig(process.env);
    }
    if (!injectedWorkerClient) {
      workerConfig = loadWorkerInferenceConfig(process.env, plannerConfig);
    }
  }
  const plannerInferenceClient =
    injectedPlannerClient ??
    new TensorFoldClient({
      ...plannerConfig!,
    });
  const shareWorkerClient =
    !injectedPlannerClient &&
    !injectedWorkerClient &&
    plannerConfig !== undefined &&
    workerConfig !== undefined &&
    inferenceConfigsEqual(workerConfig, plannerConfig);
  const workerInferenceClient =
    injectedWorkerClient ??
    (shareWorkerClient
      ? plannerInferenceClient
      : new TensorFoldClient({
          ...workerConfig!,
        }));
  const snapshotConfigs: RoleInferenceConfigs | undefined =
    plannerConfig && workerConfig ? { planner: plannerConfig, worker: workerConfig } : undefined;
  const inferenceSnapshotProvider: (() => Promise<InferenceSnapshot>) | undefined = snapshotConfigs
    ? () =>
        resolveInferenceSnapshot(snapshotConfigs, {
          planner: plannerInferenceClient,
          worker: workerInferenceClient,
        })
    : undefined;
  const app = Fastify({
    logger: options.logger
      ? {
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers.cookie',
              'res.headers["set-cookie"]',
              '*.password',
              '*.secret',
              '*.token',
              '*.apiKey',
              '*.api_key',
            ],
            censor: '[redacted]',
          },
        }
      : false,
    bodyLimit: 2_000_000,
  });
  const vmService =
    options.vmService ?? (options.vmConfig ? createVmService(options.vmConfig, store) : null);
  const sshExecutor = options.vmConfig
    ? new SshExecutor(new NodeCommandRunner(), {
        user: options.vmConfig.sshUser,
        port: options.vmConfig.sshPort,
        keyPath: options.vmConfig.sshKeyPath,
        knownHostsPath: options.vmConfig.sshKnownHostsPath,
        connectTimeoutSeconds: options.vmConfig.sshConnectTimeoutSeconds,
        commandTimeoutMs: options.vmConfig.commandTimeoutMs,
      })
    : null;
  const vmCommandExecutor =
    vmService && sshExecutor ? new SshVmCommandExecutor(vmService, sshExecutor) : null;
  const repoCredentialService =
    options.repoCredentialService ??
    (vmCommandExecutor && options.vmConfig
      ? new RepoCredentialService({
          store,
          vm: vmCommandExecutor,
          workspaceRoot: options.vmConfig.workspaceRoot,
        })
      : null);
  const environmentConfigService =
    options.environmentConfigService ??
    new EnvironmentConfigService({
      store,
      vmService,
      vm: vmCommandExecutor,
      vmConfig: options.vmConfig ?? null,
      configurationLock,
    });
  const runWorkspaceService =
    options.runWorkspaceService ??
    (vmCommandExecutor && options.vmConfig
      ? new RunWorkspaceService({
          store,
          vm: vmCommandExecutor,
          workspaceRoot: options.vmConfig.workspaceRoot,
        })
      : null);
  const realWorktrees =
    vmCommandExecutor && options.vmConfig
      ? new WorktreeService({
          store,
          vm: vmCommandExecutor,
          workspaceRoot: options.vmConfig.workspaceRoot,
        })
      : null;
  const worktreeService = options.worktreeService ?? realWorktrees;
  const worktreeCleaner = options.worktreeCleaner ?? realWorktrees;
  const contextManager =
    options.contextManager ??
    new ContextManager({
      store,
      inference: workerInferenceClient,
      config: loadContextManagementConfig(process.env, options.contextConfig),
    });
  const agentRuntime =
    options.agentRuntime ??
    (realWorktrees && vmCommandExecutor
      ? new AgentRuntime({
          store,
          inference: workerInferenceClient,
          vm: vmCommandExecutor,
          worktrees: realWorktrees,
          contextManager,
        })
      : null);
  const integrationService =
    options.integrationService ??
    (vmCommandExecutor && options.vmConfig
      ? new IntegrationService({
          store,
          vm: vmCommandExecutor,
          worktreeCleaner: worktreeCleaner ?? undefined,
        })
      : null);
  const finalizer =
    options.finalizer ??
    (vmCommandExecutor && options.vmConfig
      ? new RunFinalizationService({
          store,
          vm: vmCommandExecutor,
          workspaceRoot: options.vmConfig.workspaceRoot,
          worktreeCleaner: worktreeCleaner ?? undefined,
          integrator: integrationService ?? undefined,
        })
      : null);
  const executionScheduler =
    options.executionScheduler ??
    (agentRuntime
      ? new ExecutionScheduler({
          store,
          runtime: agentRuntime,
          integrator: integrationService ?? undefined,
          finalizer: finalizer ?? undefined,
        })
      : null);
  const repositoryInspector =
    options.repositoryInspector ??
    (vmCommandExecutor && options.vmConfig
      ? new SshRepositoryInspector({
          store,
          vm: vmCommandExecutor,
          workspaceRoot: options.vmConfig.workspaceRoot,
        })
      : null);
  const service = new RunService(
    store,
    options.agentsDir,
    8,
    runWorkspaceService ?? undefined,
    worktreeService ?? undefined,
    executionScheduler ?? undefined,
    finalizer ?? undefined,
    configurationLock,
    contextManager.config.maxTokens,
    typeof repositoryInspector?.runTool === 'function',
    inferenceSnapshotProvider,
  );
  const plannerService = new PlannerService(
    store,
    service,
    plannerInferenceClient,
    repositoryInspector ?? undefined,
    contextManager,
  );

  if (vmService) {
    app.addHook('onReady', async () => {
      void vmService
        .reconcile()
        .then((instance) => {
          app.log.info(
            { vm: instance.vmName, status: instance.status, ip: instance.ipAddress },
            'VM reconciliation completed',
          );
        })
        .catch((error) => {
          app.log.error({ err: error }, 'VM reconciliation failed');
        });
    });
  }

  app.addHook('onReady', async () => {
    const reconciled = store.reconcileInterruptedRuns();
    if (reconciled.runs > 0) {
      app.log.warn(reconciled, 'Reconciled interrupted runs');
    }
    const reconciledGit = store.reconcileInterruptedGitOperations();
    if (reconciledGit.operations > 0) {
      app.log.warn(reconciledGit, 'Reconciled interrupted Git/PR operations');
    }
    const reconciledConfirmations = store.reconcilePendingWorktreeCleanupConfirmations();
    if (reconciledConfirmations > 0) {
      app.log.warn(
        { confirmations: reconciledConfirmations },
        'Reconciled interrupted worktree cleanup confirmations',
      );
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: redactText(error.message),
          details: error.details === undefined ? undefined : redactValue(error.details),
        },
      });
    }

    if (error instanceof VmError) {
      return reply.code(503).send({
        error: {
          code: error.code,
          message: redactText(error.message),
          details: error.details === undefined ? undefined : redactValue(error.details),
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
          message: redactText(error instanceof Error ? error.message : 'Invalid request'),
        },
      });
    }

    const loggedError = {
      name: error instanceof Error ? error.name : 'Error',
      message: redactText(error instanceof Error ? error.message : String(error)),
      stack: error instanceof Error && error.stack ? redactText(error.stack) : undefined,
    };
    request.log.error({ err: loggedError }, 'Unhandled request error');
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An internal error occurred',
      },
    });
  });

  await app.register(
    async (instance) =>
      registerApi(
        instance,
        service,
        plannerService,
        repoCredentialService,
        environmentConfigService,
      ),
    {
      prefix: '/api',
    },
  );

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
    try {
      if (vmService && typeof vmService.shutdown === 'function') {
        await vmService.shutdown();
      }
    } catch (error) {
      app.log.error({ err: error }, 'VM shutdown failed');
    } finally {
      database.close();
    }
  });

  return app;
}
