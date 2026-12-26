import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializePlan, type Plan } from '../../shared/plan';
import type { RunAgentSnapshot } from '../domain/templates';
import type {
  InferenceChatRequest,
  InferenceChatResponse,
  InferenceClient,
  InferenceHealth,
  InferenceModel,
} from '../inference/types';
import { openDatabase, type DatabaseConnection } from '../persistence/database';
import { Store } from '../persistence/store';
import { clearRegisteredSecrets } from '../redaction';
import type { VmCommandExecutor } from '../vm/command-executor';
import type { CommandResult } from '../vm/command-runner';
import { AgentRuntime, availableTools } from './agent-runtime';
import { sendAgentMessage } from './communication-topology';
import { WorktreeService } from './worktree-service';

class LocalVmExecutor implements VmCommandExecutor {
  async run(command: string, options: { timeoutMs?: number } = {}): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      execFile(
        '/bin/sh',
        ['-lc', command],
        {
          timeout: options.timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout, stderr, exitCode: 0 });
            return;
          }
          if (typeof error.code === 'number') {
            resolve({ stdout, stderr, exitCode: error.code });
            return;
          }
          reject(error);
        },
      );
    });
  }
}

class FakeInferenceClient implements InferenceClient {
  readonly baseUrl = 'http://fake-inference';
  readonly defaultModel = 'fake-model';
  readonly requests: InferenceChatRequest[] = [];
  readonly responses: Array<InferenceChatResponse | Error> = [];
  onChat: ((request: InferenceChatRequest) => void) | null = null;

  async health(): Promise<InferenceHealth> {
    return { status: 'ok', model: this.defaultModel };
  }

  async listModels(): Promise<InferenceModel[]> {
    return [{ id: 'fake-model' }];
  }

  async chat(request: InferenceChatRequest): Promise<InferenceChatResponse> {
    this.requests.push(request);
    this.onChat?.(request);
    const response = this.responses.shift();
    if (!response) throw new Error('No fake inference response queued');
    if (response instanceof Error) throw response;
    return response;
  }
}

function response(
  calls: { name: string; args: Record<string, unknown> }[],
  content = '',
): InferenceChatResponse {
  return {
    id: randomUUID(),
    model: 'fake-model',
    content,
    reasoning: null,
    toolCalls: calls.map((call, index) => ({
      id: `call-${index + 1}`,
      name: call.name,
      argumentsText: JSON.stringify(call.args),
      arguments: call.args,
      argumentsError: null,
    })),
    finishReason: calls.length > 0 ? 'tool_calls' : 'stop',
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    },
  };
}

function plan(role = 'worker'): Plan {
  return materializePlan(
    {
      summary: 'Implement and verify a small change.',
      designMarkdown: '# Design',
      integrationPolicy: 'auto-merge',
      assumptions: [],
      blockingQuestions: [],
      requirements: [
        { id: 'R-1', title: 'Implement the change', source: 'PRD §1', disposition: 'planned' },
        { id: 'R-2', title: 'Verify the change', source: 'PRD §2', disposition: 'planned' },
      ],
      tasks: [
        {
          id: 'T-1',
          title: 'Implement the change',
          description: 'Update the README with the implemented marker.',
          role,
          requirementIds: ['R-1'],
          dependsOn: [],
          acceptanceCriteria: ['The project can be fetched'],
          fileScopes: ['README.md'],
        },
        {
          id: 'T-2',
          title: 'Verify the change',
          description: 'Review the change and evidence.',
          role: 'reviewer',
          requirementIds: ['R-2'],
          dependsOn: ['T-1'],
          acceptanceCriteria: ['The change is verified'],
          fileScopes: [],
        },
      ],
    },
    1,
  );
}

function roleAgent(role: string): RunAgentSnapshot {
  const writable = role !== 'reviewer';
  return {
    id: randomUUID(),
    templateKey: role,
    templateName: role,
    displayName: role,
    role,
    ordinal: 1,
    systemPrompt: `You are a ${role}.`,
    tools: writable
      ? ['repo_read', 'repo_write', 'shell', 'tests_run', 'git_commit']
      : ['repo_read', 'shell', 'tests_run'],
    permissions: writable ? ['workspace.read', 'workspace.write'] : ['workspace.read'],
    maxTurns: 10,
    configHash: 'hash',
    sourcePath: `agents/${role}.md`,
    status: 'idle',
  };
}

function messagingPlan(): Plan {
  return materializePlan(
    {
      summary: 'Exchange agent messages along the configured topology.',
      designMarkdown: '# Design',
      integrationPolicy: 'auto-merge',
      assumptions: [],
      blockingQuestions: [],
      requirements: [
        { id: 'R-1', title: 'Send a message', source: 'PRD §1', disposition: 'planned' },
        { id: 'R-2', title: 'Receive a message', source: 'PRD §2', disposition: 'planned' },
      ],
      tasks: [
        {
          id: 'T-1',
          title: 'Send a message',
          description: 'Message the second worker.',
          role: 'worker',
          requirementIds: ['R-1'],
          dependsOn: [],
          acceptanceCriteria: ['The message is sent'],
          fileScopes: ['README.md'],
        },
        {
          id: 'T-2',
          title: 'Receive a message',
          description: 'Process the inbound worker message.',
          role: 'worker',
          requirementIds: ['R-2'],
          dependsOn: [],
          acceptanceCriteria: ['The message is received'],
          fileScopes: ['README.md'],
        },
      ],
    },
    1,
  );
}

function messagingAgent(ordinal: number): RunAgentSnapshot {
  return {
    ...roleAgent('worker'),
    id: randomUUID(),
    displayName: `Worker ${ordinal}`,
    ordinal,
    tools: ['repo_read', 'repo_write', 'shell', 'tests_run', 'git_commit', 'agent_message'],
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('AgentRuntime', () => {
  let root: string;
  let workspaceRoot: string;
  let db: DatabaseConnection;
  let store: Store;
  let vm: LocalVmExecutor;
  let inference: FakeInferenceClient;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'spec-lathe-runtime-'));
    workspaceRoot = join(root, 'vm');
    db = openDatabase(':memory:');
    store = new Store(db);
    vm = new LocalVmExecutor();
    inference = new FakeInferenceClient();
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  async function createRun(
    role = 'worker',
    configOverrides: Record<string, unknown> = {},
    options: { roster?: RunAgentSnapshot[]; planOverride?: Plan } = {},
  ) {
    const project = store.createProject({
      id: randomUUID(),
      name: 'Runtime project',
      prdMarkdown: '# PRD\n\nCreate a small implementation.',
      prdHash: 'hash',
      repoUrl: 'https://github.com/example/spec-lathe.git',
      baseBranch: 'main',
      repoAccess: 'read',
      credentialRef: null,
    });
    const roster = options.roster ?? [roleAgent(role)];
    const agent = roster[0]!;
    const run = store.createRunWithAgents({
      id: randomUUID(),
      projectId: project.id,
      config: {
        repository: {
          repoUrl: project.repoUrl,
          baseBranch: project.baseBranch,
          repoAccess: project.repoAccess,
          credentialRef: null,
        },
        ...configOverrides,
      },
      roster,
    });

    const repoPath = join(workspaceRoot, 'runs', run.id, 'repo');
    await mkdir(dirname(repoPath), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repoPath]);
    git(repoPath, ['config', 'user.name', 'Spec Lathe']);
    git(repoPath, ['config', 'user.email', 'spec-lathe@localhost']);
    await writeFile(join(repoPath, 'README.md'), 'base\n');
    git(repoPath, ['add', 'README.md']);
    git(repoPath, ['commit', '-q', '-m', 'base']);
    const baseCommit = git(repoPath, ['rev-parse', 'HEAD']);

    store.upsertRunWorkspace({
      runId: run.id,
      vmInstanceId: null,
      repoUrl: project.repoUrl!,
      baseBranch: project.baseBranch,
      baseCommit,
      vmWorkspacePath: repoPath,
      cloneStatus: 'ready',
    });
    const content = options.planOverride ?? plan(role);
    store.savePlan(run.id, content);
    store.approvePlan(run.id, 1);
    store.startExecution(run.id, content);
    const tasks = store.listRunTasks(run.id);
    const task = tasks[0]!;

    const worktrees = new WorktreeService({ store, vm, workspaceRoot });
    const runtime = new AgentRuntime({ store, inference, vm, worktrees });
    return { project, run, agent, task, tasks, roster, repoPath, baseCommit, runtime };
  }

  it('normalizes legacy dotted template tool names to inference-safe names', () => {
    const names = availableTools(['repo.read', 'tests.run', 'shell']).map(
      (tool) => tool.function.name,
    );

    expect(names).toEqual(
      expect.arrayContaining([
        'repo_read',
        'tests_run',
        'shell',
        'git_status',
        'git_diff',
        'task_complete',
      ]),
    );
    expect(names).not.toContain('repo_write');
    expect(names).not.toContain('git_commit');
    expect(names).not.toContain('agent_message');
    expect(names).not.toContain('context_note');
    expect(names).not.toContain('context_recall');
    expect(availableTools(['agent.message']).map((tool) => tool.function.name)).toContain(
      'agent_message',
    );
    expect(availableTools(['context.note']).map((tool) => tool.function.name)).toContain(
      'context_note',
    );
    expect(
      availableTools(['context_note', 'context_recall']).map((tool) => tool.function.name),
    ).toEqual(expect.arrayContaining(['context_note', 'context_recall']));
  });

  it('completes one task through a fake tool loop and persists evidence', async () => {
    const { run, agent, task, repoPath, baseCommit, runtime } = await createRun();
    inference.responses.push(
      response([
        {
          name: 'repo_write',
          args: { path: 'README.md', content: 'implemented\n' },
        },
      ]),
      response([
        {
          name: 'tests_run',
          args: { command: 'grep -q implemented README.md' },
        },
      ]),
      response([{ name: 'git_commit', args: { message: 'Implement task T-1' } }]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Implemented the README marker.',
            acceptanceCriteria: [
              {
                criterion: '  the   project can be fetched ',
                evidence: 'README.md contains the implemented marker and was committed.',
              },
            ],
            tests: [
              {
                command: 'grep -q implemented README.md',
                exitCode: 0,
                summary: 'README marker found',
              },
            ],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    const result = await runtime.runTask(run.id, task.id);

    expect(result.task.status).toBe('succeeded');
    expect(result.attempt).toMatchObject({
      attemptNumber: 1,
      agentId: agent.id,
      status: 'succeeded',
      resultSummary: 'Implemented the README marker.',
    });
    expect(result.attempt.inferenceUsage.totalTokens).toBe(60);
    expect(result.session.status).toBe('completed');
    expect(result.commit).toBeTruthy();

    const evidence = store.listTaskEvidence(task.id);
    expect(evidence.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['tool', 'test', 'commit', 'summary']),
    );
    expect(store.listUsageLedger(run.id)).toHaveLength(4);
    expect(store.getRunAgentConfig(run.id, agent.id)?.status).toBe('idle');

    expect(await readFile(join(result.task.worktreePath!, 'README.md'), 'utf8')).toBe(
      'implemented\n',
    );
    expect(await readFile(join(repoPath, 'README.md'), 'utf8')).toBe('base\n');
    expect(git(result.task.worktreePath!, ['rev-parse', 'HEAD'])).not.toBe(baseCommit);
    expect(inference.requests).toHaveLength(4);
    expect(inference.requests[0]?.messages[1]?.content).toContain('Task T-1');
  });

  it('sends and delivers agent messages only along the configured topology', async () => {
    const workerOne = messagingAgent(1);
    const workerTwo = messagingAgent(2);
    const secret = ['github_pat', 'runtime', 'message', 'secret', '12345'].join('_');
    const { run, tasks, runtime } = await createRun(
      'worker',
      { communicationTopology: [{ source: 'worker:1', target: 'worker:2' }] },
      { roster: [workerOne, workerTwo], planOverride: messagingPlan() },
    );
    const sendTask = tasks.find((candidate) => candidate.planTaskId === 'T-1')!;
    const receiveTask = tasks.find((candidate) => candidate.planTaskId === 'T-2')!;

    inference.responses.push(
      response([
        {
          name: 'agent_message',
          args: {
            recipient: workerTwo.id,
            message: `Please verify the marker using ${secret}.`,
          },
        },
      ]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Sent the verification request.',
            acceptanceCriteria: [
              { criterion: 'The message is sent', evidence: 'agent_message succeeded.' },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    const sent = await runtime.runTask(run.id, sendTask.id, { agentId: workerOne.id });
    expect(sent.task.status).toBe('succeeded');
    expect(inference.requests[0]?.messages[0]?.content).toContain(
      `You may use agent_message only with these permitted recipients`,
    );
    expect(inference.requests[0]?.messages[0]?.content).toContain(workerTwo.id);
    expect(inference.requests[0]?.tools?.map((tool) => tool.function.name)).toContain(
      'agent_message',
    );

    const messages = store.listAgentMessages(run.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      senderAgentId: workerOne.id,
      recipientAgentId: workerTwo.id,
      taskId: sendTask.id,
      deliveredAt: null,
    });
    expect(messages[0]?.content).toContain('[redacted]');
    expect(messages[0]?.content).not.toContain(secret);
    expect(store.listEvents(run.id).some((event) => event.type === 'agent.message.sent')).toBe(
      true,
    );
    expect(
      store.listToolCalls(run.id).find((call) => call.toolName === 'agent_message'),
    ).toMatchObject({
      status: 'completed',
      ok: true,
    });

    inference.responses.push(
      response([{ name: 'git_status', args: {} }]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Processed the inbound message.',
            acceptanceCriteria: [
              { criterion: 'The message is received', evidence: 'Inbound context delivered.' },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );
    const received = await runtime.runTask(run.id, receiveTask.id, { agentId: workerTwo.id });
    expect(received.task.status).toBe('succeeded');
    const countInbound = (request: InferenceChatRequest | undefined): number =>
      (request?.messages ?? []).filter(
        (message) =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.includes('Agent message from Worker 1') &&
          message.content.includes('Please verify the marker'),
      ).length;
    expect(inference.requests).toHaveLength(4);
    expect(countInbound(inference.requests[2])).toBe(1);
    expect(countInbound(inference.requests[3])).toBe(1);
    const delivered = store.listAgentMessages(run.id)[0]!;
    expect(delivered.deliveredAt).toBeTruthy();
    expect(
      store.listEvents(run.id).filter((event) => event.type === 'agent.message.delivered'),
    ).toHaveLength(1);
    expect(store.listAgentMessages(run.id, { agentId: workerTwo.id })).toHaveLength(1);
    expect(store.listAgentMessages(run.id, { agentId: 'someone-else' })).toEqual([]);
  });

  it('keeps inbound messages pending when inference fails and delivers them on retry', async () => {
    const workerOne = messagingAgent(1);
    const workerTwo = messagingAgent(2);
    const { run, tasks, runtime } = await createRun(
      'worker',
      { communicationTopology: [{ source: 'worker:1', target: 'worker:2' }] },
      { roster: [workerOne, workerTwo], planOverride: messagingPlan() },
    );
    const receiveTask = tasks.find((candidate) => candidate.planTaskId === 'T-2')!;
    const sent = sendAgentMessage({
      store,
      runId: run.id,
      sender: store.getRunAgentConfig(run.id, workerOne.id)!,
      recipientRef: workerTwo.id,
      content: 'Please survive the inference outage.',
    });
    expect(sent.ok).toBe(true);

    inference.responses.push(new Error('inference outage'));
    await expect(
      runtime.runTask(run.id, receiveTask.id, { agentId: workerTwo.id }),
    ).rejects.toThrow('inference outage');
    expect(store.getTask(receiveTask.id)?.status).toBe('failed');
    expect(store.listAgentMessages(run.id)[0]?.deliveredAt).toBeNull();
    expect(store.listEvents(run.id).some((event) => event.type === 'agent.message.delivered')).toBe(
      false,
    );

    inference.responses.push(
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Processed the message after retry.',
            acceptanceCriteria: [
              { criterion: 'The message is received', evidence: 'Retried delivery succeeded.' },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );
    const result = await runtime.runTask(run.id, receiveTask.id, { agentId: workerTwo.id });
    expect(result.task.status).toBe('succeeded');
    expect(
      inference.requests[1]?.messages.some(
        (message) =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.includes('Please survive the inference outage.'),
      ),
    ).toBe(true);
    expect(store.listAgentMessages(run.id)[0]?.deliveredAt).toBeTruthy();
    expect(
      store.listEvents(run.id).filter((event) => event.type === 'agent.message.delivered'),
    ).toHaveLength(1);
  });

  it('rejects agent messages that are not permitted by the configured topology', async () => {
    const workerOne = messagingAgent(1);
    const workerTwo = messagingAgent(2);
    const { run, tasks, runtime } = await createRun(
      'worker',
      { communicationTopology: [{ source: 'planner:1', target: 'worker:1' }] },
      { roster: [workerOne, workerTwo], planOverride: messagingPlan() },
    );
    const sendTask = tasks.find((candidate) => candidate.planTaskId === 'T-1')!;
    inference.responses.push(
      response([
        {
          name: 'agent_message',
          args: { recipient: workerTwo.id, message: 'This edge is not configured.' },
        },
      ]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Completed without sending.',
            acceptanceCriteria: [
              { criterion: 'The message is sent', evidence: 'The edge was forbidden.' },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    const sent = await runtime.runTask(run.id, sendTask.id, { agentId: workerOne.id });
    expect(sent.task.status).toBe('succeeded');
    expect(store.listAgentMessages(run.id)).toEqual([]);
    expect(inference.requests[0]?.messages[0]?.content).toContain(
      'No outgoing agent_message recipients are permitted',
    );
    const evidence = store.listTaskEvidence(sendTask.id);
    expect(
      evidence.some(
        (entry) =>
          entry.kind === 'tool' &&
          (entry.payload as { name?: string }).name === 'agent_message' &&
          JSON.stringify(entry.payload).includes('COMMUNICATION_NOT_ALLOWED'),
      ),
    ).toBe(true);
    expect(store.listEvents(run.id).some((event) => event.type === 'agent.message.sent')).toBe(
      false,
    );
  });

  it('persists full inference, conversation, tool, terminal, checkpoint, and artifact history with redaction', async () => {
    const secret = 'github_pat_runtime_secret_1234567890';
    const { run, agent, task, runtime } = await createRun();
    inference.responses.push(
      response(
        [{ name: 'shell', args: { command: `printf '${secret}'` } }],
        `Inspecting with ${secret}`,
      ),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Captured observability history.',
            acceptanceCriteria: [
              {
                criterion: 'The project can be fetched',
                evidence: 'Verified history persistence.',
              },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    await runtime.runTask(run.id, task.id);

    const requests = store.listInferenceRequests(run.id);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      runId: run.id,
      agentId: agent.id,
      taskId: task.id,
      purpose: 'task',
      status: 'succeeded',
      model: 'fake-model',
      finishReason: 'tool_calls',
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    expect(requests[0]?.response).toMatchObject({
      content: 'Inspecting with [redacted]',
    });
    expect(JSON.stringify(requests)).not.toContain(secret);

    const messages = store.listConversationMessages(run.id);
    expect(messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
    ]);
    expect(messages[2]?.content).toContain('[redacted]');
    expect(messages[2]?.toolCalls).toEqual([
      expect.objectContaining({ id: 'call-1', name: 'shell' }),
    ]);
    expect(messages[3]?.name).toBe('shell');
    expect(JSON.stringify(messages)).not.toContain(secret);
    expect(store.listConversationMessages(run.id, { agentId: agent.id })).toHaveLength(6);

    const toolCalls = store.listToolCalls(run.id);
    expect(toolCalls.map((call) => call.toolName)).toEqual(['shell', 'task_complete']);
    expect(toolCalls[0]).toMatchObject({
      status: 'completed',
      ok: true,
      exitCode: 0,
    });
    expect(toolCalls[0]?.output).toContain('[redacted]');
    expect(JSON.stringify(toolCalls)).not.toContain(secret);

    const terminal = store.listTerminalCommands(run.id);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      toolName: 'shell',
      exitCode: 0,
      ok: true,
    });
    expect(JSON.stringify(terminal)).not.toContain(secret);
    expect(terminal[0]?.stdout).toContain('[redacted]');

    const checkpoints = store.listCheckpoints(run.id);
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints.every((checkpoint) => checkpoint.label === 'after_tool_call')).toBe(true);
    expect(checkpoints.map((checkpoint) => checkpoint.toolCallId)).toEqual(['call-1', 'call-1']);
    expect(JSON.stringify(checkpoints)).not.toContain(secret);

    const artifacts = store.listArtifacts(run.id);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      kind: 'completion',
      name: 'task-T-1-completion.json',
      mediaType: 'application/json',
    });
    expect(artifacts[0]?.content).toContain('Captured observability history.');

    const eventTypes = store.listEvents(run.id).map((event) => event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        'agent.inference.completed',
        'agent.tool.completed',
        'run.checkpoint.created',
        'run.artifact.created',
      ]),
    );
    expect(JSON.stringify(store.listEvents(run.id))).not.toContain(secret);
  });

  it('injects environment variables and VM secrets into shell commands with redaction', async () => {
    const { run, task, runtime } = await createRun();
    store.upsertEnvironmentVariable({ name: 'STYLE', value: 'blue' });
    const secret = 'github_pat_runtime_env_secret_123456';
    const secretPath = join(root, 'deploy-token');
    await writeFile(secretPath, secret);
    store.upsertEnvironmentSecret({ name: 'DEPLOY_TOKEN', vmPath: secretPath });

    inference.responses.push(
      response([
        {
          name: 'shell',
          args: { command: `printf '%s:%s' "$STYLE" "$DEPLOY_TOKEN"` },
        },
      ]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Read configured environment values.',
            acceptanceCriteria: [
              {
                criterion: 'The project can be fetched',
                evidence: 'Verified environment injection.',
              },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    await runtime.runTask(run.id, task.id);

    const toolCalls = store.listToolCalls(run.id);
    expect(toolCalls[0]?.output).toContain('blue:');
    expect(toolCalls[0]?.output).toContain('[redacted]');
    expect(toolCalls[0]?.output).not.toContain(secret);
    expect(JSON.stringify(inference.requests)).not.toContain(secret);
    expect(JSON.stringify(store.listTerminalCommands(run.id))).not.toContain(secret);
    expect(JSON.stringify(store.listEvents(run.id))).not.toContain(secret);
  });

  it('rehydrates a persisted VM-backed secret for exact redaction after restart', async () => {
    clearRegisteredSecrets();
    const { run, task, runtime } = await createRun();
    const secret = '12345678';
    const secretPath = join(root, 'persisted-secret');
    await writeFile(secretPath, secret);
    store.upsertEnvironmentSecret({ name: 'OPAQUE_TOKEN', vmPath: secretPath });

    inference.responses.push(
      response([{ name: 'shell', args: { command: `printf '%s' "$OPAQUE_TOKEN"` } }]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Read a rehydrated secret.',
            acceptanceCriteria: [
              { criterion: 'The project can be fetched', evidence: 'Verified redaction.' },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    await runtime.runTask(run.id, task.id);

    const toolCalls = store.listToolCalls(run.id);
    expect(toolCalls[0]?.output).toContain('[redacted]');
    expect(toolCalls[0]?.output).not.toContain(secret);
    expect(JSON.stringify(inference.requests)).not.toContain(secret);
  });

  it('fails the task before running tools when a secret file is missing', async () => {
    const { run, task, runtime } = await createRun();
    store.upsertEnvironmentSecret({
      name: 'MISSING_TOKEN',
      vmPath: join(root, 'missing-secret'),
    });

    await expect(runtime.runTask(run.id, task.id)).rejects.toMatchObject({
      code: 'ENVIRONMENT_SECRET_HYDRATION_FAILED',
    });
    expect(store.listToolCalls(run.id)).toEqual([]);
    expect(store.listTerminalCommands(run.id)).toEqual([]);
    expect(inference.requests).toHaveLength(0);
    expect(store.getTask(task.id)?.status).toBe('queued');
    expect(store.listTaskAttempts(task.id)).toEqual([]);
    expect(store.countFailedTaskAttempts(task.id)).toBe(0);
  });

  it('blocks tool execution when secret hydration fails transiently', async () => {
    const { run, task, runtime } = await createRun();
    const secretPath = join(root, 'transient-secret');
    await writeFile(secretPath, '12345678');
    store.upsertEnvironmentSecret({ name: 'TRANSIENT_TOKEN', vmPath: secretPath });
    const originalRun = vm.run.bind(vm);
    let hydrateAttempts = 0;
    vm.run = async (command, options) => {
      if (
        command.startsWith('cat -- ') &&
        command.includes('transient-secret') &&
        hydrateAttempts === 0
      ) {
        hydrateAttempts += 1;
        throw new Error('ssh timeout');
      }
      return originalRun(command, options);
    };

    await expect(runtime.runTask(run.id, task.id)).rejects.toMatchObject({
      code: 'ENVIRONMENT_SECRET_HYDRATION_FAILED',
    });
    expect(hydrateAttempts).toBe(1);
    expect(store.listToolCalls(run.id)).toEqual([]);
    expect(store.listTerminalCommands(run.id)).toEqual([]);
    expect(inference.requests).toHaveLength(0);
    expect(store.getTask(task.id)?.status).toBe('queued');
    expect(store.listTaskAttempts(task.id)).toEqual([]);
  });

  it('records RUN_STOPPED instead of a task failure if stopped during hydration', async () => {
    const { run, task, runtime } = await createRun();
    store.upsertEnvironmentSecret({
      name: 'MISSING_TOKEN',
      vmPath: join(root, 'missing-secret'),
    });
    const originalRun = vm.run.bind(vm);
    vm.run = async (command, options) => {
      if (command.startsWith('cat -- ') && command.includes('missing-secret')) {
        store.stopRun(run.id);
        throw new Error('ssh timeout');
      }
      return originalRun(command, options);
    };

    await expect(runtime.runTask(run.id, task.id)).rejects.toMatchObject({
      code: 'RUN_STOPPED',
    });
    expect(store.getTask(task.id)?.status).toBe('queued');
    expect(store.listTaskAttempts(task.id)).toEqual([]);
    expect(store.getRun(run.id)?.status).toBe('stopped');
  });

  it('uses the applied run environment snapshot instead of live edits', async () => {
    const { run, task, runtime } = await createRun('worker', {
      environment: {
        variables: [{ name: 'STYLE', value: 'snapshot-value', valueHash: 'hash' }],
        secrets: [],
      },
    });
    store.upsertEnvironmentVariable({ name: 'STYLE', value: 'live-value' });

    inference.responses.push(
      response([{ name: 'shell', args: { command: `printf '%s' "$STYLE"` } }]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Read applied environment.',
            acceptanceCriteria: [
              { criterion: 'The project can be fetched', evidence: 'Observed snapshot value.' },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    await runtime.runTask(run.id, task.id);

    const toolCalls = store.listToolCalls(run.id);
    expect(toolCalls[0]?.output).toContain('snapshot-value');
    expect(toolCalls[0]?.output).not.toContain('live-value');
  });

  it('does not dispatch tool calls when the run is stopped while inference is in flight', async () => {
    const { run, task, runtime } = await createRun('worker', {
      environment: {
        variables: [{ name: 'STYLE', value: 'before-stop', valueHash: 'hash' }],
        secrets: [],
      },
    });
    let releaseResponse!: () => void;
    let chatStartedResolve!: () => void;
    const chatStarted = new Promise<void>((resolve) => {
      chatStartedResolve = resolve;
    });
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    inference.chat = async (request) => {
      inference.requests.push(request);
      chatStartedResolve();
      await responseGate;
      return response([{ name: 'shell', args: { command: `printf '%s' "$STYLE"` } }]);
    };

    const taskRun = runtime.runTask(run.id, task.id);
    await chatStarted;
    store.stopRun(run.id);
    store.upsertEnvironmentVariable({ name: 'STYLE', value: 'after-stop' });
    releaseResponse();

    await expect(taskRun).rejects.toMatchObject({ code: 'RUN_STOPPED' });
    expect(store.listToolCalls(run.id)).toEqual([]);
    expect(store.listTerminalCommands(run.id)).toEqual([]);
  });

  it('does not claim from an old execution generation after stop/resume during hydration', async () => {
    const { run, task, runtime } = await createRun();
    const secretPath = join(root, 'generation-secret');
    await writeFile(secretPath, '12345678');
    store.upsertEnvironmentSecret({ name: 'GENERATION_TOKEN', vmPath: secretPath });
    const plan = store.getPlan(run.id)!;
    const originalRun = vm.run.bind(vm);
    let releaseHydration!: () => void;
    let hydrationStarted!: () => void;
    const hydrationGate = new Promise<void>((resolve) => {
      releaseHydration = resolve;
    });
    const hydrationStartedPromise = new Promise<void>((resolve) => {
      hydrationStarted = resolve;
    });
    let interceptHydration = true;
    vm.run = async (command, options) => {
      if (
        interceptHydration &&
        command.startsWith('cat -- ') &&
        command.includes('generation-secret')
      ) {
        hydrationStarted();
        await hydrationGate;
        return originalRun(command, options);
      }
      return originalRun(command, options);
    };

    const staleRun = runtime.runTask(run.id, task.id);
    await hydrationStartedPromise;
    store.stopRun(run.id);
    store.resumeRun(run.id, 'approved');
    store.startExecution(run.id, plan);
    expect(store.getRunExecutionGeneration(run.id)).toBe(2);
    interceptHydration = false;
    releaseHydration();

    await expect(staleRun).rejects.toMatchObject({ code: 'RUN_STOPPED' });
    expect(store.getTask(task.id)?.status).toBe('queued');
    expect(store.listTaskAttempts(task.id)).toEqual([]);

    inference.responses.push(
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Completed after resuming with a new generation.',
            acceptanceCriteria: [
              { criterion: 'The project can be fetched', evidence: 'Verified generation guard.' },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );
    const result = await runtime.runTask(run.id, task.id);
    expect(result.task.status).toBe('succeeded');
    expect(store.listTaskAttempts(task.id)).toHaveLength(1);
  });

  it('blocks destructive shell commands and continues with evidence', async () => {
    const { run, task, runtime } = await createRun();
    inference.responses.push(
      response([{ name: 'shell', args: { command: 'git push origin main' } }]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'No changes were needed.',
            acceptanceCriteria: [
              {
                criterion: 'The project can be fetched',
                evidence: 'Verified without changing the repository.',
              },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    const result = await runtime.runTask(run.id, task.id);

    expect(result.task.status).toBe('succeeded');
    const blocked = store
      .listTaskEvidence(task.id)
      .find((entry) => entry.kind === 'tool' && entry.summary === 'shell failed');
    expect(blocked?.payload).toMatchObject({
      error: expect.stringContaining('COMMAND_BLOCKED'),
    });
  });

  it('nudges a text-only reply and continues the tool loop', async () => {
    const { run, task, runtime } = await createRun();
    inference.responses.push(
      response([], 'I have finished the work.'),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'No repository changes were required.',
            acceptanceCriteria: [
              {
                criterion: 'The project can be fetched',
                evidence: 'Verified the existing behavior.',
              },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    const result = await runtime.runTask(run.id, task.id);

    expect(result.task.status).toBe('succeeded');
    expect(inference.requests).toHaveLength(2);
    expect(inference.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining('You must call one of the provided tools'),
        }),
      ]),
    );
  });

  it('fails the task when the agent never calls a tool after bounded nudges', async () => {
    const { run, task, agent, runtime } = await createRun();
    inference.responses.push(
      response([], 'I am done.'),
      response([], 'I am still done.'),
      response([], 'I remain done.'),
    );

    await expect(runtime.runTask(run.id, task.id)).rejects.toMatchObject({
      code: 'AGENT_NO_TOOL_CALL',
    });

    expect(inference.requests).toHaveLength(3);
    expect(store.getTask(task.id)?.status).toBe('failed');
    expect(store.listTaskAttempts(task.id)[0]?.status).toBe('failed');
    expect(store.getRunAgentConfig(run.id, agent.id)?.status).toBe('idle');
    expect(store.listTaskEvidence(task.id).some((entry) => entry.kind === 'error')).toBe(true);
  });

  it('treats a user stop as a stoppable attempt rather than a failure', async () => {
    const { run, task, agent, runtime } = await createRun();
    inference.responses.push(
      response([{ name: 'git_status', args: {} }]),
      response([{ name: 'git_status', args: {} }]),
    );
    inference.onChat = () => {
      if (inference.requests.length === 2) store.stopRun(run.id);
    };

    await expect(runtime.runTask(run.id, task.id)).rejects.toMatchObject({
      code: 'RUN_STOPPED',
    });

    expect(store.getTask(task.id)).toMatchObject({
      status: 'queued',
      error: null,
      attemptCount: 1,
    });
    expect(store.countFailedTaskAttempts(task.id)).toBe(0);
    const attempt = store.listTaskAttempts(task.id)[0]!;
    expect(attempt.status).toBe('stopped');
    expect(attempt.error).toBe('Execution stopped by user');
    const session = db
      .prepare('SELECT status FROM agent_sessions WHERE task_id = ?')
      .get(task.id) as { status: string };
    expect(session.status).toBe('stopped');
    expect(store.getRunAgentConfig(run.id, agent.id)?.status).toBe('idle');
    expect(store.listEvents(run.id).some((event) => event.type === 'run.task.stopped')).toBe(true);
    expect(store.listTaskEvidence(task.id).some((entry) => entry.kind === 'stopped')).toBe(true);
  });

  it('requires passing recorded test evidence for tester completion', async () => {
    const { run, task, runtime } = await createRun('tester');
    const completion = {
      summary: 'Ran the readiness test.',
      acceptanceCriteria: [
        {
          criterion: 'The project can be fetched',
          evidence: 'The readiness marker test passed.',
        },
      ],
      unresolvedIssues: [],
    };
    inference.responses.push(
      response([{ name: 'tests_run', args: { command: 'test -f ready.txt' } }]),
      response([
        {
          name: 'task_complete',
          args: {
            ...completion,
            tests: [{ command: 'test -f ready.txt', exitCode: 1, summary: 'missing file' }],
          },
        },
      ]),
      response([{ name: 'repo_write', args: { path: 'ready.txt', content: 'ready\n' } }]),
      response([{ name: 'tests_run', args: { command: 'test -f ready.txt' } }]),
      response([{ name: 'git_commit', args: { message: 'Add ready marker' } }]),
      response([
        {
          name: 'task_complete',
          args: {
            ...completion,
            tests: [{ command: 'test -f ready.txt', exitCode: 0, summary: 'passed' }],
          },
        },
      ]),
    );

    const result = await runtime.runTask(run.id, task.id);

    expect(result.task.status).toBe('succeeded');
    expect(inference.requests).toHaveLength(6);
    const evidence = store.listTaskEvidence(task.id);
    const tests = evidence.filter((entry) => entry.kind === 'test');
    expect(tests.map((entry) => (entry.payload as { exitCode: number }).exitCode)).toEqual([1, 0]);
    const rejected = evidence.find(
      (entry) => entry.kind === 'tool' && entry.summary === 'task_complete failed',
    );
    expect((rejected?.payload as { error?: string }).error).toContain(
      'cannot complete while tests are failing',
    );
  });

  it('requires a structured reviewer verdict and records review evidence', async () => {
    const { run, task, runtime } = await createRun('reviewer');
    const acceptanceCriteria = [
      {
        criterion: 'The project can be fetched',
        evidence: 'Inspected the repository diff.',
      },
    ];
    inference.responses.push(
      response([{ name: 'git_diff', args: {} }]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Looks fine.',
            acceptanceCriteria,
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Changes requested.',
            acceptanceCriteria,
            tests: [],
            unresolvedIssues: [],
            review: {
              verdict: 'fail',
              findings: ['Missing edge case'],
              requiredChanges: ['Add the edge-case test'],
            },
          },
        },
      ]),
    );

    const result = await runtime.runTask(run.id, task.id);

    expect(result.task.status).toBe('succeeded');
    expect(inference.requests).toHaveLength(3);
    const evidence = store.listTaskEvidence(task.id);
    const review = evidence.find((entry) => entry.kind === 'review');
    expect(review?.payload).toMatchObject({
      verdict: 'fail',
      requiredChanges: ['Add the edge-case test'],
    });
    const rejected = evidence.find(
      (entry) => entry.kind === 'tool' && entry.summary === 'task_complete failed',
    );
    expect((rejected?.payload as { error?: string }).error).toContain('structured review verdict');
  });

  it('automatically compacts task context with token-based sizing and preserves original history', async () => {
    const { run, agent, task } = await createRun();
    const worktrees = new WorktreeService({ store, vm, workspaceRoot });
    const compactionRuntime = new AgentRuntime({
      store,
      inference,
      vm,
      worktrees,
      contextConfig: {
        maxTokens: 4000,
        compactionTriggerTokens: 150,
        recentTokens: 20,
        summaryTokens: 50,
        toolOutputTokens: 120,
        notesTokens: 50,
      },
    });
    inference.responses.push(
      response([
        {
          name: 'shell',
          args: { command: `node -e "process.stdout.write('x'.repeat(4000))"` },
        },
      ]),
      response([], 'Compacted summary of the initial task context.'),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Completed after automatic context compaction.',
            acceptanceCriteria: [
              {
                criterion: 'The project can be fetched',
                evidence: 'Verified after the context was compacted.',
              },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    const result = await compactionRuntime.runTask(run.id, task.id);

    expect(result.task.status).toBe('succeeded');
    const compactions = store.listContextCompactions(run.id);
    expect(compactions).toHaveLength(1);
    expect(compactions[0]).toMatchObject({
      scope: 'task',
      agentId: agent.id,
      taskId: task.id,
      attemptId: result.attempt.id,
      sessionId: result.session.id,
      summary: 'Compacted summary of the initial task context.',
    });
    expect(compactions[0]!.compactedMessageCount).toBeGreaterThan(0);
    expect(compactions[0]!.tokenCountBefore).toBeGreaterThan(compactions[0]!.tokenCountAfter);
    expect(result.attempt.inferenceUsage.totalTokens).toBe(45);

    const requests = store.listInferenceRequests(run.id);
    expect(requests.map((request) => request.purpose)).toEqual([
      'task',
      'context_compaction',
      'task',
    ]);
    expect(inference.requests).toHaveLength(3);
    expect(inference.requests[2]?.messages[0]?.role).toBe('system');
    expect(
      inference.requests[2]?.messages.some((message) =>
        message.content?.includes('Compacted summary of the initial task context.'),
      ),
    ).toBe(true);
    expect(store.listUsageLedger(run.id)).toHaveLength(3);
    expect(
      store
        .listEvents(run.id)
        .some(
          (event) =>
            event.type === 'context.compacted' &&
            (event.payload as { compactionId?: number }).compactionId === compactions[0]!.id,
        ),
    ).toBe(true);

    const conversation = store.listConversationMessages(run.id);
    expect(conversation.some((message) => message.content?.includes('Task T-1'))).toBe(true);
    const compactionSummaryMessage = conversation.find((message) =>
      message.content?.includes('Compacted summary of the initial task context.'),
    );
    expect(compactionSummaryMessage).toBeDefined();
    expect(compactionSummaryMessage?.content).not.toContain('context_recall');
    expect(inference.requests[0]?.messages[0]?.content).not.toContain('Use context_note');
    expect(inference.requests[0]?.messages[0]?.content).not.toContain('Use context_recall');
    const shellToolMessage = conversation.find(
      (message) => message.role === 'tool' && message.name === 'shell',
    );
    expect(shellToolMessage?.content).toContain('truncated to fit context token budget');
    const shellCall = store.listToolCalls(run.id).find((call) => call.toolName === 'shell');
    expect(shellCall?.output?.length).toBe(4000);
  });

  it('persists working notes and retrieves them with context_recall tools', async () => {
    const worker: RunAgentSnapshot = {
      ...roleAgent('worker'),
      tools: [...roleAgent('worker').tools, 'context_note', 'context_recall'],
    };
    const { run, agent, task, runtime } = await createRun('worker', {}, { roster: [worker] });
    inference.responses.push(
      response([
        {
          name: 'context_note',
          args: {
            key: 'implementation-plan',
            content: 'Remember the marker and keep the change scoped to README.md.',
            tags: ['planning'],
          },
        },
      ]),
      response([
        {
          name: 'context_recall',
          args: { query: 'marker', scope: 'all', limit: 5 },
        },
      ]),
      response([
        {
          name: 'task_complete',
          args: {
            summary: 'Persisted and recalled working notes.',
            acceptanceCriteria: [
              {
                criterion: 'The project can be fetched',
                evidence: 'Verified using the recalled working note.',
              },
            ],
            tests: [],
            unresolvedIssues: [],
          },
        },
      ]),
    );

    const result = await runtime.runTask(run.id, task.id);

    expect(result.task.status).toBe('succeeded');
    const notes = store.listWorkingNotes(run.id, { agentId: agent.id });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      key: 'implementation-plan',
      content: 'Remember the marker and keep the change scoped to README.md.',
      tags: ['planning'],
    });
    expect(inference.requests[0]?.messages[0]?.content).toContain(
      'Persistent working notes: (none yet)',
    );
    expect(inference.requests[0]?.messages[0]?.content).toContain('Use context_note');
    expect(inference.requests[0]?.messages[0]?.content).toContain('Use context_recall');
    expect(inference.requests[1]?.messages[0]?.content).toContain(
      'Remember the marker and keep the change scoped to README.md.',
    );
    const calls = store.listToolCalls(run.id);
    expect(calls.map((call) => call.toolName)).toEqual([
      'context_note',
      'context_recall',
      'task_complete',
    ]);
    const recallCall = calls.find((call) => call.toolName === 'context_recall');
    expect(recallCall?.output).toContain('implementation-plan');
    expect(recallCall?.output).toContain('Remember the marker');
    const eventTypes = store.listEvents(run.id).map((event) => event.type);
    expect(eventTypes).toEqual(expect.arrayContaining(['context.note.saved', 'context.recalled']));
  });

  it('atomically claims tasks and idle agents', async () => {
    const { run, task, agent } = await createRun();
    const secondTask = store.listRunTasks(run.id)[1]!;

    const attempt = store.createTaskAttempt({ taskId: task.id, agentId: agent.id });
    expect(attempt.taskId).toBe(task.id);

    expect(() => store.createTaskAttempt({ taskId: task.id, agentId: agent.id })).toThrow(
      expect.objectContaining({ code: 'TASK_NOT_RUNNABLE' }),
    );
    expect(() => store.createTaskAttempt({ taskId: secondTask.id, agentId: agent.id })).toThrow(
      expect.objectContaining({ code: 'AGENT_BUSY' }),
    );
    expect(store.getTask(secondTask.id)?.status).toBe('queued');
    expect(store.getTask(secondTask.id)?.attemptCount).toBe(0);
  });
});
