import type { TaskStatus } from '../../shared/status';

export type SchedulerAgentStatus = 'idle' | 'running';

export interface SchedulerAgent {
  id: string;
  role: string;
  status: SchedulerAgentStatus;
}

export interface SchedulerTask {
  id: string;
  role: string;
  dependsOn: string[];
  status: TaskStatus;
  assignedAgentId: string | null;
}

export interface Dispatch {
  taskId: string;
  agentId: string;
}

export interface SchedulerSnapshot {
  agents: SchedulerAgent[];
  tasks: SchedulerTask[];
  runningCount: number;
  maxConcurrent: number;
}

export class SchedulerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SchedulerError';
    this.code = code;
  }
}

/**
 * Deterministic task dispatcher.
 *
 * The planner proposes tasks. This class owns the queue and capacity limit.
 * It deliberately has no LLM calls and no I/O so its behavior is testable.
 */
export class Scheduler {
  private readonly agents: SchedulerAgent[];
  private readonly tasks: SchedulerTask[];
  private readonly taskById: Map<string, SchedulerTask>;
  private readonly maxConcurrent: number;

  constructor(input: {
    agents: Pick<SchedulerAgent, 'id' | 'role'>[];
    tasks: Pick<SchedulerTask, 'id' | 'role' | 'dependsOn'>[];
    maxConcurrent?: number;
  }) {
    const maxConcurrent = Math.min(input.maxConcurrent ?? 8, 8);
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new SchedulerError('INVALID_CONCURRENCY', 'maxConcurrent must be a positive integer');
    }

    this.agents = [];
    this.tasks = [];
    this.taskById = new Map();
    this.maxConcurrent = maxConcurrent;

    const agentIds = new Set<string>();
    for (const agent of input.agents) {
      if (agentIds.has(agent.id)) {
        throw new SchedulerError('DUPLICATE_AGENT', `Duplicate agent id: ${agent.id}`);
      }
      agentIds.add(agent.id);
      this.agents.push({ ...agent, status: 'idle' });
    }

    for (const task of input.tasks) {
      if (this.taskById.has(task.id)) {
        throw new SchedulerError('DUPLICATE_TASK', `Duplicate task id: ${task.id}`);
      }
      const queuedTask: SchedulerTask = {
        ...task,
        status: 'queued',
        assignedAgentId: null,
      };
      this.tasks.push(queuedTask);
      this.taskById.set(task.id, queuedTask);
    }

    for (const task of this.tasks) {
      for (const dependency of task.dependsOn) {
        if (dependency === task.id) {
          throw new SchedulerError('SELF_DEPENDENCY', `Task ${task.id} depends on itself`);
        }
        if (!this.taskById.has(dependency)) {
          throw new SchedulerError(
            'UNKNOWN_DEPENDENCY',
            `Task ${task.id} depends on unknown task ${dependency}`,
          );
        }
      }
    }
  }

  get runningCount(): number {
    return this.agents.filter((agent) => agent.status === 'running').length;
  }

  get availableCapacity(): number {
    return Math.max(0, this.maxConcurrent - this.runningCount);
  }

  dispatch(): Dispatch[] {
    // First, block anything that can never run because an upstream task failed.
    for (const task of this.tasks) {
      if (task.status !== 'queued') continue;
      const dependencyStatuses = task.dependsOn.map((id) => this.taskById.get(id)?.status);
      if (dependencyStatuses.some((status) => status === 'failed' || status === 'blocked')) {
        task.status = 'blocked';
      }
    }

    const dispatches: Dispatch[] = [];

    for (const task of this.tasks) {
      if (task.status !== 'queued') continue;
      if (this.availableCapacity === 0) break;

      const dependenciesReady = task.dependsOn.every(
        (dependency) => this.taskById.get(dependency)?.status === 'succeeded',
      );
      if (!dependenciesReady) continue;

      const agent = this.agents.find(
        (candidate) => candidate.status === 'idle' && candidate.role === task.role,
      );
      if (!agent) continue;

      agent.status = 'running';
      task.status = 'running';
      task.assignedAgentId = agent.id;
      dispatches.push({ taskId: task.id, agentId: agent.id });
    }

    return dispatches;
  }

  completeTask(taskId: string): void {
    const task = this.taskById.get(taskId);
    if (!task) throw new SchedulerError('UNKNOWN_TASK', `Unknown task: ${taskId}`);
    if (task.status !== 'running' || !task.assignedAgentId) {
      throw new SchedulerError('TASK_NOT_RUNNING', `Task ${taskId} is not running`);
    }

    task.status = 'succeeded';
    const agent = this.agents.find((candidate) => candidate.id === task.assignedAgentId);
    if (agent) agent.status = 'idle';
    task.assignedAgentId = null;
  }

  failTask(taskId: string): void {
    const task = this.taskById.get(taskId);
    if (!task) throw new SchedulerError('UNKNOWN_TASK', `Unknown task: ${taskId}`);
    if (task.status !== 'running' || !task.assignedAgentId) {
      throw new SchedulerError('TASK_NOT_RUNNING', `Task ${taskId} is not running`);
    }

    task.status = 'failed';
    const agent = this.agents.find((candidate) => candidate.id === task.assignedAgentId);
    if (agent) agent.status = 'idle';
    task.assignedAgentId = null;
  }

  getSnapshot(): SchedulerSnapshot {
    return {
      agents: this.agents.map((agent) => ({ ...agent })),
      tasks: this.tasks.map((task) => ({ ...task, dependsOn: [...task.dependsOn] })),
      runningCount: this.runningCount,
      maxConcurrent: this.maxConcurrent,
    };
  }
}
