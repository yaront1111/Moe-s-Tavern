import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  cancelSpeedModeTimeout,
  clearAllSpeedModeTimeouts,
  MAX_STEP_DESCRIPTION_CHARS,
  PACE_PER_STEP_MS_DEFAULT,
} from './submitPlan.js';
import { MoeError, MoeErrorCode } from '../util/errors.js';
import { findMissingPaths } from '../util/affectedFiles.js';
import { WARN_STEP_DESCRIPTION_CHARS } from '../util/planSize.js';
import * as cachedPlanPaths from '../util/cachedPlanPaths.js';
import * as planPathSources from '../util/planPathSources.js';
import fs from 'fs';
import { execFileSync } from 'node:child_process';
import path from 'path';
import os from 'os';
import { StateManager } from '../state/StateManager.js';
import { submitPlanTool } from './submitPlan.js';
import { getContextTool } from './getContext.js';
import { activeChatWaiters } from './chatWait.js';
import { activeWaiters } from './waitForTask.js';
import type { Task, Epic, Project, Worker, WorkerStatus } from '../types/schema.js';

describe('SPEED mode timeout cancellation', () => {
  let testDir: string;
  let moePath: string;
  let state: StateManager;

  function setupMoeFolder(projectOverrides: Partial<Project> = {}) {
    fs.mkdirSync(moePath, { recursive: true });
    fs.mkdirSync(path.join(moePath, 'epics'));
    fs.mkdirSync(path.join(moePath, 'tasks'));
    fs.mkdirSync(path.join(moePath, 'workers'));
    fs.mkdirSync(path.join(moePath, 'proposals'));

    const project = {
      id: 'proj-test',
      name: 'Test Project',
      rootPath: testDir,
      globalRails: {
        techStack: [],
        forbiddenPatterns: [],
        requiredPatterns: [],
        formatting: '',
        testing: '',
        customRules: [],
      },
      settings: {
        approvalMode: 'SPEED',
        speedModeDelayMs: 5000,
        autoCreateBranch: true,
        branchPattern: 'moe/{epicId}/{taskId}',
        commitPattern: 'feat({epicId}): {taskTitle}',
        agentCommand: 'claude',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...projectOverrides,
    };

    fs.writeFileSync(path.join(moePath, 'project.json'), JSON.stringify(project, null, 2));
    return project;
  }

  function createEpic(overrides: Partial<Epic> = {}): Epic {
    const epic: Epic = {
      id: 'epic-1',
      projectId: 'proj-test',
      title: 'Test Epic',
      description: '',
      architectureNotes: '',
      epicRails: [],
      status: 'ACTIVE',
      order: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'epics', `${epic.id}.json`), JSON.stringify(epic, null, 2));
    return epic;
  }

  function createTask(overrides: Partial<Task> = {}): Task {
    const task: Task = {
      id: 'task-1',
      epicId: 'epic-1',
      title: 'Test Task',
      description: '',
      definitionOfDone: ['Done'],
      taskRails: [],
      implementationPlan: [],
      status: 'PLANNING',
      assignedWorkerId: null,
      branch: null,
      prLink: null,
      reopenCount: 0,
      reopenReason: null,
      createdBy: 'HUMAN',
      parentTaskId: null,
      order: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'tasks', `${task.id}.json`), JSON.stringify(task, null, 2));
    return task;
  }

  async function createWorker(id: string, status: WorkerStatus = 'PLANNING', currentTaskId: string | null = 'task-1') {
    return state.createWorker({
      id,
      type: 'CLAUDE',
      projectId: 'proj-test',
      epicId: 'epic-1',
      currentTaskId,
      status,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-speed-test-'));
    moePath = path.join(testDir, '.moe');
    state = new StateManager({ projectPath: testDir });
  });

  afterEach(() => {
    clearAllSpeedModeTimeouts();
    vi.useRealTimers();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('cancelSpeedModeTimeout cancels a tracked timeout', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-speed-1', status: 'PLANNING' });
    await state.load();

    const tool = submitPlanTool(state);
    await tool.handler({
      taskId: 'task-speed-1',
      steps: [{ description: 'Step 1' }],
    }, state);

    // Task should be AWAITING_APPROVAL
    expect(state.getTask('task-speed-1')?.status).toBe('AWAITING_APPROVAL');

    // Cancel the timeout before it fires
    cancelSpeedModeTimeout('task-speed-1');

    // Advance time past the delay
    vi.advanceTimersByTime(6000);

    // Task should still be AWAITING_APPROVAL since timeout was cancelled
    expect(state.getTask('task-speed-1')?.status).toBe('AWAITING_APPROVAL');
  });

  it('clearAllSpeedModeTimeouts cancels all tracked timeouts', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-s1', status: 'PLANNING' });
    createTask({ id: 'task-s2', status: 'PLANNING', order: 2 });
    await state.load();

    const tool = submitPlanTool(state);

    // Submit plans for both tasks (each creates a SPEED mode timeout)
    await tool.handler({ taskId: 'task-s1', steps: [{ description: 'Step 1' }] }, state);
    // task-s1 moved to AWAITING_APPROVAL, need to set task-s2 to PLANNING for submit
    await tool.handler({ taskId: 'task-s2', steps: [{ description: 'Step 1' }] }, state);

    expect(state.getTask('task-s1')?.status).toBe('AWAITING_APPROVAL');
    expect(state.getTask('task-s2')?.status).toBe('AWAITING_APPROVAL');

    // Clear all timeouts (simulating shutdown)
    clearAllSpeedModeTimeouts();

    // Advance time past the delay
    vi.advanceTimersByTime(6000);

    // Both tasks should still be AWAITING_APPROVAL
    expect(state.getTask('task-s1')?.status).toBe('AWAITING_APPROVAL');
    expect(state.getTask('task-s2')?.status).toBe('AWAITING_APPROVAL');
  });

  it('cancelSpeedModeTimeout is a no-op for unknown taskId', () => {
    // Should not throw
    cancelSpeedModeTimeout('nonexistent-task');
  });

  it('rejects submit_plan when workerId does not match assignedWorkerId', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-own', status: 'PLANNING', assignedWorkerId: 'architect-a' });
    await state.load();

    const tool = submitPlanTool(state);
    try {
      await tool.handler({
        taskId: 'task-own',
        workerId: 'architect-b',
        steps: [{ description: 'Step 1' }],
      }, state);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MoeError);
      expect((err as MoeError).code).toBe(MoeErrorCode.NOT_ALLOWED);
    }
    expect(state.getTask('task-own')?.status).toBe('PLANNING');
  });

  it('accepts submit_plan when workerId matches assignedWorkerId', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-own2', status: 'PLANNING', assignedWorkerId: 'architect-a' });
    await state.load();

    const tool = submitPlanTool(state);
    await tool.handler({
      taskId: 'task-own2',
      workerId: 'architect-a',
      steps: [{ description: 'Step 1' }],
    }, state);
    expect(state.getTask('task-own2')?.status).toBe('AWAITING_APPROVAL');
  });

  it('stores the launch tier: architect pick, floored by plan size, never below an escalated tier', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-t1', status: 'PLANNING' });
    createTask({ id: 'task-t2', status: 'PLANNING', order: 2 });
    createTask({ id: 'task-t3', status: 'PLANNING', order: 3, tier: 'heavy' });
    await state.load();
    const tool = submitPlanTool(state);

    const omitted = await tool.handler({ taskId: 'task-t1', steps: [{ description: 'Step 1' }] }, state) as { tier: string };
    expect(omitted.tier).toBe('light');
    expect(state.getTask('task-t1')?.tier).toBe('light');

    await tool.handler({ taskId: 'task-t2', tier: 'heavy', steps: [{ description: 'Step 1' }] }, state);
    expect(state.getTask('task-t2')?.tier).toBe('heavy');

    // A re-plan after qa_reject escalation keeps the raised tier.
    await tool.handler({ taskId: 'task-t3', tier: 'light', steps: [{ description: 'Step 1' }] }, state);
    expect(state.getTask('task-t3')?.tier).toBe('heavy');
  });

  it('routes omitted Codex picks by final size and keeps QA escalations on a replan', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-sized' });
    createTask({ id: 'task-retry', tier: 'standard', reopenCount: 1, effort: 'xhigh',
      model: 'claude-opus-5-6', codexModel: 'gpt-6.3-astra', order: 2 });
    await state.load();
    const tool = submitPlanTool(state);
    const steps = Array.from({ length: 4 }, (_, i) => ({ description: 'Step ' + i }));
    const first = await tool.handler({ taskId: 'task-sized', tier: 'light', steps }, state);
    expect(first).toMatchObject({ launch: { tier: 'standard', codex: { model: 'gpt-6.2-sol', effort: 'xhigh' } } });
    const retry = await tool.handler({ taskId: 'task-retry', steps, model: 'claude-sonnet-5-6',
      codexModel: 'gpt-6.2-sol', effort: 'high' }, state);
    expect(retry).toMatchObject({ launch: { tier: 'standard', model: 'claude-opus-5-6',
      codex: { model: 'gpt-6.3-astra', effort: 'xhigh' } } });
    expect(state.getTask('task-retry')).toMatchObject({ model: 'claude-opus-5-6', codexModel: 'gpt-6.3-astra' });
  });

  it('stores the planner effort and models: validated per provider and tier, effort raised to the allowed minimum', async () => {
    setupMoeFolder();
    createEpic();
    for (let i = 1; i <= 6; i++) createTask({ id: `task-m${i}`, status: 'PLANNING', order: i });
    createTask({ id: 'task-m7', status: 'PLANNING', order: 7, effort: 'max' });
    await state.load();
    const tool = submitPlanTool(state);
    const step = [{ description: 'Step 1' }];

    // Both picks stored; the response previews the launch for both CLIs.
    const ok = await tool.handler({
      taskId: 'task-m1', steps: step, effort: 'xhigh', model: 'claude-sonnet-5-6', codexModel: 'gpt-6-luna',
    }, state) as { launch: unknown; effortRaised?: unknown };
    expect(ok.effortRaised).toBeUndefined();
    expect(ok.launch).toEqual({
      tier: 'light', effort: 'xhigh', model: 'claude-sonnet-5-6', codex: { model: 'gpt-6-luna', effort: 'xhigh' },
    });
    expect(state.getTask('task-m1')).toMatchObject({ effort: 'xhigh', model: 'claude-sonnet-5-6', codexModel: 'gpt-6-luna' });

    // Not in the catalog, or not allowed at the tier: rejected with the allowed ids.
    await expect(tool.handler({ taskId: 'task-m2', steps: step, model: 'claude-made-up' }, state))
      .rejects.toThrow(/allowed claude models: claude-opus-5-6, claude-sonnet-5-6/);
    await expect(tool.handler({ taskId: 'task-m3', steps: step, tier: 'heavy', model: 'claude-sonnet-5-6' }, state))
      .rejects.toThrow(/heavy task; allowed claude models: claude-opus-5-6\b/);
    await expect(tool.handler({ taskId: 'task-m4', steps: step, tier: 'standard', codexModel: 'gpt-6-luna' }, state))
      .rejects.toThrow(/allowed codex models: gpt-6.3-astra, gpt-6.2-astra/);

    // A disallowed effort is raised to the lowest allowed level, and to the tier minimum.
    const low = await tool.handler({ taskId: 'task-m5', steps: step, effort: 'low' }, state) as { effortRaised: { to: string } };
    expect(low.effortRaised.to).toBe('high');
    const heavy = await tool.handler({ taskId: 'task-m6', steps: step, tier: 'heavy', effort: 'high' }, state) as { effortRaised: { to: string } };
    expect(heavy.effortRaised.to).toBe('xhigh');
    // A re-plan never lowers an effort a qa_reject escalation raised.
    await tool.handler({ taskId: 'task-m7', steps: step, effort: 'high' }, state);
    expect(state.getTask('task-m7')?.effort).toBe('max');
  });

  it('allows low effort only for a docs/tests-only plan, decided from its files', async () => {
    setupMoeFolder();
    createEpic();
    for (const id of ['task-d1', 'task-d2', 'task-d3', 'task-d4']) createTask({ id, status: 'PLANNING', order: Number(id.at(-1)) });
    await state.load();
    const tool = submitPlanTool(state);
    type R = { lowEffort?: string; effortRaised?: { to: string }; launch: { effort: string } };

    const docs = await tool.handler({
      taskId: 'task-d1', effort: 'low', steps: [{ description: 'Docs', newFiles: ['docs/guide.md', 'src/a.test.ts'] }],
    }, state) as R;
    expect(docs.lowEffort).toBe('docs/tests-only: low effort allowed');
    expect(docs.effortRaised).toBeUndefined();
    expect(docs.launch.effort).toBe('low');
    expect(state.getTask('task-d1')?.lowEffortEligible).toBe(true);

    const code = await tool.handler({
      taskId: 'task-d2', effort: 'low', steps: [{ description: 'Code', newFiles: ['src/feature.ts'] }],
    }, state) as R;
    expect(code.lowEffort).toBeUndefined();
    expect(code.effortRaised?.to).toBe('high');
    expect(state.getTask('task-d2')?.lowEffortEligible).toBeUndefined();

    const mixed = await tool.handler({
      taskId: 'task-d3', effort: 'medium', steps: [{ description: 'Mixed', newFiles: ['README.md', 'src/feature.ts'] }],
    }, state) as R;
    expect(mixed.lowEffort).toBeUndefined();
    expect(mixed.launch.effort).toBe('high');

    // Eligible but no effort picked: the tier default, never an implicit low level.
    const tests = await tool.handler({
      taskId: 'task-d4', tier: 'heavy', steps: [{ description: 'Batch tests', newFiles: ['pkg/tests/test_batch.py'] }],
    }, state) as R;
    expect(tests.lowEffort).toBe('docs/tests-only: low effort allowed');
    expect(tests.launch.effort).toBe('max');
  });

  it('scrubs failedDodItems on a fresh plan so the same-item net counts only within the new attempt', async () => {
    setupMoeFolder();
    createEpic();
    createTask({
      id: 'task-clear',
      status: 'PLANNING',
      assignedWorkerId: 'architect-a',
      failedDodItems: [{ item: 'DoD-X', rejectedAt: new Date().toISOString(), rejectedBy: 'qa-1' }],
    });
    await state.load();

    const tool = submitPlanTool(state);
    await tool.handler({
      taskId: 'task-clear',
      workerId: 'architect-a',
      steps: [{ description: 'Step 1' }],
    }, state);
    expect(state.getTask('task-clear')?.failedDodItems).toEqual([]);
  });

  it('releases the assigned architect worker after TURBO auto-approval', async () => {
    setupMoeFolder({
      settings: {
        approvalMode: 'TURBO',
        speedModeDelayMs: 5000,
        autoCreateBranch: true,
        branchPattern: 'moe/{epicId}/{taskId}',
        commitPattern: 'feat({epicId}): {taskTitle}',
        agentCommand: 'claude',
        enableAgentTeams: false,
      },
    });
    createEpic();
    createTask({ id: 'task-turbo', status: 'PLANNING', assignedWorkerId: 'architect-a' });
    await state.load();
    await createWorker('architect-a', 'PLANNING', 'task-turbo');

    const tool = submitPlanTool(state);
    const result = await tool.handler({
      taskId: 'task-turbo',
      workerId: 'architect-a',
      steps: [{ description: 'Step 1' }],
    }, state) as { status: string };

    expect(result.status).toBe('WORKING');
    expect(state.getTask('task-turbo')?.assignedWorkerId).toBeNull();
    expect(state.getWorker('architect-a')?.status).toBe('IDLE');
    expect(state.getWorker('architect-a')?.currentTaskId).toBeNull();
  });

  it('releases the assigned architect worker after non-TURBO plan submission', async () => {
    setupMoeFolder({
      settings: {
        approvalMode: 'CONTROL',
        speedModeDelayMs: 5000,
        autoCreateBranch: true,
        branchPattern: 'moe/{epicId}/{taskId}',
        commitPattern: 'feat({epicId}): {taskTitle}',
        agentCommand: 'claude',
        enableAgentTeams: false,
      },
    });
    createEpic();
    createTask({ id: 'task-control', status: 'PLANNING', assignedWorkerId: 'architect-a' });
    await state.load();
    await createWorker('architect-a', 'PLANNING', 'task-control');

    const tool = submitPlanTool(state);
    const result = await tool.handler({
      taskId: 'task-control',
      workerId: 'architect-a',
      steps: [{ description: 'Step 1' }],
    }, state) as { status: string };

    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(state.getTask('task-control')?.assignedWorkerId).toBeNull();
    expect(state.getWorker('architect-a')?.status).toBe('IDLE');
    expect(state.getWorker('architect-a')?.currentTaskId).toBeNull();
  });

  it('does not block plan handoff when the assigned architect worker record is missing', async () => {
    setupMoeFolder({
      settings: {
        approvalMode: 'CONTROL',
        speedModeDelayMs: 5000,
        autoCreateBranch: true,
        branchPattern: 'moe/{epicId}/{taskId}',
        commitPattern: 'feat({epicId}): {taskTitle}',
        agentCommand: 'claude',
        enableAgentTeams: false,
      },
    });
    createEpic();
    createTask({ id: 'task-missing-worker', status: 'PLANNING', assignedWorkerId: 'architect-missing' });
    await state.load();

    const tool = submitPlanTool(state);
    const result = await tool.handler({
      taskId: 'task-missing-worker',
      workerId: 'architect-missing',
      steps: [{ description: 'Step 1' }],
    }, state) as { status: string };

    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(state.getTask('task-missing-worker')?.assignedWorkerId).toBeNull();
    expect(state.getWorker('architect-missing')).toBeNull();
  });

  it('keeps the pointer of a seat that plans an unassigned row while it holds another task', async () => {
    setupMoeFolder({
      settings: {
        approvalMode: 'CONTROL',
        speedModeDelayMs: 5000,
        autoCreateBranch: true,
        branchPattern: 'moe/{epicId}/{taskId}',
        commitPattern: 'feat({epicId}): {taskTitle}',
        agentCommand: 'claude',
        enableAgentTeams: false,
      },
    });
    createEpic();
    createTask({ id: 'task-held', status: 'PLANNING', assignedWorkerId: 'architect-a' });
    createTask({ id: 'task-free', status: 'PLANNING', assignedWorkerId: null });
    await state.load();
    await createWorker('architect-a', 'PLANNING', 'task-held');

    const result = await submitPlanTool(state).handler({
      taskId: 'task-free',
      workerId: 'architect-a',
      steps: [{ description: 'Step 1' }],
    }, state) as { status: string };

    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(state.getWorker('architect-a')).toMatchObject({ status: 'PLANNING', currentTaskId: 'task-held' });
    expect(state.getTask('task-held')).toMatchObject({ status: 'PLANNING', assignedWorkerId: 'architect-a' });
  });

  it('accepts step descriptions longer than 2000 chars up to the cap', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-long-step', status: 'PLANNING' });
    await state.load();

    const tool = submitPlanTool(state);
    await tool.handler({
      taskId: 'task-long-step',
      steps: [{ description: 'x'.repeat(MAX_STEP_DESCRIPTION_CHARS) }],
    }, state);
    expect(state.getTask('task-long-step')?.status).toBe('AWAITING_APPROVAL');
    // Stored intact: the sanitizer must not clip what submit_plan accepted
    // (it sliced at 5000 before, cutting approved steps mid-sentence).
    expect(state.getTask('task-long-step')?.implementationPlan[0]?.description.length).toBe(MAX_STEP_DESCRIPTION_CHARS);
  });

  it('rejects step descriptions over the cap', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-too-long-step', status: 'PLANNING' });
    await state.load();

    const tool = submitPlanTool(state);
    await expect(tool.handler({
      taskId: 'task-too-long-step',
      steps: [{ description: 'x'.repeat(MAX_STEP_DESCRIPTION_CHARS + 1) }],
    }, state)).rejects.toThrow(/description too long/);
    expect(state.getTask('task-too-long-step')?.status).toBe('PLANNING');
  });

  it('timeout auto-approves when not cancelled', async () => {
    setupMoeFolder();
    createEpic();
    createTask({ id: 'task-auto', status: 'PLANNING' });
    await state.load();

    const tool = submitPlanTool(state);
    await tool.handler({
      taskId: 'task-auto',
      steps: [{ description: 'Step 1' }],
    }, state);

    expect(state.getTask('task-auto')?.status).toBe('AWAITING_APPROVAL');

    // Advance time past the delay without cancelling
    await vi.advanceTimersByTimeAsync(6000);

    // The auto-approval persists via real async fs I/O (atomicWriteJsonAsync,
    // which yields the event loop instead of blocking it) and only flips the
    // in-memory status after that write resolves — fake timers don't drive real
    // I/O, so restore real timers and poll until it settles.
    vi.useRealTimers();
    await vi.waitFor(
      () => expect(state.getTask('task-auto')?.status).toBe('WORKING'),
      { timeout: 2000, interval: 20 }
    );
  });
});

describe('plan-size gate', () => {
  let testDir: string;
  let moePath: string;
  let state: StateManager;

  function setupMoeFolder(settingsOverrides: Record<string, unknown> = {}) {
    fs.mkdirSync(moePath, { recursive: true });
    for (const sub of ['epics', 'tasks', 'workers', 'proposals']) {
      fs.mkdirSync(path.join(moePath, sub));
    }
    const project = {
      id: 'proj-test',
      name: 'Test Project',
      rootPath: testDir,
      globalRails: {
        techStack: [], forbiddenPatterns: [], requiredPatterns: [],
        formatting: '', testing: '', customRules: [],
      },
      settings: {
        approvalMode: 'TURBO',
        speedModeDelayMs: 2000,
        autoCreateBranch: false,
        branchPattern: '',
        commitPattern: '',
        agentCommand: 'claude',
        enableAgentTeams: false,
        ...settingsOverrides,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'project.json'), JSON.stringify(project, null, 2));
  }

  function writeTask(overrides: Record<string, unknown> = {}) {
    const now = new Date().toISOString();
    const task = {
      id: 'task-size', epicId: 'epic-1', title: 'Size gate task', description: '',
      definitionOfDone: ['Done'], taskRails: [], implementationPlan: [],
      status: 'PLANNING', assignedWorkerId: null, branch: null, prLink: null,
      reopenCount: 0, reopenReason: null, createdBy: 'HUMAN', parentTaskId: null,
      priority: 'MEDIUM', order: 1, comments: [], createdAt: now, updatedAt: now,
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'tasks', 'task-size.json'), JSON.stringify(task, null, 2));
  }

  function writeEpic() {
    const epic = {
      id: 'epic-1', projectId: 'proj-test', title: 'Epic', description: '',
      architectureNotes: '', epicRails: [], status: 'ACTIVE', order: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'epics', 'epic-1.json'), JSON.stringify(epic, null, 2));
  }

  /** Create an empty file (and its parents) under testDir so the existence gate sees it. */
  function touch(rel: string) {
    const abs = path.join(testDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '');
  }

  // Every file handed to a step is created on disk — submit_plan rejects
  // affectedFiles that do not exist, and these tests assert sizing, not existence.
  function makeSteps(count: number, filesPerStep: string[][] = []) {
    for (const files of filesPerStep) {
      for (const file of files ?? []) touch(file);
    }
    return Array.from({ length: count }, (_, i) => ({
      description: `Step ${i + 1}`,
      ...(filesPerStep[i] ? { affectedFiles: filesPerStep[i] } : {}),
    }));
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-plan-size-'));
    moePath = path.join(testDir, '.moe');
    state = new StateManager({ projectPath: testDir });
  });

  afterEach(() => {
    clearAllSpeedModeTimeouts();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('accepts a plan within bounds with no warnings', async () => {
    setupMoeFolder();
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    const result = await tool.handler({ taskId: 'task-size', steps: makeSteps(8) }, state) as {
      warnings?: string[]; distinctFileCount: number;
    };
    expect(result.warnings).toBeUndefined();
    expect(result.distinctFileCount).toBe(0);
  });

  it('returns warnings past the warn thresholds', async () => {
    setupMoeFolder();
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    const result = await tool.handler({
      taskId: 'task-size',
      steps: makeSteps(9, [['a.ts', 'b.ts', 'c.ts'], ['d.ts', 'e.ts', 'f.ts']]),
    }, state) as { warnings?: string[] };
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.length).toBe(2);
    expect(result.warnings![0]).toContain('9 steps');
    expect(result.warnings![1]).toContain('6 distinct files');
  });

  it('hard-rejects a plan past maxSteps with split guidance', async () => {
    setupMoeFolder();
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    try {
      await tool.handler({ taskId: 'task-size', steps: makeSteps(13) }, state);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MoeError);
      expect((err as MoeError).code).toBe(MoeErrorCode.CONSTRAINT_VIOLATION);
      expect((err as Error).message).toContain('13 steps (max 12)');
      expect((err as Error).message).toContain('SPIDR');
      expect(((err as MoeError).context as { suggestedAction?: { tool: string } }).suggestedAction?.tool).toBe('moe.create_task');
    }
    expect(state.getTask('task-size')?.status).toBe('PLANNING');
  });

  it('hard-rejects a plan past maxDistinctFiles', async () => {
    setupMoeFolder();
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    const files = Array.from({ length: 11 }, (_, i) => [`src/f${i}.ts`]);
    try {
      await tool.handler({ taskId: 'task-size', steps: makeSteps(11, files) }, state);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MoeError);
      expect((err as Error).message).toContain('11 distinct affected files (max 10)');
    }
  });

  it('honors settings.taskSizing overrides', async () => {
    setupMoeFolder({ taskSizing: { warnSteps: 2, maxSteps: 3 } });
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    try {
      await tool.handler({ taskId: 'task-size', steps: makeSteps(4) }, state);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MoeError);
      expect((err as Error).message).toContain('4 steps (max 3)');
    }
  });

  it('persists planSizeWarnings on warn and clears them on a compliant resubmit', async () => {
    setupMoeFolder();
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    await tool.handler({ taskId: 'task-size', steps: makeSteps(9) }, state);
    expect(state.getTask('task-size')?.planSizeWarnings?.length).toBe(1);
    // TURBO auto-approved to WORKING; force back to PLANNING for the resubmit.
    await state.updateTask('task-size', { status: 'PLANNING' });
    await tool.handler({ taskId: 'task-size', steps: makeSteps(4) }, state);
    expect(state.getTask('task-size')?.planSizeWarnings).toBeFalsy();
  });

  it('auto-blocks a warn-zone plan in CONTROL mode with autoCritique on and no governor', async () => {
    setupMoeFolder({ approvalMode: 'CONTROL', taskSizing: { autoCritique: true } });
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    const result = await tool.handler({ taskId: 'task-size', steps: makeSteps(9) }, state) as {
      status: string; warnings?: string[]; nextAction: { tool: string };
    };
    expect(result.status).toBe('PLANNING');
    expect(result.nextAction.tool).toBe('moe.claim_next_task');
    const task = state.getTask('task-size')!;
    expect(task.status).toBe('PLANNING');
    expect(task.critiqueBlockCount).toBe(1);
    expect(task.planCritiqueResult?.verdict).toBe('block');
    expect(task.planCritiqueResult?.reviewedBy).toBe('moe-daemon-size-critic');
    expect(task.planSizeWarnings?.length).toBe(1);
  });

  it('warns on a long step in the reply only: not persisted, and never a reason to auto-block', async () => {
    setupMoeFolder({ approvalMode: 'CONTROL', taskSizing: { autoCritique: true } });
    writeEpic();
    writeTask();
    await state.load();
    const steps = makeSteps(2);
    steps[1].description = 'x'.repeat(WARN_STEP_DESCRIPTION_CHARS + 1);
    const result = await submitPlanTool(state).handler({ taskId: 'task-size', steps }, state) as {
      status: string; warnings?: string[];
    };
    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings![0]).toContain(`step-2 (${WARN_STEP_DESCRIPTION_CHARS + 1} chars)`);
    expect(state.getTask('task-size')?.planSizeWarnings).toBeFalsy();
    expect(state.getTask('task-size')?.critiqueBlockCount).toBeUndefined();
  });

  it('leaves the step-text advice off a plan the size critic sent back', async () => {
    setupMoeFolder({ approvalMode: 'CONTROL', taskSizing: { autoCritique: true } });
    writeEpic();
    writeTask();
    await state.load();
    const steps = makeSteps(9);
    steps[0].description = 'x'.repeat(WARN_STEP_DESCRIPTION_CHARS + 1);
    const result = await submitPlanTool(state).handler({ taskId: 'task-size', steps }, state) as {
      status: string; warnings?: string[];
    };
    expect(result.status).toBe('PLANNING');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings![0]).toContain('9 steps');
  });

  it('does not auto-block when autoCritique is off (default)', async () => {
    setupMoeFolder({ approvalMode: 'CONTROL' });
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    const result = await tool.handler({ taskId: 'task-size', steps: makeSteps(9) }, state) as {
      status: string; warnings?: string[];
    };
    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(result.warnings?.length).toBe(1);
    expect(state.getTask('task-size')?.status).toBe('AWAITING_APPROVAL');
    expect(state.getTask('task-size')?.critiqueBlockCount).toBeUndefined();
  });

  it('stops auto-blocking at the critique cap and rests in AWAITING_APPROVAL', async () => {
    setupMoeFolder({ approvalMode: 'CONTROL', taskSizing: { autoCritique: true } });
    writeEpic();
    writeTask({ critiqueBlockCount: 2 });
    await state.load();
    const tool = submitPlanTool(state);
    const result = await tool.handler({ taskId: 'task-size', steps: makeSteps(9) }, state) as { status: string };
    expect(result.status).toBe('AWAITING_APPROVAL');
    const task = state.getTask('task-size')!;
    expect(task.status).toBe('AWAITING_APPROVAL');
    expect(task.critiqueBlockCount).toBe(2);
  });

  describe('a governor counts as online only when present', () => {
    const STALE = new Date(Date.now() - 10 * 60_000).toISOString();

    /** A governor team whose seats are each registered, joined, then shaped by `updates`. */
    async function governorTeam(seats: Record<string, Partial<Worker>>) {
      setupMoeFolder({ approvalMode: 'CONTROL', taskSizing: { autoCritique: true } });
      writeEpic();
      writeTask();
      await state.load();
      const team = await state.createTeam({ name: 'Governors', role: 'governor' });
      for (const [id, updates] of Object.entries(seats)) {
        await state.createWorker({ id, type: 'CLAUDE', projectId: 'proj-test', epicId: 'epic-1', currentTaskId: null, status: 'IDLE' });
        await state.addTeamMember(team.id, id);
        await state.updateWorker(id, updates);
      }
    }

    it('a DEAD or silent governor leaves the size critic on and parks no critique', async () => {
      await governorTeam({ 'governor-dead': { status: 'DEAD' }, 'governor-gone': { lastActivityAt: STALE } });

      const result = await submitPlanTool(state).handler({ taskId: 'task-size', steps: makeSteps(9) }, state) as { status: string };

      expect(result.status).toBe('PLANNING');
      const task = state.getTask('task-size')!;
      expect(task.critiqueBlockCount).toBe(1);
      expect(task.pendingPlanCritique).toBeFalsy();
    });

    it('a live governor parks the critique on itself', async () => {
      await governorTeam({ 'governor-dead': { status: 'DEAD' }, 'governor-live': {} });

      const result = await submitPlanTool(state).handler({ taskId: 'task-size', steps: makeSteps(9) }, state) as { status: string };

      expect(result.status).toBe('AWAITING_APPROVAL');
      expect(state.getTask('task-size')?.pendingPlanCritique?.criticWorkerId).toBe('governor-live');
    });

    it.each([
      ['chat_wait', activeChatWaiters as Map<string, unknown>],
      ['wait_for_task', activeWaiters as Map<string, unknown>],
    ])('a governor parked in %s past the presence window still counts', async (_tool, waiters) => {
      await governorTeam({ 'governor-parked': { lastActivityAt: STALE } });
      waiters.set('governor-parked', { resolve: () => {}, unsubscribe: () => {}, timer: setTimeout(() => {}, 0), channels: null });
      try {
        const result = await submitPlanTool(state).handler({ taskId: 'task-size', steps: makeSteps(9) }, state) as { status: string };

        expect(result.status).toBe('AWAITING_APPROVAL');
        expect(state.getTask('task-size')?.pendingPlanCritique?.criticWorkerId).toBe('governor-parked');
      } finally {
        waiters.delete('governor-parked');
      }
    });
  });

  it('records plannedDistinctFileCount in metrics', async () => {
    setupMoeFolder();
    writeEpic();
    writeTask();
    await state.load();
    const tool = submitPlanTool(state);
    await tool.handler({
      taskId: 'task-size',
      steps: makeSteps(3, [['a.ts', 'b.ts'], ['b.ts', 'c.ts']]),
    }, state);
    expect(state.getTask('task-size')?.metrics?.plannedDistinctFileCount).toBe(3);
  });
});

describe('affected-path existence gate', () => {
  let testDir: string;
  let moePath: string;
  let state: StateManager;

  function setupMoeFolder(settingsOverrides: Record<string, unknown> = {}) {
    fs.mkdirSync(moePath, { recursive: true });
    for (const sub of ['epics', 'tasks', 'workers', 'proposals']) {
      fs.mkdirSync(path.join(moePath, sub));
    }
    const project = {
      id: 'proj-test',
      name: 'Test Project',
      rootPath: testDir,
      globalRails: {
        techStack: [], forbiddenPatterns: [], requiredPatterns: [],
        formatting: '', testing: '', customRules: [],
      },
      settings: {
        approvalMode: 'TURBO',
        speedModeDelayMs: 2000,
        autoCreateBranch: false,
        branchPattern: '',
        commitPattern: '',
        agentCommand: 'claude',
        enableAgentTeams: false,
        ...settingsOverrides,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'project.json'), JSON.stringify(project, null, 2));
  }

  function writeTask(overrides: Record<string, unknown> = {}) {
    const now = new Date().toISOString();
    const task = {
      id: 'task-exists', epicId: 'epic-1', title: 'Existence gate task', description: '',
      definitionOfDone: ['Done'], taskRails: [], implementationPlan: [],
      status: 'PLANNING', assignedWorkerId: null, branch: null, prLink: null,
      reopenCount: 0, reopenReason: null, createdBy: 'HUMAN', parentTaskId: null,
      priority: 'MEDIUM', order: 1, comments: [], createdAt: now, updatedAt: now,
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'tasks', 'task-exists.json'), JSON.stringify(task, null, 2));
  }

  function writeEpic() {
    const epic = {
      id: 'epic-1', projectId: 'proj-test', title: 'Epic', description: '',
      architectureNotes: '', epicRails: [], status: 'ACTIVE', order: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'epics', 'epic-1.json'), JSON.stringify(epic, null, 2));
  }

  function touch(rel: string) {
    const abs = path.join(testDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '');
  }

  async function loadTool(settingsOverrides: Record<string, unknown> = {}) {
    setupMoeFolder(settingsOverrides);
    writeEpic();
    writeTask();
    await state.load();
    return submitPlanTool(state);
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-path-exists-'));
    moePath = path.join(testDir, '.moe');
    state = new StateManager({ projectPath: testDir });
  });

  afterEach(() => {
    clearAllSpeedModeTimeouts();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('accepts a plan whose affectedFiles all exist and persists them unchanged', async () => {
    const tool = await loadTool();
    touch('src/a.ts');
    touch('src/nested/b.ts');

    const result = await tool.handler({
      taskId: 'task-exists',
      steps: [{ description: 'Step 1', affectedFiles: ['src/a.ts', 'src/nested/b.ts'] }],
    }, state) as { status: string; newFileCount: number };

    expect(result.status).toBe('WORKING');
    expect(result.newFileCount).toBe(0);
    const stored = state.getTask('task-exists')!;
    expect(stored.implementationPlan[0].affectedFiles).toEqual(['src/a.ts', 'src/nested/b.ts']);
    expect(stored.implementationPlan[0].newFiles).toBeUndefined();
  });

  function cachedBranch(files: string[], branch = 'main', dir = testDir, refs = 'refs/remotes/origin/'): string {
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test',
        GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test' },
    }).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'stale root');
    // Only this disposable fixture writes Git. The cached remote has a newer
    // tree, while HEAD, worktree and default index keep the empty baseline.
    const index = path.join(dir, '.git', 'fixture-index');
    const treeGit = (...args: string[]) => execFileSync('git', args, {
      cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index },
    }).trim();
    treeGit('read-tree', '--empty');
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: dir, encoding: 'utf8', input: 'delivered source\n',
    }).trim();
    for (const file of files) treeGit('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`);
    const tree = treeGit('write-tree');
    const commit = git('commit-tree', tree, '-p', 'HEAD', '-m', 'delivered tree');
    git('update-ref', refs + branch, commit);
    return commit;
  }

  it('keeps a feature-only file affected when the operator pinned the child repository for this task', async () => {
    const dir = path.join(testDir, 'child');
    fs.mkdirSync(dir);
    const branch = 'feat/test';
    const commit = cachedBranch(['src/lib.ts'], branch, dir);
    const tool = await loadTool();
    await state.updateSettings({ planPathSources: { 'task-exists': { repository: 'child', branch, commit } } });
    expect(Object.keys(state.project!.settings.planPathSources!['task-exists'])).toEqual(['repository', 'branch', 'commit']);
    const files = ['child/src/lib.ts'];
    const result = await tool.handler({
      taskId: 'task-exists', steps: [{ description: 'Edit existing feature file', affectedFiles: files }],
    }, state) as any;
    expect(result.pathValidation).toMatchObject({ repository: 'child', ref: 'refs/remotes/origin/feat/test', commit, paths: files });
    expect(state.getTask('task-exists')!.implementationPlan[0]).toMatchObject({ affectedFiles: files });
    expect(state.getTask('task-exists')!.implementationPlan[0].newFiles).toBeUndefined();
    expect(fs.existsSync(path.join(testDir, files[0]))).toBe(false);
  });

  it.each(['wrong task', 'wrong repo prefix', 'advanced ref', 'directory', 'unlisted file'] as const)(
    'refuses an unproven feature file: %s', async (variant) => {
      const dir = path.join(testDir, 'child');
      fs.mkdirSync(dir);
      const branch = 'feat/test';
      const commit = cachedBranch(['src/file'], branch, dir);
      const task = variant === 'wrong task' ? 'task-other' : 'task-exists';
      const pin = { repository: 'child', branch, commit: variant === 'advanced ref' ? '1'.repeat(40) : commit };
      const tool = await loadTool({ planPathSources: { [task]: pin } });
      const file = variant === 'wrong repo prefix' ? 'other/src/file' : variant === 'directory' ? 'child/src'
        : variant === 'unlisted file' ? 'child/src/missing' : 'child/src/file';
      await expect(tool.handler({ taskId: 'task-exists', steps: [{ description: 'Edit', affectedFiles: [file] }] },
        state)).rejects.toMatchObject({ code: MoeErrorCode.INVALID_INPUT, context: { missingPaths: [file] } });
      expect(state.getTask('task-exists')!.status).toBe('PLANNING');
    });

  it('does not follow a linked child checkout', async () => {
    const actual = path.join(testDir, 'actual');
    fs.mkdirSync(actual);
    const branch = 'feat/test';
    const commit = cachedBranch(['src/file'], branch, actual);
    fs.symlinkSync(actual, path.join(testDir, 'alias'), 'junction');
    const tool = await loadTool({ planPathSources: { 'task-exists': { repository: 'alias', branch, commit } } });
    await expect(tool.handler({ taskId: 'task-exists', steps: [{ description: 'Edit', affectedFiles: ['alias/src/file'] }] },
      state)).rejects.toThrow('non-linked Git checkout');
  });

  it('cannot reuse pinned evidence after the board removes the pin during lookup', async () => {
    const dir = path.join(testDir, 'child');
    fs.mkdirSync(dir);
    const branch = 'feat/test';
    const commit = cachedBranch(['src/file'], branch, dir);
    const tool = await loadTool({ consolidationBranch: branch,
      planPathSources: { 'task-exists': { repository: 'child', branch, commit } } });
    const original = planPathSources.findPinnedPlanPaths;
    const spy = vi.spyOn(planPathSources, 'findPinnedPlanPaths').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      expect(result).toMatchObject({ repository: 'child', commit });
      await state.runExclusive(() => state.updateSettings({ planPathSources: {} }));
      return result;
    });
    try {
      await expect(tool.handler({ taskId: 'task-exists', steps: [{ description: 'Edit', affectedFiles: ['child/src/file'] }] },
        state)).rejects.toMatchObject({ code: MoeErrorCode.INVALID_INPUT });
      expect(state.getTask('task-exists')!.status).toBe('PLANNING');
    } finally { spy.mockRestore(); }
  });

  it.each([{ repository: '../outside' }, { repository: '.worktrees' }, { repository: 'X:/abs' },
    { branch: 'HEAD~1' }, { commit: 'abcdef' }, { extra: true }, { source: 'remote' }, { source: 'LOCAL' },
    { source: '' }, { source: null }, { source: 'local', remote: 'upstream' }])('refuses invalid operator pin %j before saving', async override => {
    await loadTool();
    await expect(state.updateSettings({ planPathSources: { 'task-exists': {
      repository: 'child', branch: 'feat/test', commit: 'a'.repeat(40), ...override,
    } } })).rejects.toThrow('planPathSources');
    expect(state.project!.settings.planPathSources).toBeUndefined();
  });

  // The Cordum workspace's feat/drawerrr exists only as a local branch (an epic
  // rail forbids pushing it), so no refs/remotes/origin ref can vouch for it.
  it.each([['local', 'refs/heads/'], ['origin', 'refs/remotes/origin/']] as const)(
    'keeps a feature file affected from the branch a pin with source %s names', async (source, refs) => {
      const dir = path.join(testDir, 'child');
      fs.mkdirSync(dir);
      const branch = 'feat/test';
      const commit = cachedBranch(['src/lib.ts'], branch, dir, refs);
      const gitState = () => execFileSync('git', ['for-each-ref', '--format=%(refname) %(objectname)'], { cwd: dir, encoding: 'utf8' })
        + fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8') + fs.readFileSync(path.join(dir, '.git', 'index')).toString('hex');
      const before = gitState();
      const tool = await loadTool();
      const pin = { repository: 'child', branch, commit, source };
      await state.updateSettings({ planPathSources: { 'task-exists': pin } });
      expect(state.project!.settings.planPathSources).toEqual({ 'task-exists': pin });
      const files = ['child/src/lib.ts'];
      const result = await tool.handler({
        taskId: 'task-exists', steps: [{ description: 'Edit existing feature file', affectedFiles: files }],
      }, state) as any;
      expect(result.status).toBe('WORKING');
      expect(result.pathValidation).toMatchObject({ repository: 'child', ref: refs + branch, commit, paths: files });
      expect(state.getTask('task-exists')!.implementationPlan[0]).toMatchObject({ affectedFiles: files });
      expect(fs.existsSync(path.join(testDir, files[0]))).toBe(false);
      expect(gitState()).toBe(before);
    });

  // A pin reads exactly one ref: refs/heads/<branch> with source "local", else refs/remotes/origin/<branch>.
  it.each([[undefined, 'refs/heads/'], ['origin', 'refs/heads/'], ['local', 'refs/remotes/origin/']] as const)(
    'a pin with source %s refuses a branch that exists only under %s', async (source, refs) => {
      const dir = path.join(testDir, 'child');
      fs.mkdirSync(dir);
      const branch = 'feat/test';
      const commit = cachedBranch(['src/file'], branch, dir, refs);
      const tool = await loadTool({ planPathSources: { 'task-exists': { repository: 'child', branch, commit, ...(source && { source }) } } });
      await expect(tool.handler({ taskId: 'task-exists', steps: [{ description: 'Edit', affectedFiles: ['child/src/file'] }] },
        state)).rejects.toMatchObject({ code: MoeErrorCode.INVALID_INPUT, context: { missingPaths: ['child/src/file'],
        cachedRefMiss: expect.stringMatching(/^git rev-parse --verify: 128: fatal: /) } });
      expect(state.getTask('task-exists')!.status).toBe('PLANNING');
    });

  it('refuses a pinned local branch whose tip moved after the pin', async () => {
    const dir = path.join(testDir, 'child');
    fs.mkdirSync(dir);
    const branch = 'feat/test';
    const pinned = cachedBranch(['src/file'], branch, dir, 'refs/heads/');
    const moved = cachedBranch(['src/file'], branch, dir, 'refs/heads/');
    expect(moved).not.toBe(pinned);
    const tool = await loadTool({ planPathSources: { 'task-exists': { repository: 'child', branch, commit: pinned, source: 'local' } } });
    await expect(tool.handler({ taskId: 'task-exists', steps: [{ description: 'Edit', affectedFiles: ['child/src/file'] }] },
      state)).rejects.toMatchObject({ code: MoeErrorCode.INVALID_INPUT, context: { missingPaths: ['child/src/file'],
      cachedRefMiss: `refs/heads/feat/test does not match the operator-approved commit ${pinned}` } });
    expect(state.getTask('task-exists')!.status).toBe('PLANNING');
  });

  it('cannot reuse local-branch evidence after the board re-pins the task to origin during lookup', async () => {
    const dir = path.join(testDir, 'child');
    fs.mkdirSync(dir);
    const branch = 'feat/test';
    const commit = cachedBranch(['src/file'], branch, dir, 'refs/heads/');
    const pin = { repository: 'child', branch, commit };
    const tool = await loadTool({ planPathSources: { 'task-exists': { ...pin, source: 'local' } } });
    const original = planPathSources.findPinnedPlanPaths;
    const spy = vi.spyOn(planPathSources, 'findPinnedPlanPaths').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      expect(result).toMatchObject({ ref: 'refs/heads/feat/test', commit });
      await state.runExclusive(() => state.updateSettings({ planPathSources: { 'task-exists': pin } }));
      return result;
    });
    try {
      await expect(tool.handler({ taskId: 'task-exists', steps: [{ description: 'Edit', affectedFiles: ['child/src/file'] }] },
        state)).rejects.toMatchObject({ code: MoeErrorCode.INVALID_INPUT, context: { missingPaths: ['child/src/file'] } });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(state.getTask('task-exists')!.status).toBe('PLANNING');
    } finally { spy.mockRestore(); }
  });

  it('accepts missing-worktree files from the pinned cached consolidation ref without Git writes', async () => {
    const tool = await loadTool({ consolidationBranch: 'main' });
    const files = ['reylink/scripts/local_dds_boundary.py', 'literal[1].ts', 'dir with space/x.ts'];
    const commit = cachedBranch(files);
    const head = fs.readFileSync(path.join(testDir, '.git', 'refs', 'heads',
      execFileSync('git', ['branch', '--show-current'], { cwd: testDir, encoding: 'utf8' }).trim()));
    const index = fs.readFileSync(path.join(testDir, '.git', 'index'));
    const result = await tool.handler({ taskId: 'task-exists', steps: [
      { description: 'Modify delivered files', affectedFiles: files },
    ] }, state) as any;
    expect(result.status).toBe('WORKING');
    expect(result.pathValidation).toMatchObject({ ref: 'refs/remotes/origin/main', commit, paths: files });
    expect(result.pathValidation.warning).toMatch(/cached.*not.*fresh/i);
    expect(result.newFileCount).toBe(0);
    expect(result.distinctFileCount).toBe(3);
    expect(state.getTask('task-exists')!.implementationPlan[0].affectedFiles).toEqual(files);
    expect(fs.existsSync(path.join(testDir, files[0]))).toBe(false);
    expect(fs.readFileSync(path.join(testDir, '.git', 'index'))).toEqual(index);
    expect(fs.readFileSync(path.join(testDir, '.git', 'refs', 'heads',
      execFileSync('git', ['branch', '--show-current'], { cwd: testDir, encoding: 'utf8' }).trim()))).toEqual(head);
    expect(fs.existsSync(path.join(testDir, '.git', 'FETCH_HEAD'))).toBe(false);
  });

  it('ignores inherited repository redirection in cached-ref reads', async () => {
    const tool = await loadTool({ consolidationBranch: 'main' });
    cachedBranch(['delivered.ts']);
    vi.stubEnv('GIT_DIR', path.join(testDir, 'not-a-repository'));
    vi.stubEnv('GIT_WORK_TREE', path.dirname(testDir));
    try {
      const result = await tool.handler({ taskId: 'task-exists', steps: [
        { description: 'Change', affectedFiles: ['delivered.ts'] },
      ] }, state) as { status: string };
      expect(result.status).toBe('WORKING');
    } finally { vi.unstubAllEnvs(); }
  });

  it('releases the fleet mutex during Git lookup and rechecks status before submission', async () => {
    const tool = await loadTool({ consolidationBranch: 'main' });
    expect(tool.blocking).toBe(true);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let finish!: (value: cachedPlanPaths.CachedPlanPaths) => void;
    const lookup = new Promise<cachedPlanPaths.CachedPlanPaths>(resolve => { finish = resolve; });
    const spy = vi.spyOn(cachedPlanPaths, 'findCachedPlanPaths').mockImplementation(async () => {
      entered(); return lookup;
    });
    try {
      const submission = tool.handler({ taskId: 'task-exists', steps: [
        { description: 'Change', affectedFiles: ['delivered.ts'] },
      ] }, state);
      const rejected = expect(submission).rejects.toMatchObject({ code: MoeErrorCode.INVALID_STATE });
      await started;
      // Would deadlock if fallback retained the dispatch or internal mutex.
      await state.runExclusive(() => state.updateTask('task-exists', { status: 'BACKLOG' }));
      finish({ ref: 'refs/remotes/origin/main', commit: 'a'.repeat(40), paths: ['delivered.ts'], warning: 'cached' });
      await rejected;
      expect(state.getTask('task-exists')!.implementationPlan).toEqual([]);
      expect(state.getTask('task-exists')!.status).toBe('BACKLOG');
    } finally { spy.mockRestore(); }
  });

  it.each(['typo.ts', 'literal*.ts', ':(glob)**'])('still rejects missing literal path %s in the cached ref', async (missing) => {
    const tool = await loadTool({ consolidationBranch: 'main' });
    const commit = cachedBranch(['literal1.ts']);
    const reason = `refs/remotes/origin/main at ${commit.slice(0, 12)} does not contain them either`;
    await expect(tool.handler({ taskId: 'task-exists', steps: [
      { description: 'Change', affectedFiles: [missing] },
    ] }, state)).rejects.toMatchObject({
      code: MoeErrorCode.INVALID_INPUT,
      message: expect.stringContaining(`Cached origin ref check: ${reason}.`),
      context: { missingPaths: [missing], cachedRefMiss: reason },
    });
    expect(state.getTask('task-exists')!.status).toBe('PLANNING');
  });

  it('names the cached ref when it vouches for some paths but not the rest', async () => {
    const tool = await loadTool({ consolidationBranch: 'main' });
    const commit = cachedBranch(['delivered.ts']);
    await expect(tool.handler({ taskId: 'task-exists', steps: [
      { description: 'Change', affectedFiles: ['delivered.ts', 'typo.ts'] },
    ] }, state)).rejects.toMatchObject({
      code: MoeErrorCode.INVALID_INPUT,
      message: expect.stringContaining(`typo.ts. Cached origin ref check: refs/remotes/origin/main at ${commit.slice(0, 12)} does not contain them either.`),
      context: { missingPaths: ['typo.ts'] },
    });
    expect(state.getTask('task-exists')!.implementationPlan).toEqual([]);
  });

  it('puts a failed cached-ref lookup reason in the refusal the seat reads', async () => {
    const tool = await loadTool({ consolidationBranch: 'main' });
    const miss = 'git rev-parse --show-toplevel: ENOENT: spawn git ENOENT (3 ms into the 2000 ms budget)';
    const spy = vi.spyOn(cachedPlanPaths, 'findCachedPlanPaths').mockResolvedValue({ miss });
    try {
      await expect(tool.handler({ taskId: 'task-exists', steps: [
        { description: 'Change', affectedFiles: ['delivered.ts'] },
      ] }, state)).rejects.toMatchObject({
        code: MoeErrorCode.INVALID_INPUT,
        message: expect.stringContaining(`delivered.ts. Cached origin ref check: ${miss}. If an existing file`),
        context: { missingPaths: ['delivered.ts'], cachedRefMiss: miss },
      });
    } finally { spy.mockRestore(); }
  });

  it.each([
    [undefined, /^consolidationBranch null is not a literal branch name$/],
    ['', /^consolidationBranch "" is not a literal branch name$/],
    ['moe/work-*', /^consolidationBranch "moe\/work-\*" is not a literal branch name$/],
    ['different', /^git rev-parse --verify: 128: fatal: .* \(\d+ ms into the 2000 ms budget\)$/],
  ])('does not borrow arbitrary branch evidence for setting %s', async (branch, reason) => {
    const tool = await loadTool({ consolidationBranch: branch });
    cachedBranch(['delivered.ts']);
    await expect(tool.handler({ taskId: 'task-exists', steps: [
      { description: 'Change', affectedFiles: ['delivered.ts'] },
    ] }, state)).rejects.toMatchObject({ code: MoeErrorCode.INVALID_INPUT, context: { cachedRefMiss: expect.stringMatching(reason) } });
  });

  it('rejects a plan citing a missing path with no newFiles declaration', async () => {
    const tool = await loadTool();
    touch('src/a.ts');

    let error: unknown;
    try {
      await tool.handler({
        taskId: 'task-exists',
        steps: [{ description: 'Step 1', affectedFiles: ['src/a.ts', 'src/missing.ts'] }],
      }, state);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(MoeError);
    expect((error as MoeError).code).toBe(MoeErrorCode.INVALID_INPUT);
    expect((error as Error).message).toContain('src/missing.ts');
    expect((error as Error).message).toContain('newFiles');
    expect((error as Error).message).not.toContain('src/a.ts');
    expect(((error as MoeError).context as { missingPaths: string[] }).missingPaths)
      .toEqual(['src/missing.ts']);
    const stored = state.getTask('task-exists')!;
    expect(stored.status).toBe('PLANNING');
    expect(stored.implementationPlan).toEqual([]);
  });

  it('accepts the same plan once the missing path is declared in newFiles', async () => {
    const tool = await loadTool();
    touch('src/a.ts');

    const result = await tool.handler({
      taskId: 'task-exists',
      steps: [{
        description: 'Step 1',
        affectedFiles: ['src/a.ts', 'src/missing.ts'],
        newFiles: ['src/missing.ts'],
      }],
    }, state) as { status: string; distinctFileCount: number; newFileCount: number };

    expect(result.status).toBe('WORKING');
    expect(result.newFileCount).toBe(1);
    // src/missing.ts appears in both lists but counts once toward the size gate.
    expect(result.distinctFileCount).toBe(2);
    const stored = state.getTask('task-exists')!;
    expect(stored.implementationPlan[0].newFiles).toEqual(['src/missing.ts']);
    expect(stored.implementationPlan[0].affectedFiles).toEqual(['src/a.ts', 'src/missing.ts']);
  });

  it('exempts a path declared as new in one step and cited as affected by another', async () => {
    const tool = await loadTool();

    const result = await tool.handler({
      taskId: 'task-exists',
      steps: [
        { description: 'Step 1 creates it', newFiles: ['src/created.ts'] },
        { description: 'Step 2 edits it', affectedFiles: ['src/created.ts'] },
      ],
    }, state) as { status: string; newFileCount: number };

    expect(result.status).toBe('WORKING');
    expect(result.newFileCount).toBe(1);
    const stored = state.getTask('task-exists')!;
    expect(stored.implementationPlan[0].newFiles).toEqual(['src/created.ts']);
    expect(stored.implementationPlan[1].newFiles).toBeUndefined();
  });

  it('treats an existing directory as an existing path', async () => {
    const tool = await loadTool();
    fs.mkdirSync(path.join(testDir, 'src', 'components'), { recursive: true });

    const result = await tool.handler({
      taskId: 'task-exists',
      steps: [{ description: 'Step 1', affectedFiles: ['src/components'] }],
    }, state) as { status: string };

    expect(result.status).toBe('WORKING');
  });

  it('rejects traversal in newFiles via the shared normalizer', async () => {
    const tool = await loadTool();

    await expect(tool.handler({
      taskId: 'task-exists',
      steps: [{ description: 'Step 1', newFiles: ['../leak.ts'] }],
    }, state)).rejects.toThrow(/traversal/);
    expect(state.getTask('task-exists')!.status).toBe('PLANNING');
  });

  it('rejects a non-array newFiles', async () => {
    const tool = await loadTool();

    await expect(tool.handler({
      taskId: 'task-exists',
      steps: [{ description: 'Step 1', newFiles: 'src/x.ts' }],
    }, state)).rejects.toThrow(/newFiles must be a string\[\]/);
  });

  it('counts newFiles toward the distinct-file hard cap', async () => {
    const tool = await loadTool();
    const steps = Array.from({ length: 11 }, (_, i) => ({
      description: `Step ${i + 1}`,
      newFiles: [`src/new${i}.ts`],
    }));

    await expect(tool.handler({ taskId: 'task-exists', steps }, state))
      .rejects.toThrow(/11 distinct affected files \(max 10\)/);
  });

  describe('findMissingPaths error handling', () => {
    it('fails open with an empty result when the project root does not exist', async () => {
      const absent = path.join(os.tmpdir(), 'moe-root-that-does-not-exist-12345');
      await expect(findMissingPaths(absent, ['src/whatever.ts'])).resolves.toEqual([]);
    });

    it('fails open when the project root is a file, not a directory', async () => {
      const asFile = path.join(testDir, 'not-a-dir');
      fs.writeFileSync(asFile, '');
      await expect(findMissingPaths(asFile, ['src/whatever.ts'])).resolves.toEqual([]);
    });

    it('fails open on an empty project root', async () => {
      await expect(findMissingPaths('', ['src/whatever.ts'])).resolves.toEqual([]);
    });

    it('does not false-reject when the project root is a filesystem root', async () => {
      // `D:\` / `/` already end in a separator; a naive `root + sep` prefix test
      // would make every real child look like it escaped the root.
      const fsRoot = path.parse(testDir).root;
      const relFromRoot = path.relative(fsRoot, testDir).split(path.sep).join('/');
      await expect(findMissingPaths(fsRoot, [relFromRoot])).resolves.toEqual([]);
    });

    it('reports a path that escapes the project root as missing', async () => {
      // normalizeAffectedFiles rejects traversal upstream; this is the helper's
      // own defensive line, exercised directly.
      const nested = path.join(testDir, 'nested');
      fs.mkdirSync(nested, { recursive: true });
      await expect(findMissingPaths(nested, ['../escaped.ts'])).resolves.toEqual(['../escaped.ts']);
    });

    it('reports missing paths in input order and dedupes with the platform key rule', async () => {
      fs.writeFileSync(path.join(testDir, 'here.ts'), '');
      const missing = await findMissingPaths(testDir, ['gone-a.ts', 'here.ts', 'gone-b.ts', 'gone-a.ts']);
      expect(missing).toEqual(['gone-a.ts', 'gone-b.ts']);
    });
  });
});

// ---- migrated from tools.test.ts ----
import { ToolTestHarness } from './toolTestHarness.js';

describe('moe.submit_plan', () => {
  const h = new ToolTestHarness();
  beforeEach(() => h.init());
  afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

  beforeEach(async () => {
    h.setupMoeFolder();
    h.createEpic();
    h.createTask({ status: 'PLANNING' });
    await h.state.load();
  });

  it('submits a valid plan', async () => {
    const tool = submitPlanTool(h.state);
    const result = await tool.handler({
      taskId: 'task-1',
      steps: [
        { description: 'Step 1', affectedFiles: ['file.ts'] },
        { description: 'Step 2', affectedFiles: [] },
      ],
    }, h.state) as { success: boolean; status: string; stepCount: number };

    expect(result.success).toBe(true);
    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(result.stepCount).toBe(2);

    const task = h.state.getTask('task-1');
    expect(task?.status).toBe('AWAITING_APPROVAL');
    expect(task?.implementationPlan.length).toBe(2);
  });

  it('throws for non-existent task', async () => {
    const tool = submitPlanTool(h.state);
    await expect(
      tool.handler({ taskId: 'nonexistent', steps: [{ description: 'Step 1' }] }, h.state)
    ).rejects.toThrow('Task not found');
  });

  it('throws for wrong task status', async () => {
    await h.state.updateTask('task-1', { status: 'WORKING' });
    const tool = submitPlanTool(h.state);
    await expect(
      tool.handler({ taskId: 'task-1', steps: [{ description: 'Step 1' }] }, h.state)
    ).rejects.toThrow('expected PLANNING');
  });

  it('throws for empty plan', async () => {
    const tool = submitPlanTool(h.state);
    await expect(
      tool.handler({ taskId: 'task-1', steps: [] }, h.state)
    ).rejects.toThrow('plan cannot be empty');
  });

  it('rejects plan with forbidden pattern', async () => {
    const tool = submitPlanTool(h.state);
    await expect(
      tool.handler({ taskId: 'task-1', steps: [{ description: 'Run rm -rf /' }] }, h.state)
    ).rejects.toThrow('Rail violation');
  });
});


import { amendPlanStepTool } from './amendPlanStep.js';

/**
 * Daemon-owned plan revision: a monotonic counter stamped inside the same task
 * write that persists the plan/DoD surface. Covers the producer contract only —
 * approval-side expectedPlanRevision checks live in the CAS slice.
 */
describe('planRevision', () => {
  const h = new ToolTestHarness();
  const PLAN_STEP = { description: 'Do the thing', affectedFiles: ['file.ts'] };
  type SubmitResult = { success: boolean; status: string; stepCount: number; planRevision: number };

  beforeEach(() => h.init());
  afterEach(() => {
    clearAllSpeedModeTimeouts();
    vi.useRealTimers();
    vi.restoreAllMocks();
    h.cleanup();
  });

  async function boot(opts: { settings?: Record<string, unknown>; tasks?: Partial<Task>[] } = {}): Promise<void> {
    const project = h.setupMoeFolder();
    if (opts.settings) {
      fs.writeFileSync(
        path.join(h.moePath, 'project.json'),
        JSON.stringify({ ...project, settings: { ...project.settings, ...opts.settings } }, null, 2)
      );
    }
    h.createEpic();
    for (const overrides of opts.tasks ?? [{ status: 'PLANNING' as const }]) {
      h.createTask(overrides);
    }
    await h.state.load();
  }

  function taskFile(taskId = 'task-1'): string {
    return path.join(h.moePath, 'tasks', `${taskId}.json`);
  }

  function persistedBytes(taskId = 'task-1'): string {
    return fs.readFileSync(taskFile(taskId), 'utf8');
  }

  function persistedTask(taskId = 'task-1'): Task {
    return JSON.parse(persistedBytes(taskId)) as Task;
  }

  function submit(
    taskId = 'task-1',
    steps: { description: string; affectedFiles?: string[] }[] = [PLAN_STEP]
  ): Promise<SubmitResult> {
    return submitPlanTool(h.state).handler({ taskId, steps }, h.state) as Promise<SubmitResult>;
  }

  /** submit_plan only accepts PLANNING, so a resubmission needs the real transition first. */
  async function backToPlanning(taskId = 'task-1'): Promise<void> {
    await h.state.updateTask(taskId, { status: 'PLANNING' });
  }

  /** Replace the in-memory stored stamp — the value updateTask has to decode. */
  function injectStoredRevision(value: unknown, taskId = 'task-1'): void {
    const task = h.state.getTask(taskId);
    if (!task) throw new Error(`fixture task missing: ${taskId}`);
    h.state.tasks.set(taskId, { ...task, planRevision: value as number });
  }

  function recordTaskEvents(): { events: { type: string; planRevision?: number }[]; stop: () => void } {
    const events: { type: string; planRevision?: number }[] = [];
    const stop = h.state.subscribe((event) => {
      const payload = event.payload as Partial<Task> | undefined;
      events.push({ type: event.type, planRevision: payload?.planRevision });
    });
    return { events, stop };
  }

  async function captureError(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
      throw new Error('expected the call to reject');
    } catch (error) {
      return error;
    }
  }

  it('createTask owns the initial revision and ignores a caller-supplied stamp', async () => {
    await boot();

    const created = await h.state.createTask({
      epicId: 'epic-1',
      title: 'Fresh task',
      planRevision: 7,
      implementationPlan: [{ stepId: 'step-1', description: 'seeded', status: 'PENDING', affectedFiles: [] }],
    });

    expect(created.planRevision).toBe(0);
    expect(persistedTask(created.id).planRevision).toBe(0);
  });

  it('treats a legacy record with no stored stamp as 0 and produces 1 on first submission', async () => {
    await boot();
    expect(persistedTask().planRevision).toBeUndefined();
    expect(h.state.getTask('task-1')?.planRevision).toBeUndefined();

    const result = await submit();

    expect(result.planRevision).toBe(1);
    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
    expect(persistedTask().planRevision).toBe(1);
  });

  it('increments on an identical resubmission', async () => {
    await boot();
    await submit();
    await backToPlanning();

    const second = await submit();

    expect(second.planRevision).toBe(2);
    expect(persistedTask().planRevision).toBe(2);
  });

  it('increments on a changed resubmission', async () => {
    await boot();
    await submit();
    await backToPlanning();

    const second = await submit('task-1', [PLAN_STEP, { description: 'Extra step' }]);

    expect(second.planRevision).toBe(2);
  });

  it('keeps independent counters per task', async () => {
    await boot({ tasks: [{ id: 'task-1', status: 'PLANNING' }, { id: 'task-2', status: 'PLANNING' }] });
    await submit('task-1');
    await backToPlanning('task-1');
    await submit('task-1');

    const other = await submit('task-2');

    expect(other.planRevision).toBe(1);
    expect(h.state.getTask('task-1')?.planRevision).toBe(2);
  });

  it('returns and persists the revision in CONTROL mode', async () => {
    await boot({ settings: { approvalMode: 'CONTROL' } });

    const result = await submit();

    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(result.planRevision).toBe(1);
    expect(persistedTask().planRevision).toBe(1);
  });

  it('does not increment again for the immediate TURBO approval write', async () => {
    await boot({ settings: { approvalMode: 'TURBO' } });

    const result = await submit();

    expect(result.status).toBe('WORKING');
    expect(result.planRevision).toBe(1);
    expect(h.state.getTask('task-1')?.status).toBe('WORKING');
    expect(persistedTask().planRevision).toBe(1);
  });

  it('does not increment again for the delayed SPEED approval write', async () => {
    await boot({ settings: { approvalMode: 'SPEED', speedModeDelayMs: 10 } });

    const result = await submit();
    expect(result.status).toBe('AWAITING_APPROVAL');
    expect(result.planRevision).toBe(1);

    const deadline = Date.now() + 5000;
    while (h.state.getTask('task-1')?.status !== 'WORKING' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(h.state.getTask('task-1')?.status).toBe('WORKING');
    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
    expect(persistedTask().planRevision).toBe(1);
  });

  it('publishes the stamped revision on the TASK_UPDATED event', async () => {
    await boot();
    const { events, stop } = recordTaskEvents();

    await submit();
    stop();

    const updates = events.filter((event) => event.type === 'TASK_UPDATED');
    expect(updates.length).toBeGreaterThan(0);
    expect(updates[0].planRevision).toBe(1);
  });

  it('survives a daemon restart', async () => {
    await boot();
    await submit();

    const reloaded = new StateManager({ projectPath: h.testDir });
    await reloaded.load();

    expect(reloaded.getTask('task-1')?.planRevision).toBe(1);
  });

  it('preserves approval revision while execution and reopen clear step evidence', async () => {
    await boot();
    await submit();
    await h.state.updateTask('task-1', { status: 'WORKING' });
    const executed = (h.state.getTask('task-1')?.implementationPlan ?? []).map((step) => ({
      ...step,
      status: 'COMPLETED' as const,
      completedAt: new Date().toISOString(),
      modifiedFiles: ['file.ts'],
    }));
    await h.state.updateTask('task-1', { implementationPlan: executed, stepsCompleted: ['step-1'] });
    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
    await h.state.updateTask('task-1', { status: 'REVIEW' });

    const reopened = await h.state.reopenTask('task-1', 'needs rework');

    expect(reopened.planRevision).toBe(1);
    expect(reopened.implementationPlan[0].status).toBe('PENDING');
  });

  it('leaves the revision unchanged when reopen rewrites nothing', async () => {
    await boot();
    await submit();
    await h.state.updateTask('task-1', { status: 'REVIEW' });

    const reopened = await h.state.reopenTask('task-1', 'human reopen');

    expect(reopened.planRevision).toBe(1);
  });

  it('increments once for an amend_plan_step write', async () => {
    await boot();
    await submit();
    await h.state.updateTask('task-1', { status: 'WORKING' });

    await amendPlanStepTool(h.state).handler({
      taskId: 'task-1',
      stepId: 'step-1',
      description: 'Amended instructions',
      reason: 'clarify the seam',
      workerId: 'architect-test',
    }, h.state);

    expect(h.state.getTask('task-1')?.planRevision).toBe(2);
    expect(persistedTask().planRevision).toBe(2);
  });

  it('increments once for a definitionOfDone-only write', async () => {
    await boot();
    await submit();

    await h.state.updateTask('task-1', { definitionOfDone: ['A brand new DoD item'] });

    expect(h.state.getTask('task-1')?.planRevision).toBe(2);
  });

  it('increments once for a steps-only write', async () => {
    await boot();
    await submit();
    const rewritten = (h.state.getTask('task-1')?.implementationPlan ?? []).map((step) => ({
      ...step,
      description: 'Rewritten instructions',
    }));

    await h.state.updateTask('task-1', { implementationPlan: rewritten });

    expect(h.state.getTask('task-1')?.planRevision).toBe(2);
  });

  it('increments exactly once when steps and definitionOfDone change in one write', async () => {
    await boot();
    await submit();
    const rewritten = (h.state.getTask('task-1')?.implementationPlan ?? []).map((step) => ({
      ...step,
      description: 'Rewritten again',
    }));

    await h.state.updateTask('task-1', {
      implementationPlan: rewritten,
      definitionOfDone: ['Also changed'],
    });

    expect(h.state.getTask('task-1')?.planRevision).toBe(2);
  });

  it('does not increment when the sanitized surface is unchanged', async () => {
    await boot();
    await submit();
    const current = h.state.getTask('task-1');

    await h.state.updateTask('task-1', {
      implementationPlan: current?.implementationPlan,
      definitionOfDone: current?.definitionOfDone,
    });

    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
  });

  it('does not increment when only object key order differs', async () => {
    await boot();
    await submit();
    const reordered = (h.state.getTask('task-1')?.implementationPlan ?? []).map((step) => ({
      affectedFiles: step.affectedFiles,
      status: step.status,
      description: step.description,
      stepId: step.stepId,
    }));

    await h.state.updateTask('task-1', { implementationPlan: reordered });

    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
  });

  it('does not increment for comment-only or status-only writes', async () => {
    await boot();
    await submit();

    await h.state.updateTask('task-1', {
      comments: [{ id: 'comment-1', author: 'human', content: 'noted', timestamp: new Date().toISOString() }],
    });
    await h.state.updateTask('task-1', { status: 'PLANNING' });

    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
  });

  it('does not increment when the plan and DoD keys are omitted or undefined', async () => {
    await boot();
    await submit();

    await h.state.updateTask('task-1', { description: 'metadata only' });
    await h.state.updateTask('task-1', { implementationPlan: undefined, definitionOfDone: undefined });

    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
  });

  it('ignores a caller-supplied stamp instead of forging or resetting the revision', async () => {
    await boot();
    await submit();

    await h.state.updateTask('task-1', { planRevision: 99 });
    expect(h.state.getTask('task-1')?.planRevision).toBe(1);

    await h.state.updateTask('task-1', { planRevision: 0, definitionOfDone: ['Forced change'] });
    expect(h.state.getTask('task-1')?.planRevision).toBe(2);
  });

  it.each([
    ['null', null],
    ['a string', 'nope'],
    ['a negative number', -1],
    ['a fraction', 0.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 2],
  ])('refuses a stored revision that is %s with INVALID_INPUT', async (_label, stored) => {
    await boot();
    injectStoredRevision(stored);
    const before = persistedBytes();

    const error = await captureError(submit());

    expect(error).toBeInstanceOf(MoeError);
    expect((error as MoeError).codeName).toBe('INVALID_INPUT');
    expect((error as MoeError).code).toBe(MoeErrorCode.INVALID_INPUT);
    expect((error as MoeError).message).toContain('planRevision');
    expect(persistedBytes()).toBe(before);
  });

  it('refuses a malformed stamp that was loaded from disk', async () => {
    await boot({ tasks: [{ status: 'PLANNING', planRevision: 'nope' as unknown as number }] });

    const error = await captureError(submit());

    expect((error as MoeError).codeName).toBe('INVALID_INPUT');
    expect(persistedTask().planRevision).toBe('nope' as unknown as number);
  });

  it('refuses a required bump at MAX_SAFE_INTEGER with PLAN_REVISION_EXHAUSTED', async () => {
    await boot();
    injectStoredRevision(Number.MAX_SAFE_INTEGER);
    const before = persistedBytes();
    const { events, stop } = recordTaskEvents();

    const error = await captureError(submit());
    stop();

    expect(error).toBeInstanceOf(MoeError);
    expect((error as MoeError).codeName).toBe('PLAN_REVISION_EXHAUSTED');
    expect((error as MoeError).code).toBe(MoeErrorCode.STATE_CONFLICT);
    expect(persistedBytes()).toBe(before);
    expect(events).toHaveLength(0);
    expect(h.state.getTask('task-1')?.status).toBe('PLANNING');
  });

  it('allows a metadata-only write at MAX_SAFE_INTEGER', async () => {
    await boot();
    injectStoredRevision(Number.MAX_SAFE_INTEGER);

    await h.state.updateTask('task-1', { description: 'metadata only' });

    expect(h.state.getTask('task-1')?.planRevision).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('allows the last available increment', async () => {
    await boot();
    injectStoredRevision(Number.MAX_SAFE_INTEGER - 1);

    const result = await submit();

    expect(result.planRevision).toBe(Number.MAX_SAFE_INTEGER);
    expect(persistedTask().planRevision).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('leaves revision, bytes and publication untouched when validation refuses the plan', async () => {
    await boot();
    await submit();
    await backToPlanning();
    const before = persistedBytes();
    const cached = h.state.getTask('task-1');
    const { events, stop } = recordTaskEvents();

    await expect(submit('task-1', [])).rejects.toThrow('plan cannot be empty');
    stop();

    expect(persistedBytes()).toBe(before);
    expect(h.state.getTask('task-1')).toBe(cached);
    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
    expect(events).toHaveLength(0);
  });

  it('does not advance the revision when the primary task write fails on submission', async () => {
    await boot();
    const before = persistedBytes();
    const { events, stop } = recordTaskEvents();
    const writeSpy = vi
      .spyOn(h.state, 'writeEntity')
      .mockRejectedValueOnce(new Error('simulated task write failure'));

    await expect(submit()).rejects.toThrow('simulated task write failure');
    stop();

    expect(h.state.getTask('task-1')?.planRevision).toBeUndefined();
    expect(persistedBytes()).toBe(before);
    expect(h.state.getTask('task-1')?.status).toBe('PLANNING');
    expect(events).toHaveLength(0);

    writeSpy.mockRestore();
    const retry = await submit();
    expect(retry.planRevision).toBe(1);
  });

  it('does not advance the revision when the primary task write fails on an in-place change', async () => {
    await boot();
    await submit();
    const writeSpy = vi
      .spyOn(h.state, 'writeEntity')
      .mockRejectedValueOnce(new Error('simulated task write failure'));

    await expect(h.state.updateTask('task-1', { definitionOfDone: ['Changed once'] }))
      .rejects.toThrow('simulated task write failure');
    expect(h.state.getTask('task-1')?.planRevision).toBe(1);
    expect(h.state.getTask('task-1')?.definitionOfDone).toEqual(['Tests pass', 'Code reviewed']);

    writeSpy.mockRestore();
    const retried = await h.state.updateTask('task-1', { definitionOfDone: ['Changed once'] });
    expect(retried.planRevision).toBe(2);
  });

  it('gives queued surface changes successive revisions', async () => {
    await boot();
    await submit();

    const results = await Promise.all([
      h.state.runExclusive(() => h.state.updateTask('task-1', { definitionOfDone: ['Queued A'] })),
      h.state.runExclusive(() => h.state.updateTask('task-1', { definitionOfDone: ['Queued B'] })),
    ]);

    expect(results.map((task) => task.planRevision).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([2, 3]);
    expect(h.state.getTask('task-1')?.planRevision).toBe(3);
  });
});

// ---- rail refusal as it crosses the MCP wire ----
import { McpAdapter, type JsonRpcResponse } from '../server/McpAdapter.js';

describe('rail refusal on the MCP wire', () => {
  const h = new ToolTestHarness();
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  beforeEach(async () => {
    h.init();
    h.setupMoeFolder({
      globalRails: {
        techStack: [], forbiddenPatterns: ['rm -rf'], requiredPatterns: ['error handling'],
        formatting: '', testing: '', customRules: []
      }
    });
    h.createEpic();
    h.createTask({ status: 'PLANNING' });
    await h.state.load();
  });
  afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

  it.each([
    ['forbidden in a step', { steps: [{ description: 'error handling, then rm -rf build' }] }, 'Forbidden pattern: rm -rf'],
    ['required missing', { steps: [{ description: 'Step 1' }] }, 'Required pattern missing: error handling'],
    ['forbidden only in contract', { steps: [{ description: 'error handling' }], executionContract: { invariants: ['rm -rf build'] } }, 'Forbidden pattern: rm -rf'],
  ])('%s', async (_name, args, violation) => {
    const file = path.join(h.moePath, 'tasks', 'task-1.json');
    const before = fs.readFileSync(file, 'utf8');
    const prefix = `[CONSTRAINT_VIOLATION] Rail violation: ${JSON.stringify(violation)}. Default action: `;

    const response = await new McpAdapter(h.state).handle({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'moe.submit_plan', arguments: { taskId: 'task-1', ...args } }
    }) as JsonRpcResponse;

    expect(response.result).toBeUndefined();
    expect(response.id).toBe(1);
    expect(response.error).toStrictEqual({
      code: -32003,
      message: expect.stringMatching(new RegExp('^' + escapeRe(prefix))),
      data: { tool: 'moe.submit_plan', codeName: 'CONSTRAINT_VIOLATION' }
    });
    expect(response.error?.message).toContain('moe.propose_rail');
    expect(response.error?.message).toContain('taskId: "task-1"');
    // Only a GLOBAL MODIFY_RAIL or REMOVE_RAIL of the quoted entry can lift a rail
    // refusal (task-dd1e00f8): the plan check reads no EPIC, TASK or customRules rail.
    const entry = violation.slice(violation.indexOf(': ') + 2);
    expect(response.error?.message).toContain(
      `moe.propose_rail { proposalType: "MODIFY_RAIL" | "REMOVE_RAIL", targetScope: "GLOBAL", taskId: "task-1", currentValue: ${JSON.stringify(entry)}, `
    );
    expect(response.error?.message).not.toMatch(/EPIC|TASK|ADD_RAIL/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(h.state.getTask('task-1')?.status).toBe('PLANNING');
    expect(h.state.getTask('task-1')?.implementationPlan).toEqual([]);
  });

  it('get_context names the required patterns up front, so a first plan that follows it passes the rail', async () => {
    const ctx = await getContextTool(h.state).handler(
      { taskId: 'task-1', workerId: 'architect-1' }, h.state
    ) as { nextAction: { tool: string; reason: string } };
    expect(ctx.nextAction.tool).toBe('moe.submit_plan');
    expect(ctx.nextAction.reason).toBe(
      'Plan this task and submit for approval. Each global required pattern must appear in the step text (case-insensitive substring), once in the whole plan, not once per step: "error handling".'
    );

    const quoted = [...ctx.nextAction.reason.matchAll(/"([^"]+)"/g)].map(m => m[1]);
    await submitPlanTool(h.state).handler(
      { taskId: 'task-1', steps: [{ description: `Add the parser with ${quoted.join(' and ')}` }] }, h.state
    );
    expect(h.state.getTask('task-1')?.status).toBe('AWAITING_APPROVAL');
  });

  it('leaves the PLANNING hint unchanged when the project has no required patterns', async () => {
    const rails = h.state.project!.globalRails;
    rails.requiredPatterns = [];
    const ctx = await getContextTool(h.state).handler(
      { taskId: 'task-1', workerId: 'architect-1' }, h.state
    ) as { nextAction: { reason: string } };
    expect(ctx.nextAction.reason).toBe('Plan this task and submit for approval.');
  });
});
