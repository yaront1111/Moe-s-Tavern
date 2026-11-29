import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { StateManager } from '../state/StateManager.js';
import { completeStepTool } from './completeStep.js';
import { startStepTool } from './startStep.js';
import { MoeError, MoeErrorCode } from '../util/errors.js';
import type { Task, Epic, Project, ChatMessage } from '../types/schema.js';
import { MAX_STEP_NOTE_CHARS } from '../util/planSize.js';

describe('moe.complete_step ownership + stepsCompleted tracking', () => {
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
  }

  function writeEpic(): Epic {
    const epic: Epic = {
      id: 'epic-1', projectId: 'proj-test', title: '', description: '', architectureNotes: '',
      epicRails: [], status: 'ACTIVE', order: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'epics', 'epic-1.json'), JSON.stringify(epic, null, 2));
    return epic;
  }

  function writeTask(overrides: Partial<Task> = {}): Task {
    const now = new Date().toISOString();
    const task: Task = {
      id: 'task-1', epicId: 'epic-1', title: 't', description: '',
      definitionOfDone: [], taskRails: [],
      implementationPlan: [
        { stepId: 'step-1', description: 'first', status: 'IN_PROGRESS', affectedFiles: [] },
        { stepId: 'step-2', description: 'second', status: 'PENDING', affectedFiles: [] },
      ],
      status: 'WORKING', assignedWorkerId: 'worker-a', branch: null, prLink: null,
      contextFetchedBy: ['worker-a'],
      reopenCount: 0, reopenReason: null, createdBy: 'HUMAN', parentTaskId: null,
      priority: 'MEDIUM', order: 1, comments: [],
      createdAt: now, updatedAt: now,
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'tasks', 'task-1.json'), JSON.stringify(task, null, 2));
    return task;
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-complete-step-'));
    moePath = path.join(testDir, '.moe');
    state = new StateManager({ projectPath: testDir });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('rejects when a different worker attempts to complete', async () => {
    setupMoe();
    writeEpic();
    writeTask();
    await state.load();
    const tool = completeStepTool(state);
    try {
      await tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-b' }, state);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MoeError);
      expect((err as MoeError).code).toBe(MoeErrorCode.NOT_ALLOWED);
    }
  });

  it('refuses a note longer than the sanitizer bound instead of storing it clipped', async () => {
    setupMoe();
    writeEpic();
    writeTask();
    await state.load();
    const tool = completeStepTool(state);
    // Before the caps were unified, a long note was accepted here and sliced
    // to 5000 chars by sanitizeImplementationPlan on the write: the worker's
    // hand-forward text was lost mid-sentence without any error.
    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a', note: 'n'.repeat(MAX_STEP_NOTE_CHARS + 1) }, state)
    ).rejects.toThrow(/too long/);
    expect(state.getTask('task-1')?.implementationPlan[0]?.status).toBe('IN_PROGRESS');

    const note = 'n'.repeat(MAX_STEP_NOTE_CHARS);
    await tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a', note }, state);
    expect(state.getTask('task-1')?.implementationPlan[0]?.note).toBe(note);
  });

  it('appends stepId to stepsCompleted on success', async () => {
    setupMoe();
    writeEpic();
    writeTask();
    await state.load();
    const tool = completeStepTool(state);
    await tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state);
    expect(state.getTask('task-1')?.stepsCompleted).toEqual(['step-1']);
  });

  it('rejects direct completion of a PENDING step', async () => {
    setupMoe();
    writeEpic();
    writeTask({
      implementationPlan: [
        { stepId: 'step-1', description: 'first', status: 'PENDING', affectedFiles: [] },
      ],
      contextFetchedBy: ['worker-a'],
    });
    await state.load();
    const tool = completeStepTool(state);

    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state)
    ).rejects.toMatchObject({
      code: MoeErrorCode.INVALID_STATE,
      context: { entity: 'Step', currentState: 'PENDING', expectedState: 'IN_PROGRESS' },
    });
    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state)
    ).rejects.toThrow('moe.start_step');
  });

  it('requires claimed workers to fetch context before completing a started step', async () => {
    setupMoe();
    writeEpic();
    writeTask({ contextFetchedBy: [] });
    await state.load();
    const tool = completeStepTool(state);

    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state)
    ).rejects.toMatchObject({
      code: MoeErrorCode.NOT_ALLOWED,
    });
    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state)
    ).rejects.toThrow('before moe.complete_step');
  });

  it('completes after start_step and preserves lifecycle metadata', async () => {
    setupMoe();
    writeEpic();
    writeTask({
      implementationPlan: [
        { stepId: 'step-1', description: 'first', status: 'PENDING', affectedFiles: [] },
      ],
      contextFetchedBy: ['worker-a'],
    });
    await state.load();

    await startStepTool(state).handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state);
    const startedTask = state.getTask('task-1')!;
    const startedAt = startedTask.implementationPlan[0].startedAt;
    expect(startedTask.workStartedAt).toBeDefined();
    expect(startedAt).toBeDefined();

    await completeStepTool(state).handler({
      taskId: 'task-1',
      stepId: 'step-1',
      workerId: 'worker-a',
      modifiedFiles: ['src/foo.ts'],
      note: 'completed after start',
    }, state);

    const completedTask = state.getTask('task-1')!;
    const completedStep = completedTask.implementationPlan[0];
    expect(completedStep.status).toBe('COMPLETED');
    expect(completedStep.startedAt).toBe(startedAt);
    expect(completedStep.completedAt).toBeDefined();
    expect(completedStep.modifiedFiles).toEqual(['src/foo.ts']);
    expect(completedStep.note).toBe('completed after start');
    expect(completedTask.stepsCompleted).toEqual(['step-1']);
  });

  it('preserves completion order across multiple steps', async () => {
    setupMoe();
    writeEpic();
    writeTask();
    await state.load();
    const tool = completeStepTool(state);
    await tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state);

    // Set step-2 to IN_PROGRESS so it can be completed
    const t = state.getTask('task-1')!;
    const plan = t.implementationPlan.map(s => s.stepId === 'step-2' ? { ...s, status: 'IN_PROGRESS' as const } : s);
    await state.updateTask('task-1', { implementationPlan: plan });

    await tool.handler({ taskId: 'task-1', stepId: 'step-2', workerId: 'worker-a' }, state);
    expect(state.getTask('task-1')?.stepsCompleted).toEqual(['step-1', 'step-2']);
  });

  it('de-dupes when stepId is already in stepsCompleted', async () => {
    setupMoe();
    writeEpic();
    writeTask({ stepsCompleted: ['step-1'] });
    await state.load();
    const tool = completeStepTool(state);
    await tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-a' }, state);
    expect(state.getTask('task-1')?.stepsCompleted).toEqual(['step-1']);
  });

  describe('amended steps (moe.amend_plan_step)', () => {
    const AMENDMENT = {
      amendmentId: 'amend-1',
      description: 'AMENDED: do X instead',
      reason: 'the API changed',
      amendedBy: 'architect-1',
      amendedAt: '2026-07-31T10:00:00.000Z',
    };

    async function complete(stepId = 'step-1'): Promise<Record<string, unknown>> {
      await state.load();
      return await completeStepTool(state).handler(
        { taskId: 'task-1', stepId, workerId: 'worker-a' },
        state
      ) as Record<string, unknown>;
    }

    it('echoes the amended description and names the amendment', async () => {
      setupMoe();
      writeEpic();
      writeTask({
        implementationPlan: [
          {
            stepId: 'step-1', description: 'first', status: 'IN_PROGRESS', affectedFiles: [],
            amendments: [AMENDMENT], activeAmendmentId: 'amend-1',
          },
        ],
      });

      const result = await complete();

      expect(result.effectiveDescription).toBe('AMENDED: do X instead');
      expect(result.amended).toEqual({
        amendmentId: 'amend-1',
        reason: 'the API changed',
        amendedBy: 'architect-1',
        amendedAt: '2026-07-31T10:00:00.000Z',
      });
    });

    it('leaves the unamended response shape unchanged', async () => {
      setupMoe();
      writeEpic();
      writeTask();

      const result = await complete();

      expect(result.effectiveDescription).toBe('first');
      // Absent, not false/null — existing consumers must see no new key.
      expect('amended' in result).toBe(false);
      expect(result.nextStep).toEqual({ stepId: 'step-2', description: 'second' });
    });

    it('points the worker at the amended text of the NEXT step', async () => {
      setupMoe();
      writeEpic();
      writeTask({
        implementationPlan: [
          { stepId: 'step-1', description: 'first', status: 'IN_PROGRESS', affectedFiles: [] },
          {
            stepId: 'step-2', description: 'second', status: 'PENDING', affectedFiles: [],
            amendments: [AMENDMENT], activeAmendmentId: 'amend-1',
          },
        ],
      });

      const result = await complete();

      expect(result.nextStep).toEqual({ stepId: 'step-2', description: 'AMENDED: do X instead' });
      expect((result.nextAction as { reason: string }).reason).toContain('AMENDED: do X instead');
    });

    it('degrades a dangling activeAmendmentId to the original description', async () => {
      setupMoe();
      writeEpic();
      writeTask({
        implementationPlan: [
          {
            stepId: 'step-1', description: 'first', status: 'IN_PROGRESS', affectedFiles: [],
            amendments: [AMENDMENT], activeAmendmentId: 'amend-99',
          },
        ],
      });

      const result = await complete();

      expect(result.effectiveDescription).toBe('first');
      expect('amended' in result).toBe(false);
    });
  });
});

// ---- migrated from tools.test.ts ----
import { ToolTestHarness } from './toolTestHarness.js';
import { chatReadTool } from './chatRead.js';
import { vi } from 'vitest';

describe('moe.complete_step', () => {
  const h = new ToolTestHarness();
  beforeEach(() => h.init());
  afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

  beforeEach(async () => {
    h.setupMoeFolder();
    h.createEpic();
    h.createTask({
      status: 'WORKING',
      implementationPlan: [
        { stepId: 'step-1', description: 'First', status: 'IN_PROGRESS', affectedFiles: [] },
        { stepId: 'step-2', description: 'Second', status: 'PENDING', affectedFiles: [] },
      ],
    });
    await h.state.load();
  });

  it('marks step as COMPLETED and returns progress', async () => {
    const tool = completeStepTool(h.state);
    const result = await tool.handler({ taskId: 'task-1', stepId: 'step-1' }, h.state) as {
      success: boolean;
      progress: { completed: number; total: number; percentage: number };
      nextStep: { stepId: string } | null;
    };

    expect(result.success).toBe(true);
    expect(result.progress.completed).toBe(1);
    expect(result.progress.total).toBe(2);
    expect(result.progress.percentage).toBe(50);
    expect(result.nextStep?.stepId).toBe('step-2');
  });

  it('rejects completing a PENDING step before start_step', async () => {
    const tool = completeStepTool(h.state);

    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-2' }, h.state)
    ).rejects.toMatchObject({
      code: MoeErrorCode.INVALID_STATE,
      context: { entity: 'Step', currentState: 'PENDING', expectedState: 'IN_PROGRESS' },
    });
    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-2' }, h.state)
    ).rejects.toThrow('moe.start_step');

    expect(h.state.getTask('task-1')?.implementationPlan[1].status).toBe('PENDING');
    expect(h.state.getTask('task-1')?.stepsCompleted).toBeUndefined();
  });

  it('requires claimed workers to fetch context before complete_step', async () => {
    await h.state.updateTask('task-1', { assignedWorkerId: 'worker-step', contextFetchedBy: [] });
    const tool = completeStepTool(h.state);

    await expect(
      tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-step' }, h.state)
    ).rejects.toThrow('before moe.complete_step');
  });

  it('returns null nextStep when all steps done', async () => {
    await h.state.updateTask('task-1', {
      implementationPlan: [
        { stepId: 'step-1', description: 'First', status: 'IN_PROGRESS', affectedFiles: [] },
      ],
    });
    const tool = completeStepTool(h.state);
    const result = await tool.handler({ taskId: 'task-1', stepId: 'step-1' }, h.state) as { nextStep: null };
    expect(result.nextStep).toBeNull();
  });

  it('stores note and modifiedFiles on the step', async () => {
    const tool = completeStepTool(h.state);
    await tool.handler({
      taskId: 'task-1',
      stepId: 'step-1',
      note: 'Used workaround for edge case',
      modifiedFiles: ['src/foo.ts', 'src/bar.ts'],
    }, h.state);

    const task = h.state.getTask('task-1');
    const step = task?.implementationPlan.find(s => s.stepId === 'step-1');
    expect(step?.note).toBe('Used workaround for edge case');
    expect(step?.modifiedFiles).toEqual(['src/foo.ts', 'src/bar.ts']);
  });

  it('does not set note or modifiedFiles when not provided', async () => {
    const tool = completeStepTool(h.state);
    await tool.handler({ taskId: 'task-1', stepId: 'step-1' }, h.state);

    const task = h.state.getTask('task-1');
    const step = task?.implementationPlan.find(s => s.stepId === 'step-1');
    expect(step?.note).toBeUndefined();
    expect(step?.modifiedFiles).toBeUndefined();
  });

  it('refreshes worker lastActivityAt when completing a step', async () => {
    await h.state.updateTask('task-1', { assignedWorkerId: 'worker-step', contextFetchedBy: ['worker-step'] });
    await h.state.createWorker({
      id: 'worker-step',
      type: 'CLAUDE',
      projectId: 'proj-test',
      epicId: 'epic-1',
      currentTaskId: 'task-1',
      status: 'CODING',
    });
    const before = h.state.getWorker('worker-step')!.lastActivityAt;
    await new Promise((resolve) => setTimeout(resolve, 10));

    const tool = completeStepTool(h.state);
    await tool.handler({ taskId: 'task-1', stepId: 'step-1', workerId: 'worker-step' }, h.state);

    const worker = h.state.getWorker('worker-step')!;
    expect(new Date(worker.lastActivityAt).getTime()).toBeGreaterThan(new Date(before).getTime());
    expect(worker.status).toBe('CODING');
    expect(worker.currentTaskId).toBe('task-1');
  });

  it('warns MODIFIED-FILES-OMITTED when the step reports no modifiedFiles', async () => {
    const tool = completeStepTool(h.state);
    const omitted = await tool.handler({ taskId: 'task-1', stepId: 'step-1' }, h.state) as { success: boolean; warning?: string };
    expect(omitted.success).toBe(true);
    expect(omitted.warning).toContain('MODIFIED-FILES-OMITTED: step step-1');
    expect(omitted.warning).toContain('moe.declare_files');
    // Still completed — warn-only.
    expect(h.state.getTask('task-1')!.implementationPlan.find((s) => s.stepId === 'step-1')?.status).toBe('COMPLETED');
  });

  it('warns neither for an explicit empty modifiedFiles nor when paths are given', async () => {
    const tool = completeStepTool(h.state);
    // [] reports that the step changed no project path: nothing falls back, so nothing to warn about.
    const empty = await tool.handler({ taskId: 'task-1', stepId: 'step-1', modifiedFiles: [] }, h.state) as { warning?: string };
    expect(empty.warning).toBeUndefined();

    await h.state.updateTask('task-1', {
      implementationPlan: [
        { stepId: 'step-1', description: 'first', status: 'COMPLETED', affectedFiles: [] },
        { stepId: 'step-2', description: 'second', status: 'IN_PROGRESS', affectedFiles: [] },
      ],
    });
    const reported = await tool.handler({ taskId: 'task-1', stepId: 'step-2', modifiedFiles: ['src/x.ts'] }, h.state) as { warning?: string };
    expect(reported.warning).toBeUndefined();
  });

  // A supplied workerId on an unassigned row is refused before anything is recorded.
  // The old guards no-oped here, so the step completed and touchWorker stamped the
  // caller CODING with a currentTaskId for a row it never claimed.
  it('refuses a worker that never claimed the unassigned row and records nothing', async () => {
    await h.state.updateTask('task-1', { contextFetchedBy: ['worker-x'] });
    await h.state.createWorker({
      id: 'worker-x',
      type: 'CLAUDE',
      projectId: 'proj-test',
      epicId: 'epic-1',
      currentTaskId: null,
      status: 'IDLE',
    });

    const call = completeStepTool(h.state).handler(
      { taskId: 'task-1', stepId: 'step-1', workerId: 'worker-x', modifiedFiles: ['src/x.ts'], note: 'n' },
      h.state
    );
    await expect(call).rejects.toMatchObject({
      code: MoeErrorCode.STATE_CONFLICT,
      codeName: 'TASK_NOT_CLAIMED',
      context: {
        retryable: true,
        nextAction: {
          tool: 'moe.claim_next_task',
          args: { taskId: 'task-1', statuses: ['WORKING'], workerId: 'worker-x' },
        },
      },
    });

    const task = h.state.getTask('task-1')!;
    const step = task.implementationPlan.find((s) => s.stepId === 'step-1');
    expect(step?.status).toBe('IN_PROGRESS');
    expect(step?.completedAt).toBeUndefined();
    expect(step?.modifiedFiles).toBeUndefined();
    expect(step?.note).toBeUndefined();
    expect(task.stepsCompleted).toBeUndefined();
    expect(task.metrics?.executedStepCount).toBeUndefined();
    const worker = h.state.getWorker('worker-x')!;
    expect(worker.status).toBe('IDLE');
    expect(worker.currentTaskId).toBeNull();
  });
});

// The "Step N completed" notice echoes plan text an agent wrote. A tag that text
// spells (all-hands, a role group, a worker id) must not be read as the daemon
// addressing those seats: msg-ee54f9ed woke four idle seats that way. Every tag
// is built at runtime so this source never spells one in prose.
describe('moe.complete_step chat notice', () => {
  const h = new ToolTestHarness();
  const at = String.fromCharCode(64);
  // Group tokens only address at the start of a line, so the description has
  // both a mid-prose spelling and an addressing-position one, plus a quoted one.
  const description = [
    `Fixture prose: the sender tags itself, ${at}all and its role group ${at}workers, then ${at}worker-busy.`,
    `${at}all ${at}workers ${at}worker-busy opening a line`,
    `quoted \`${at}qa\` stays quoted`,
  ].join('\n');
  let general: string;
  let workersChannel: string;
  let events: Array<{ message: ChatMessage; routingTargets: string[] }>;
  let unsubscribe: () => void;

  beforeEach(async () => {
    h.init();
    h.setupMoeFolder();
    h.createEpic();
    h.createTask({
      status: 'WORKING',
      implementationPlan: [
        { stepId: 'step-1', description, status: 'IN_PROGRESS', affectedFiles: [] },
        { stepId: 'step-2', description: 'Second', status: 'PENDING', affectedFiles: [] },
      ],
    });
    h.createWorker({ id: 'worker-busy', status: 'CODING' });
    h.createWorker({ id: 'worker-idle', status: 'IDLE' });
    await h.state.load();
    general = h.state.getChannels().find((channel) => channel.name === 'general')!.id;
    workersChannel = h.state.getChannels().find((channel) => channel.name === 'workers')!.id;
    events = [];
    unsubscribe = h.state.subscribe((event) => {
      if (event.type === 'MESSAGE_CREATED') {
        events.push({ message: event.payload, routingTargets: event.routingTargets ?? [] });
      }
    });
  });
  afterEach(() => { unsubscribe(); vi.restoreAllMocks(); h.cleanup(); });

  it('the Step N completed notice echoes the text but addresses no seat', async () => {
    await completeStepTool(h.state).handler({ taskId: 'task-1', stepId: 'step-1' }, h.state);

    const expected = `task-1: Step 1 completed: ${description}`;
    const notices = events.filter((e) => e.message.content.startsWith('task-1: Step 1 completed: '));
    // Exactly one line, readable: stored verbatim, nothing escaped or wrapped.
    expect(notices).toHaveLength(1);
    expect(notices[0].message.content).toBe(expected);
    expect(notices[0].message.channel).toBe(general);
    // It pages nobody.
    expect(notices[0].routingTargets).toEqual([]);
    const stored = (await h.state.getMessages(general)).find((m) => m.content === expected);
    expect(stored?.mentions).toEqual([]);
    expect(h.state.getUnreadSummary('worker-busy')?.channels?.[general] ?? 0).toBe(0);
    // And the line is feed: agent reads do not return it.
    const read = await chatReadTool(h.state).handler({ workerId: 'worker-busy', channel: general }, h.state) as {
      messages: ChatMessage[];
    };
    expect(read.messages.map((m) => m.content)).not.toContain(expected);
  });

  it('a system post without the option still routes its tags exactly as before', async () => {
    const content = `${at}worker-busy please check`;
    await h.state.postSystemMessage('task-1', content);

    const posted = events.find((e) => e.message.content === `task-1: ${content}`);
    expect(posted?.message.mentions).toEqual(['worker-busy']);
    expect(posted?.routingTargets).toEqual(['worker-busy']);
  });

  it('the option routes to no seat in a role channel too', async () => {
    const content = `${at}all ${at}worker-busy x`;
    // Control: without the option this addresses the busy seat.
    const addressed = await h.state.sendMessage({ channel: workersChannel, sender: 'system', content });
    expect(addressed.message.mentions).toEqual(['all', 'worker-busy']);
    expect(addressed.routingTargets).toContain('worker-busy');

    // Without the skip a mention-less system line in a role channel would still
    // broadcast to busy seats, so clearing only the recorded mentions is not enough.
    const result = await h.state.sendMessage({
      channel: workersChannel, sender: 'system', content, parseMentions: false,
    });
    expect(result.routingTargets).toEqual([]);
    expect(result.message.mentions).toEqual([]);
    expect(result.message.content).toBe(content);
    expect(events.filter((e) => e.message.id === result.message.id)[0].routingTargets).toEqual([]);
  });
});

