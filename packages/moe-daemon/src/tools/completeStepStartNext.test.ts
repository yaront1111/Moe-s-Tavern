import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImplementationStep, Task } from '../types/schema.js';
import { completeStepTool } from './completeStep.js';
import { ToolTestHarness } from './toolTestHarness.js';

type Reply = Record<string, any>;

// A step boundary used to cost a seat two turns: moe.complete_step, then
// moe.start_step for the next step. Each turn re-sends the session's whole
// context, so startNext folds the second call into the first.
describe('moe.complete_step startNext', () => {
  const h = new ToolTestHarness();
  beforeEach(() => {
    h.init();
    vi.stubEnv('MOE_TASK_ID', '');
    vi.stubEnv('MOE_WORKER_ID', '');
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); h.cleanup(); });

  const step = (n: number, status: ImplementationStep['status']): ImplementationStep =>
    ({ stepId: `step-${n}`, description: `Do part ${n}`, status, affectedFiles: [`src/part${n}.ts`] });

  async function load(statuses: ImplementationStep['status'][]) {
    h.setupMoeFolder();
    h.createEpic();
    h.createWorker({ id: 'worker-steps', currentTaskId: 'task-1' });
    h.createTask({
      status: 'WORKING', assignedWorkerId: 'worker-steps', contextFetchedBy: ['worker-steps'],
      implementationPlan: statuses.map((status, i) => step(i + 1, status)),
    } as Partial<Task>);
    await h.state.load();
  }

  const complete = async (stepId: string, extra: Record<string, unknown> = {}) =>
    await completeStepTool(h.state).handler({ taskId: 'task-1', stepId, workerId: 'worker-steps', modifiedFiles: [], ...extra }, h.state) as Reply;
  const plan = () => h.state.getTask('task-1')!.implementationPlan;

  it('completes the step and starts the next pending one in the same call', async () => {
    await load(['IN_PROGRESS', 'PENDING', 'PENDING']);
    const reply = await complete('step-1', { startNext: true });

    expect(plan().map((s) => s.status)).toEqual(['COMPLETED', 'IN_PROGRESS', 'PENDING']);
    expect(plan()[1].startedAt).toEqual(expect.any(String));
    expect(reply.started).toEqual({ stepId: 'step-2', stepNumber: 2, totalSteps: 3 });
    expect(reply).not.toHaveProperty('startNextSkipped');
    expect(reply.nextStep).toMatchObject({ stepId: 'step-2' });
    expect(reply.nextAction).toMatchObject({ tool: 'moe.complete_step', args: { taskId: 'task-1', stepId: 'step-2', workerId: 'worker-steps' } });
  });

  it('carries on through the plan: the started step completes without a start_step call', async () => {
    await load(['IN_PROGRESS', 'PENDING', 'PENDING']);
    await complete('step-1', { startNext: true });
    const second = await complete('step-2', { startNext: true });
    expect(second.started).toMatchObject({ stepId: 'step-3', stepNumber: 3 });
    const last = await complete('step-3', { startNext: true });
    expect(plan().map((s) => s.status)).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
    expect(last).not.toHaveProperty('started');
    expect(last.startNextSkipped).toMatch(/no step is left/);
    expect(last.nextAction.tool).toBe('moe.complete_task');
  });

  it('changes nothing without it: the next step stays pending and start_step is the next action', async () => {
    await load(['IN_PROGRESS', 'PENDING']);
    for (const extra of [{}, { startNext: false }]) {
      const reply = await complete('step-1', extra);
      expect(plan()[1].status).toBe('PENDING');
      expect(reply).not.toHaveProperty('started');
      expect(reply).not.toHaveProperty('startNextSkipped');
      expect(reply.nextAction.tool).toBe('moe.start_step');
      await h.state.updateTask('task-1', { implementationPlan: [step(1, 'IN_PROGRESS'), step(2, 'PENDING')] });
    }
  });

  it('never starts a step that is already in progress', async () => {
    await load(['IN_PROGRESS', 'IN_PROGRESS', 'PENDING']);
    const reply = await complete('step-1', { startNext: true });
    expect(plan().map((s) => s.status)).toEqual(['COMPLETED', 'IN_PROGRESS', 'PENDING']);
    expect(reply).not.toHaveProperty('started');
    expect(reply.startNextSkipped).toMatch(/step-2 is already IN_PROGRESS/);
    expect(reply.nextAction).toMatchObject({ tool: 'moe.complete_step', args: { stepId: 'step-2' } });
  });

  it('refuses a startNext that is not a boolean, before any write', async () => {
    await load(['IN_PROGRESS', 'PENDING']);
    await expect(complete('step-1', { startNext: 'yes' })).rejects.toThrow(/startNext/);
    expect(plan().map((s) => s.status)).toEqual(['IN_PROGRESS', 'PENDING']);
  });

  it('asks for the handoff on the task, not in chat, once every step is done', async () => {
    await load(['IN_PROGRESS']);
    const reply = await complete('step-1');
    expect(reply.chatHint).toMatch(/moe\.complete_task/);
    expect(reply.chatHint).toMatch(/summary/);
    expect(reply.chatHint).not.toMatch(/chat_send|#general/);
  });
});
