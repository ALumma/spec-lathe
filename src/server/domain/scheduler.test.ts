import { describe, expect, it } from 'vitest';
import { Scheduler, SchedulerError } from './scheduler';

function workerAgents(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `agent-${index + 1}`,
    role: 'worker',
  }));
}

function tasks(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `T-${index + 1}`,
    role: 'worker',
    dependsOn: [],
  }));
}

describe('Scheduler', () => {
  it('never dispatches more work than the concurrency limit', () => {
    const scheduler = new Scheduler({
      agents: workerAgents(10),
      tasks: tasks(10),
      maxConcurrent: 20,
    });

    const firstDispatch = scheduler.dispatch();
    expect(firstDispatch).toHaveLength(8);
    expect(scheduler.runningCount).toBe(8);
    expect(scheduler.getSnapshot().maxConcurrent).toBe(8);

    scheduler.completeTask(firstDispatch[0]!.taskId);
    const secondDispatch = scheduler.dispatch();
    expect(secondDispatch).toHaveLength(1);
    expect(scheduler.runningCount).toBe(8);
  });

  it('waits for dependencies to succeed before dispatching', () => {
    const scheduler = new Scheduler({
      agents: workerAgents(2),
      tasks: [
        { id: 'T-1', role: 'worker', dependsOn: [] },
        { id: 'T-2', role: 'worker', dependsOn: ['T-1'] },
      ],
    });

    expect(scheduler.dispatch()).toEqual([{ taskId: 'T-1', agentId: 'agent-1' }]);

    scheduler.completeTask('T-1');
    expect(scheduler.dispatch()).toEqual([{ taskId: 'T-2', agentId: 'agent-1' }]);
  });

  it('only dispatches to a configured role', () => {
    const scheduler = new Scheduler({
      agents: [{ id: 'agent-1', role: 'worker' }],
      tasks: [
        { id: 'T-1', role: 'worker', dependsOn: [] },
        { id: 'T-2', role: 'reviewer', dependsOn: [] },
      ],
    });

    const dispatch = scheduler.dispatch();
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]?.taskId).toBe('T-1');
    expect(scheduler.getSnapshot().tasks.find((task) => task.id === 'T-2')?.status).toBe('queued');
  });

  it('blocks downstream tasks when a dependency fails', () => {
    const scheduler = new Scheduler({
      agents: workerAgents(2),
      tasks: [
        { id: 'T-1', role: 'worker', dependsOn: [] },
        { id: 'T-2', role: 'worker', dependsOn: ['T-1'] },
        { id: 'T-3', role: 'worker', dependsOn: ['T-2'] },
      ],
    });

    scheduler.dispatch();
    scheduler.failTask('T-1');
    scheduler.dispatch();

    const snapshot = scheduler.getSnapshot();
    expect(snapshot.tasks.find((task) => task.id === 'T-1')?.status).toBe('failed');
    expect(snapshot.tasks.find((task) => task.id === 'T-2')?.status).toBe('blocked');
    expect(snapshot.tasks.find((task) => task.id === 'T-3')?.status).toBe('blocked');
  });

  it('rejects unknown dependencies at construction time', () => {
    expect(
      () =>
        new Scheduler({
          agents: workerAgents(1),
          tasks: [{ id: 'T-1', role: 'worker', dependsOn: ['T-404'] }],
        }),
    ).toThrow(SchedulerError);
  });

  it('rejects completing a task that is not running', () => {
    const scheduler = new Scheduler({
      agents: workerAgents(1),
      tasks: tasks(1),
    });

    expect(() => scheduler.completeTask('T-1')).toThrowError(/not running/);
  });
});
