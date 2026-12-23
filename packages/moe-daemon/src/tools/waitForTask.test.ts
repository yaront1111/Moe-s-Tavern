import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StateManager } from '../state/StateManager.js';
import { activeWaiters, cleanupStaleWaiters, waitForTaskTool } from './waitForTask.js';
import type { Epic, Project, Task, Worker } from '../types/schema.js';

describe('cleanupStaleWaiters', () => {
  afterEach(() => {
    for (const waiter of activeWaiters.values()) {
      clearTimeout(waiter.timer);
    }
    activeWaiters.clear();
    vi.restoreAllMocks();
  });

  it('removes waiters for workers no longer tracked by state', () => {
    const missingResolve = vi.fn();
    const missingUnsubscribe = vi.fn();
    const missingTimer = setTimeout(() => undefined, 60_000);
    missingTimer.unref?.();

    const activeResolve = vi.fn();
    const activeUnsubscribe = vi.fn();
    const activeTimer = setTimeout(() => undefined, 60_000);
    activeTimer.unref?.();

    activeWaiters.set('worker-missing', {
      resolve: missingResolve,
      unsubscribe: missingUnsubscribe,
      timer: missingTimer,
    });
    activeWaiters.set('worker-active', {
      resolve: activeResolve,
      unsubscribe: activeUnsubscribe,
      timer: activeTimer,
    });

    const state = {
      workers: new Map([['worker-active', { id: 'worker-active' }]]),
    } as unknown as StateManager;

    const cleaned = cleanupStaleWaiters(state);

    expect(cleaned).toBe(1);
    expect(missingUnsubscribe).toHaveBeenCalledTimes(1);
    expect(missingResolve).toHaveBeenCalledWith({ hasNext: false, cancelled: true });
    expect(activeWaiters.has('worker-missing')).toBe(false);
    expect(activeWaiters.has('worker-active')).toBe(true);
  });

  it('removes stale waiter even if callback cleanup throws', () => {
    const noisyTimer = setTimeout(() => undefined, 60_000);
    noisyTimer.unref?.();

    activeWaiters.set('worker-stale', {
      resolve: vi.fn(() => {
        throw new Error('resolve failed');
      }),
      unsubscribe: vi.fn(() => {
        throw new Error('unsubscribe failed');
      }),
      timer: noisyTimer,
    });

    const state = { workers: new Map() } as unknown as StateManager;

    const cleaned = cleanupStaleWaiters(state);

    expect(cleaned).toBe(1);
    expect(activeWaiters.has('worker-stale')).toBe(false);
  });
});

describe('wait_for_task eligibility mirrors claim_next_task (hot-loop regressions)', () => {
  let testDir: string;
  let moePath: string;
  let state: StateManager;

  function setupMoe() {
    fs.mkdirSync(moePath, { recursive: true });
    for (const sub of ['epics', 'tasks', 'workers', 'proposals']) {
      fs.mkdirSync(path.join(moePath, sub));
    }
    const project: Partial<Project> = {
      id: 'proj-test',
      schemaVersion: 6,
      name: 'Test',
      rootPath: testDir,
      globalRails: { techStack: [], forbiddenPatterns: [], requiredPatterns: [], formatting: '', testing: '', customRules: [] },
      settings: {
        approvalMode: 'TURBO',
        speedModeDelayMs: 2000,
        autoCreateBranch: false,
        branchPattern: '',
        commitPattern: '',
        agentCommand: 'claude',
        enableAgentTeams: false,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'project.json'), JSON.stringify(project, null, 2));
    const epic: Epic = {
      id: 'epic-1', projectId: 'proj-test', title: 'E', description: '', architectureNotes: '',
      epicRails: [], status: 'ACTIVE', order: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'epics', 'epic-1.json'), JSON.stringify(epic, null, 2));
  }

  function writeTask(id: string, overrides: Partial<Task> = {}): void {
    const now = new Date().toISOString();
    const task: Task = {
      id, epicId: 'epic-1', title: `Task ${id}`, description: '',
      definitionOfDone: [], taskRails: [], implementationPlan: [],
      status: 'REVIEW', assignedWorkerId: null, branch: null, prLink: null,
      reopenCount: 0, reopenReason: null, createdBy: 'HUMAN', parentTaskId: null,
      priority: 'MEDIUM', order: 1, comments: [],
      createdAt: now, updatedAt: now,
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'tasks', id + '.json'), JSON.stringify(task, null, 2));
  }

  function writeWorker(id: string, overrides: Partial<Worker> = {}): void {
    const now = new Date().toISOString();
    const worker: Worker = {
      id, type: 'CLAUDE', projectId: 'proj-test', epicId: 'epic-1',
      currentTaskId: null, status: 'IDLE', branch: '', modifiedFiles: [],
      startedAt: now, lastActivityAt: now, lastError: null, errorCount: 0, teamId: null,
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'workers', id + '.json'), JSON.stringify(worker, null, 2));
  }

  async function parkWaiter(workerId: string) {
    let onWaiterRegistered!: (registeredWorkerId: string) => void;
    const registered = new Promise<string>((resolve) => { onWaiterRegistered = resolve; });
    const pending = waitForTaskTool(state).handler(
      { statuses: ['WORKING'], workerId, timeoutMs: 5000 },
      state,
      { onWaiterRegistered },
    ) as Promise<Record<string, unknown>>;
    const registeredWorkerId = await Promise.race([
      registered,
      pending.then((result) => {
        throw new Error(`Waiter ${workerId} answered before registration: ${JSON.stringify(result)}`);
      }),
    ]);
    expect(registeredWorkerId).toBe(workerId);
    expect(activeWaiters.has(workerId)).toBe(true);
    return { pending };
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-wait-for-task-'));
    moePath = path.join(testDir, '.moe');
    setupMoe();
    state = new StateManager({ projectPath: testDir });
  });

  afterEach(() => {
    for (const waiter of activeWaiters.values()) {
      clearTimeout(waiter.timer);
    }
    activeWaiters.clear();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('does NOT offer a needsHumanReview-parked REVIEW task (claim would refuse it → spin)', async () => {
    writeTask('task-parked', { status: 'REVIEW', assignedWorkerId: null, needsHumanReview: true });
    writeWorker('qa-1');
    await state.load();

    const tool = waitForTaskTool(state);
    const result = await tool.handler(
      { statuses: ['REVIEW'], workerId: 'qa-1', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;

    expect(result.hasNext).toBe(false);
    expect(result.timedOut).toBe(true);
  });

  it('does NOT surface a pending question on an ARCHIVED task (get_pending_questions filters it → spin)', async () => {
    writeTask('task-archived', {
      status: 'ARCHIVED',
      hasPendingQuestion: true,
      comments: [{ id: 'c1', author: 'human', content: 'still relevant?', timestamp: new Date().toISOString() }],
    } as Partial<Task>);
    writeWorker('worker-1');
    await state.load();

    const tool = waitForTaskTool(state);
    const result = await tool.handler(
      { statuses: ['WORKING'], workerId: 'worker-1', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;

    expect(result.hasPendingQuestion).toBeUndefined();
    expect(result.timedOut).toBe(true);
  });

  it('DOES surface a pending question with an unanswered human comment on a live task', async () => {
    writeTask('task-live', {
      status: 'WORKING',
      assignedWorkerId: 'worker-other',
      hasPendingQuestion: true,
      comments: [{ id: 'c1', author: 'human', content: 'why this approach?', timestamp: new Date().toISOString() }],
    } as Partial<Task>);
    writeWorker('worker-1');
    writeWorker('worker-other');
    await state.load();

    const tool = waitForTaskTool(state);
    const result = await tool.handler(
      { statuses: ['REVIEW'], workerId: 'worker-1', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;

    expect(result.hasPendingQuestion).toBe(true);
    expect(result.taskId).toBe('task-live');
  });

  it('does NOT offer a task withheld by the solo-worker epic+status rule — and says WHY, exactly as claim_next_task does', async () => {
    // Live worker A holds task-1 (WORKING) in the epic; teamless worker B waits
    // on WORKING. claim_next_task would skip task-2 and answer NO_TEAM_MEMBERSHIP
    // with an END_SESSION handoff (worker-b is a worker seat, and its tools/list
    // hides join_team). wait must not wake B into that claim (spin),
    // but it must not park B on a timer either: a bare hasNext:false reads as
    // "nothing to do" and left a real seat idle through three governor pings
    // on 2026-09-05 while the row sat claimable for everyone on a team.
    writeTask('task-1', { status: 'WORKING', assignedWorkerId: 'worker-a', order: 1 });
    writeTask('task-2', { status: 'WORKING', assignedWorkerId: null, order: 2 });
    writeWorker('worker-a', { currentTaskId: 'task-1', status: 'CODING' });
    writeWorker('worker-b');
    await state.load();

    const tool = waitForTaskTool(state);
    const result = await tool.handler(
      { statuses: ['WORKING'], workerId: 'worker-b', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;

    expect(result.hasNext).toBe(false);
    expect(result.task).toBeUndefined();
    // The remedy, not a timeout: same code and handoff claim_next_task emits.
    expect(result.code).toBe('NO_TEAM_MEMBERSHIP');
    expect(result.nextAction).toBeUndefined();
    expect(result.sessionHandoff).toMatchObject({ action: 'END_SESSION', workerId: 'worker-b' });
    expect(result.timedOut).toBeUndefined();
  });

  it('still times out quietly when the pool is empty for reasons other than team membership', async () => {
    // Nothing claimable at all: no candidate was withheld by the solo rule, so
    // the caller gets the ordinary timeout, not a NO_TEAM_MEMBERSHIP it cannot
    // act on. Guards the discriminator from regressing into "always refuse".
    writeWorker('worker-b');
    await state.load();

    const tool = waitForTaskTool(state);
    const result = await tool.handler(
      { statuses: ['WORKING'], workerId: 'worker-b', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;

    expect(result.hasNext).toBe(false);
    expect(result.code).toBeUndefined();
    expect(result.timedOut).toBe(true);
  });

  // --- Caller-eligibility: wait must not wake a worker for work claim refuses.
  // Measured spin (worker-0b2f9c35, 2026-08-18, twice in one session): wait
  // answered hasNext:true naming a CRITICAL task; claim then refused with
  // alreadyAssigned on the caller's BLOCKED hold. A BLOCKED hold is the one
  // active status the own-task resume above cannot cover, because BLOCKED is
  // not agent-claimable and so can never appear in a waiter's statuses.

  it('does NOT offer foreign work to a worker holding a BLOCKED task (claim would refuse it → spin)', async () => {
    writeTask('task-held', { status: 'BLOCKED', assignedWorkerId: 'worker-w', blockedReason: 'needs a human' });
    writeTask('task-free', { status: 'WORKING', assignedWorkerId: null, order: 2 });
    writeWorker('worker-w', { currentTaskId: 'task-held', status: 'BLOCKED' });
    writeWorker('worker-free');
    await state.load();

    const tool = waitForTaskTool(state);
    const result = await tool.handler(
      { statuses: ['WORKING'], workerId: 'worker-w', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;

    expect(result.hasNext).toBe(false);
    expect(result.task).toBeUndefined();
    // It idles on its own unblock instead of being handed foreign work — and
    // the answer it does get is not a bare timeout: it carries the same
    // refusal payload claim_next_task gives, so the loop has an exit.
    expect(result.timedOut).toBe(true);
    expect((result.alreadyAssigned as { taskId: string; status: string }).taskId).toBe('task-held');
    expect((result.alreadyAssigned as { taskId: string; status: string }).status).toBe('BLOCKED');
    expect((result.nextAction as { tool: string }).tool).toBe('moe.report_blocked');

    // POSITIVE CONTROL — the fix must not dim the queue. Without this, the
    // assertions above would also pass against a wait_for_task that offered
    // nothing to anyone, which is the opposite failure.
    const free = await tool.handler(
      { statuses: ['WORKING'], workerId: 'worker-free', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;
    expect(free.hasNext).toBe(true);
    expect((free.task as { id: string }).id).toBe('task-free');
  });

  it('still PARKS a resource-blocked holder and wakes it when its own task is granted', async () => {
    // Preserved deliberately (the own-task path at the top of findMatchingTask):
    // a worker parked on wait_for_task while its task sits BLOCKED on a resource
    // must wake when the lease is granted. Suppressing foreign offers must not
    // cost that wake — an immediate refusal here would silently delete it.
    writeTask('task-held', { status: 'BLOCKED', assignedWorkerId: 'worker-w', blockedResourceId: 'res-1' });
    writeTask('task-free', { status: 'WORKING', assignedWorkerId: null, order: 2 });
    writeWorker('worker-w', { currentTaskId: 'task-held', status: 'BLOCKED' });
    await state.load();

    const { pending } = await parkWaiter('worker-w');

    await state.updateTask('task-held', { status: 'WORKING', blockedResourceId: null });
    const result = await pending;

    expect(result.hasNext).toBe(true);
    expect((result.task as { id: string }).id).toBe('task-held');
  });

  it('does NOT offer a WORKING task with unmet dependsOn (claim would skip it → spin) — and wakes when the dep lands DONE', async () => {
    // Prerequisite parked in REVIEW (not DONE): neither in the WORKING pool
    // nor a solo-worker epic+status conflict.
    writeTask('task-prereq', { status: 'REVIEW', assignedWorkerId: null, order: 1 });
    writeTask('task-gated', { status: 'WORKING', assignedWorkerId: null, order: 2, dependsOn: ['task-prereq'] });
    writeWorker('worker-dep');
    await state.load();

    // Immediate path: the gated task must not be offered.
    const refused = await waitForTaskTool(state).handler(
      { statuses: ['WORKING'], workerId: 'worker-dep', timeoutMs: 1000 },
      state
    ) as Record<string, unknown>;
    expect(refused.hasNext).toBe(false);
    expect(refused.timedOut).toBe(true);

    // Wake path: park, then flip the prerequisite DONE — the TASK_UPDATED
    // event re-runs the matcher and the gate lifts. No new event plumbing.
    const { pending } = await parkWaiter('worker-dep');

    await state.updateTask('task-prereq', { status: 'DONE' });
    const woken = await pending;
    expect(woken.hasNext).toBe(true);
    expect((woken.task as { id: string }).id).toBe('task-gated');
  });
});
