import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { startStepTool } from './startStep.js';
import { completeStepTool } from './completeStep.js';
import { completeTaskTool } from './completeTask.js';
import { getContextTool } from './getContext.js';
import { amendPlanStepTool } from './amendPlanStep.js';
import { claimNextTaskTool } from './claimNextTask.js';
import { deregisterWorkerTool } from './deregisterWorker.js';
import { finalizeAttemptTool } from './finalizeAttempt.js';
import { qaRejectTool } from './qaReject.js';
import { releaseTaskTool } from './releaseTask.js';
import { submitPlanTool } from './submitPlan.js';
import { ToolTestHarness } from './toolTestHarness.js';
import * as readiness from '../delivery/readinessHolder.js';
import { getAttempt, listAttempts, openAttempt, setAttemptPhase } from '../state/attemptStore.js';
import { MoeErrorCode, type MoeError } from '../util/errors.js';
import { resetPlanStepsToPending } from '../util/reopen.js';
import type { ExecutionAttempt, ExecutionProfile, ImplementationStep, Task } from '../types/schema.js';

const STRICT = { version: 2, profile: 'verified-local', planRevision: 3, deliveryPolicy: 'local-branch' } as const;
const LEGACY = { ...STRICT, profile: 'legacy', deliveryPolicy: 'legacy' } as const;
const SB = 'worker-b@2026-10-26T00:00:00Z';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NONE = { attemptId: undefined, generation: undefined, sessionId: undefined };
const step = (stepId: string, status: ImplementationStep['status'] = 'PENDING') =>
  ({ stepId, description: `do ${stepId}`, status, affectedFiles: [] });
const ACTIVE = [step('step-1', 'IN_PROGRESS'), step('step-2')];
const DONE = [step('step-1', 'COMPLETED'), step('step-2', 'COMPLETED')];
type Over = Record<string, unknown>;

describe('completion authorization (CQ-F08)', () => {
  const h = new ToolTestHarness();
  let attempt: ExecutionAttempt;

  beforeEach(() => {
    vi.stubEnv('MOE_WORKER_ID', ''); vi.stubEnv('MOE_TASK_ID', '');
    h.init(); h.setupMoeFolder(); h.createEpic();
    h.createWorker({ id: 'worker-s', currentTaskId: 'task-1', status: 'CODING' });
  });

  afterEach(() => { h.state.clearEmitter(); vi.restoreAllMocks(); vi.unstubAllEnvs(); h.cleanup(); });

  const task = () => h.state.getTask('task-1')!;
  const open = () => openAttempt(h.state, { taskId: 'task-1', workerId: 'worker-s', runnerId: 'runner-s', workspace: h.testDir });
  const ids = () => ({ workerId: attempt.workerId, attemptId: attempt.id, generation: attempt.generation,
    sessionId: `${attempt.workerId}@2026-10-26T00:00:00Z` });
  const serve = () => {
    const { workerId, sessionId } = ids();
    return getContextTool(h.state).handler({ taskId: 'task-1', workerId, sessionId }, h.state);
  };
  /** A raw WORKING row with an open attempt; `served` also reads get_context, recording this session's receipt. */
  async function seed(over: Partial<Task> = {}, served = true): Promise<void> {
    h.createTask({
      status: 'WORKING', assignedWorkerId: 'worker-s', planRevision: 3, approvedPlanRevision: 3,
      contextFetchedBy: ['worker-s'], implementationPlan: ACTIVE, executionPolicySnapshot: STRICT, ...over,
    } as Partial<Task>);
    await h.state.load();
    attempt = await open();
    if (served) await serve();
  }
  /** Close the current attempt, open and serve the next generation; returns the superseded one. */
  async function reopen(): Promise<ExecutionAttempt> {
    const old = attempt;
    await setAttemptPhase(h.state, old.id, 'closed');
    attempt = await open();
    await serve();
    return old;
  }
  /** Hand-edit a stored record, then reload: what a corrupted or out-of-band write leaves behind. */
  async function rawEdit(dir: string, id: string, patch: Over): Promise<void> {
    const file = path.join(h.moePath, dir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch }));
    await h.state.load();
  }
  const tools = {
    start: (over: Over = {}) => startStepTool(h.state).handler({ taskId: 'task-1', stepId: 'step-1', ...ids(), ...over }, h.state),
    step: (over: Over = {}) => completeStepTool(h.state).handler(
      { taskId: 'task-1', stepId: 'step-1', modifiedFiles: ['a.ts'], ...ids(), ...over }, h.state),
    task: (over: Over = {}) => completeTaskTool(h.state).handler(
      { taskId: 'task-1', verification: { command: 'npm test', exitCode: 0 }, ...ids(), ...over }, h.state),
  };
  /** Complete both steps through the real tools. */
  async function finish(over: Over = {}): Promise<void> {
    await tools.step(over);
    await tools.start({ stepId: 'step-2', ...over });
    await tools.step({ stepId: 'step-2', ...over });
  }
  const evidence = (id = attempt.id) => getAttempt(h.state, id)?.stepCompletions;
  const bytes = () => Object.fromEntries(['tasks', 'attempts', 'workers'].flatMap((dir) => {
    const full = path.join(h.moePath, dir);
    return fs.existsSync(full) ? fs.readdirSync(full).map((f) => [`${dir}/${f}`, fs.readFileSync(path.join(full, f), 'utf8')]) : [];
  }));
  /** Refused with codeName before ANY write: no state write call, no #governors post, identical bytes. */
  async function refused(tool: 'step' | 'task', over: Over, codeName: string): Promise<MoeError> {
    const before = bytes();
    const spies = (['updateTask', 'touchWorker', 'writeEntity', 'postToRoleChannel'] as const).map((m) => vi.spyOn(h.state, m));
    const err = await tools[tool](over).then(() => null, (e: MoeError) => e);
    expect(err).toMatchObject({ codeName });
    for (const spy of spies) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
    expect(bytes()).toEqual(before);
    return err as MoeError;
  }

  describe('DoD1: a mid-step amendment is not completed under the old authorization', () => {
    it('refuses complete_step once amend_plan_step moves the in-progress step past its approval', async () => {
      await seed({ implementationPlan: [step('step-1'), step('step-2')] });
      await tools.start();
      await amendPlanStepTool(h.state).handler(
        { taskId: 'task-1', stepId: 'step-1', description: 'AMENDED step one', reason: 'scope', workerId: 'architect-t' }, h.state);
      expect(task()).toMatchObject({ planRevision: 4, approvedPlanRevision: 3 });
      await refused('step', {}, 'PLAN_REVISION_NOT_APPROVED');
      await serve(); // a rev-4 receipt never substitutes for approval
      await refused('step', {}, 'PLAN_REVISION_NOT_APPROVED');
      expect(task().implementationPlan[0].status).toBe('IN_PROGRESS');
      expect(evidence()).toBeUndefined();
    });

    it('refuses complete_task after a definitionOfDone edit, before the attempt is finalized', async () => {
      await seed();
      await finish();
      await h.state.updateTask('task-1', { definitionOfDone: ['A changed contract'] });
      expect(task()).toMatchObject({ planRevision: 4, approvedPlanRevision: 3 });
      expect(task()).not.toHaveProperty('stepCompletionSources');
      await refused('task', {}, 'PLAN_REVISION_NOT_APPROVED');
      expect(getAttempt(h.state, attempt.id)?.phase).toBe('running');
    });
  });

  describe.each([['strict', STRICT], ['legacy', LEGACY]] as const)('DoD2 on a %s row', (_p, snapshot) => {
    it.each(['step', 'task'] as const)('refuses a superseded or a future attempt at complete_%s', async (tool) => {
      await seed({ executionPolicySnapshot: snapshot, implementationPlan: tool === 'task' ? DONE : ACTIVE });
      const old = await reopen();
      await refused(tool, { attemptId: old.id, generation: old.generation }, 'ATTEMPT_SUPERSEDED');
      await refused(tool, { generation: attempt.generation + 1 }, 'ATTEMPT_SUPERSEDED');
    });

    it.each([['step', '1'], ['step', 0], ['task', '1'], ['task', 0]] as const)(
      'refuses complete_%s with the malformed generation %j', async (tool, generation) => {
        await seed({ executionPolicySnapshot: snapshot, implementationPlan: tool === 'task' ? DONE : ACTIVE });
        await refused(tool, { generation }, 'INVALID_INPUT');
      });
  });

  describe.each(['step', 'task'] as const)('DoD2 strict identity at complete_%s', (tool) => {
    const plan = tool === 'task' ? DONE : ACTIVE;

    it('requires the full execution identity', async () => {
      await seed({ implementationPlan: plan });
      const err = await refused(tool, NONE, 'STEP_ENTRY_IDENTITY_REQUIRED');
      expect(err).toMatchObject({ code: MoeErrorCode.MISSING_REQUIRED });
      expect(err.context).toEqual({ taskId: 'task-1', missing: ['attemptId', 'generation', 'sessionId'] });
      expect(err.message).toContain(`moe.complete_${tool} on verified-local task task-1`);
    });

    it('refuses a finalizing attempt', async () => {
      await seed({ implementationPlan: plan });
      await setAttemptPhase(h.state, attempt.id, 'finalizing');
      await refused(tool, {}, 'ATTEMPT_NOT_RUNNING');
    });

    it("refuses another worker's attempt", async () => {
      await seed({ implementationPlan: plan, assignedWorkerId: 'worker-b', contextFetchedBy: ['worker-b'] }, false);
      await refused(tool, { workerId: 'worker-b', sessionId: SB }, 'ATTEMPT_NOT_RUNNING');
    });
  });

  describe('DoD3: evidence stays historical but is eligible only under the current binding', () => {
    it('records step evidence on the current attempt without moving the revision or reshaping the step', async () => {
      await seed();
      await expect(tools.step()).resolves.toMatchObject({ success: true, stepId: 'step-1' });
      expect(evidence()).toEqual([{ stepId: 'step-1', planRevision: 3, completedAt: expect.stringMatching(ISO) }]);
      evidence()!.length = 0; // readers get detached copies
      expect(evidence()).toHaveLength(1);
      expect(task()).toMatchObject({ planRevision: 3, approvedPlanRevision: 3 });
      expect(Object.keys(task().implementationPlan[0]).sort())
        .toEqual(['affectedFiles', 'completedAt', 'description', 'modifiedFiles', 'status', 'stepId']);
    });

    it('refuses complete_task at the readiness gate before any write, so a retry gets the same refusal', async () => {
      await seed();
      await finish();
      expect(evidence()?.map((e) => [e.stepId, e.planRevision])).toEqual([['step-1', 3], ['step-2', 3]]);
      await refused('task', {}, 'EXECUTION_PROFILE_NOT_READY');
      await refused('task', {}, 'EXECUTION_PROFILE_NOT_READY');
      expect(getAttempt(h.state, attempt.id)?.phase).toBe('running');
      expect(task()).toMatchObject({ status: 'WORKING', assignedWorkerId: 'worker-s' });
    });

    it("keeps a superseded attempt's evidence but refuses to count it", async () => {
      await seed();
      await finish();
      const old = await reopen();
      const kept = JSON.stringify(evidence(old.id));
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err).toMatchObject({ code: MoeErrorCode.STATE_CONFLICT });
      expect(err.context).toEqual(
        { taskId: 'task-1', attemptId: attempt.id, generation: 2, planRevision: 3, steps: ['step-1', 'step-2'] });
      expect(err.message).toContain('moe.request_replan');
      expect(evidence(old.id)).toHaveLength(2);
      expect(JSON.stringify(evidence(old.id))).toBe(kept);
      const done = { status: 'COMPLETED', completedAt: expect.stringMatching(ISO), modifiedFiles: ['a.ts'] };
      expect(task().implementationPlan).toMatchObject([done, done]);
    });

    it('refuses evidence recorded under an earlier approved revision', async () => {
      await seed();
      await finish();
      await rawEdit('tasks', 'task-1', { planRevision: 4, approvedPlanRevision: 4 });
      await serve();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toEqual(
        { taskId: 'task-1', attemptId: attempt.id, generation: 1, planRevision: 4, steps: ['step-1', 'step-2'] });
    });

    it('refuses strict steps completed without any evidence', async () => {
      await seed({ implementationPlan: DONE });
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ steps: ['step-1', 'step-2'] });
    });

    it.each([
      ['an extra key', [{ stepId: 'step-1', planRevision: 3, completedAt: 'x', extra: 1 }]],
      ['a string planRevision', [{ stepId: 'step-1', planRevision: '3', completedAt: 'x' }]],
      ['a non-array', { stepId: 'step-1', planRevision: 3, completedAt: 'x' }],
    ])('fails closed on stored evidence with %s', async (_n, stored) => {
      await seed();
      await rawEdit('attempts', attempt.id, { stepCompletions: stored });
      await refused('step', {}, 'INVALID_INPUT');
      await rawEdit('tasks', 'task-1', { implementationPlan: DONE });
      await refused('task', {}, 'INVALID_INPUT');
    });

    it("never reads a superseded attempt's malformed evidence when no landing failed", async () => {
      await seed();
      await finish();
      const old = await reopen();
      await rawEdit('attempts', old.id, { stepCompletions: 'junk' });
      await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
    });
  });

  describe('landing retry: only a successful strict task write links a step to evidence', () => {
    beforeEach(async () => {
      vi.spyOn(readiness, 'heldReadiness').mockReturnValue({ ...readiness.DEFAULT_READINESS, ready: true, missingCapabilities: [] });
      h.createTask({
        status: 'WORKING', planRevision: 3, approvedPlanRevision: 3,
        implementationPlan: [step('step-1'), step('step-2')], executionPolicySnapshot: STRICT,
      } as Partial<Task>);
      await h.state.load();
    });
    afterEach(() => { vi.useRealTimers(); });

    const setProfile = (executionProfile: ExecutionProfile) => h.state.updateSettings({ executionProfile });
    async function observePlan(): Promise<void> {
      h.createTask({ status: 'PLANNING' });
      await h.state.load();
      h.state.project!.settings.deliveryPolicy = 'local-branch';
      await h.state.updateSettings({ worktreeMode: 'on', executionProfile: 'observe' });
      await submitPlanTool(h.state).handler({
        taskId: 'task-1', steps: [{ description: 'edit file', affectedFiles: ['file.ts'] }],
      }, h.state);
      await h.state.approveTask('task-1', 1);
      expect(task().executionPolicySnapshot).toMatchObject({ profile: 'observe', planRevision: 1 });
    }
    async function failStepWrite(): Promise<void> {
      const write = h.state.writeEntity.bind(h.state);
      const spy = vi.spyOn(h.state, 'writeEntity').mockImplementation(async (kind, id, entity) => {
        if (kind === 'tasks') throw new Error('task write failed');
        await write(kind, id, entity);
      });
      await expect(tools.step({ modifiedFiles: [] })).rejects.toThrow('task write failed');
      spy.mockRestore();
      expect(evidence()).toMatchObject([{ stepId: 'step-1' }]);
      expect(task().implementationPlan[0].status).toBe('IN_PROGRESS');
      expect(task()).not.toHaveProperty('stepCompletionSources');
    }

    /** What the VM seat's runner and its one context read do before the CLI works: claim in a worktree, serve. */
    async function claim(workerId = 'worker-s', status: Task['status'] = 'WORKING') {
      h.state.project!.settings.worktreeMode = 'on';
      const claimed = await claimNextTaskTool(h.state).handler(
        { taskId: 'task-1', workerId, statuses: [status], executionRoute: 'vm' }, h.state) as { attemptId: string };
      attempt = getAttempt(h.state, claimed.attemptId)!;
      return await serve() as { task: Task & { declaredPaths: string[] }; nextAction: { tool: string; args: Over } };
    }
    /** Fails unless a VM worker seat has every one of these tools. */
    function expectGuestTools(...names: string[]): void {
      const guest = JSON.parse(fs.readFileSync(new URL('../../../../scripts/local-runner/guest-mcp-tools.json', import.meta.url), 'utf8'));
      expect(Object.keys(guest.worker)).toEqual(expect.arrayContaining(names));
    }
    const work = async (stepId: string) => { await tools.start({ stepId }); await tools.step({ stepId }); };
    const release = () => releaseTaskTool(h.state).handler({ taskId: 'task-1', workerId: attempt.workerId }, h.state);
    const finalize = (outcome: Over) => finalizeAttemptTool(h.state).handler(
      { taskId: 'task-1', workerId: attempt.workerId, attemptId: attempt.id, generation: attempt.generation, ...outcome }, h.state);
    /** The runner reports that nothing of this completion reached the target. */
    const unland = () => finalize({ outcome: 'unlanded', unlandedReason: 'gate', rescueRef: 'refs/moe/rescue/task-1/1' });
    /** A new attempt completes every step and the task. */
    async function completeAll(): Promise<void> {
      await claim();
      await work('step-1');
      await work('step-2');
      await tools.task();
    }
    /** That completion's landing fails. */
    async function failLanding(): Promise<void> {
      await completeAll();
      await unland();
    }

    it('links only the successful second append after a failed task write', async () => {
      await claim();
      await tools.start();
      await failStepWrite();
      await tools.step({ startNext: true });
      await tools.step({ stepId: 'step-2' });
      expect(evidence()?.map(e => e.stepId)).toEqual(['step-1', 'step-1', 'step-2']);
      expect(task().stepCompletionSources).toEqual(['step-1', 'step-2'].map((stepId, i) => ({
        stepId, attemptId: attempt.id, generation: 1, entryIndex: i + 1, landingCount: 0,
      })));
      await expect(tools.task()).resolves.toMatchObject({ status: 'REVIEW' });
    });

    it('refuses the failed append even on the current attempt if the step finished under observe', async () => {
      await observePlan();
      await claim(); // Observe snapshot: only the live setting makes this attempt strict.
      await setProfile('verified-local');
      await tools.start();
      await failStepWrite();
      await setProfile('observe');
      await tools.step();
      expect(task()).not.toHaveProperty('stepCompletionSources');
      await setProfile('verified-local');
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ generation: 1, steps: ['step-1'] });
    });

    it('accepts a new attempt that only reads its context and completes, again after a second failed landing', async () => {
      expectGuestTools('moe.get_context', 'moe.complete_task');
      await failLanding();
      for (const generation of [2, 3]) {
        await h.state.load();
        expect(task()).toMatchObject({ status: 'WORKING', assignedWorkerId: null, planRevision: 3, landingRetry: { count: generation - 1 } });
        await claim();
        expect(attempt.generation).toBe(generation);
        await expect(tools.task()).resolves.toMatchObject({ success: true, status: 'REVIEW', attemptId: attempt.id });
        expect(evidence()).toBeUndefined();
        if (generation === 2) await unland();
      }
    });

    it('refuses a step an earlier attempt completed when no landing failed', async () => {
      await claim();
      await work('step-1');
      await reopen(); // Not a claim: that would reset step-1.
      await work('step-2');
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toEqual({ taskId: 'task-1', attemptId: attempt.id, generation: 2, planRevision: 3, steps: ['step-1'] });
    });

    it.each([
      ['the approved plan revision moved', () => ({ planRevision: 4, approvedPlanRevision: 4 }), 4],
      ['the failed landing has no readable time', () => ({ landingRetry: { ...task().landingRetry, at: 'zzz' } }), 3],
      ['the failure predates the steps', () => ({ landingRetry: { ...task().landingRetry, at: '2000-01-01T00:00:00Z' } }), 3],
      ['the failure count is not numeric', () => ({ landingRetry: { ...task().landingRetry, count: '1' } }), 3],
      ['old progress has no links', () => ({ stepCompletionSources: undefined }), 3],
    ])('refuses every step once %s', async (_n, patch, planRevision) => {
      await failLanding();
      await rawEdit('tasks', 'task-1', patch());
      await claim();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toEqual(
        { taskId: 'task-1', attemptId: attempt.id, generation: 2, planRevision, steps: ['step-1', 'step-2'] });
    });

    it.each([
      ['wrong generation', { generation: 2 }],
      ['dangling index', { entryIndex: 2 }],
      ['non-numeric index', { entryIndex: '0' }],
      ['unknown attempt', { attemptId: 'attempt-missing' }],
      ['negative landing count', { landingCount: -1 }],
      ['an extra field', { extra: true }],
    ])('refuses only the step with a broken source: %s', async (_label, patch) => {
      await failLanding();
      const source = { attemptId: attempt.id, generation: 1, landingCount: 0 };
      await rawEdit('tasks', 'task-1', { stepCompletionSources: [
        { ...source, stepId: 'step-1', entryIndex: 0, ...patch }, { ...source, stepId: 'step-2', entryIndex: 1 },
      ] });
      await claim();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ steps: ['step-1'] });
    });

    it('does not credit a named attempt belonging to another task', async () => {
      await failLanding();
      const source = attempt.id;
      await claim();
      await rawEdit('attempts', source, { taskId: 'task-2' });
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ generation: 2, steps: ['step-1', 'step-2'] });
    });

    it('checks the generation again for a second step linked to the same earlier attempt', async () => {
      await failLanding();
      await claim();
      await tools.task();
      await unland();
      const [first, second] = task().stepCompletionSources!;
      await rawEdit('tasks', 'task-1', { stepCompletionSources: [first, { ...second, generation: 2 }] });
      await claim();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ generation: 3, steps: ['step-2'] });
    });

    it('never decodes unrelated history on a retry', async () => {
      await claim();
      const unrelated = attempt.id;
      await release();
      await failLanding();
      await rawEdit('attempts', unrelated, { stepCompletions: 'junk' });
      await claim();
      await expect(tools.task()).resolves.toMatchObject({ status: 'REVIEW' });
    });

    it('keeps links on an unchanged board echo but cannot replay them after a reset at the same revision', async () => {
      await failLanding();
      const { implementationPlan, stepCompletionSources } = task();
      expect(stepCompletionSources).toHaveLength(2);
      await h.state.updateTask('task-1', { implementationPlan, stepCompletionSources: [] });
      expect(task().stepCompletionSources).toEqual(stepCompletionSources);
      await h.state.updateTask('task-1', { implementationPlan: resetPlanStepsToPending(implementationPlan), stepsCompleted: [] });
      expect(task()).not.toHaveProperty('stepCompletionSources');
      await h.state.updateTask('task-1', { implementationPlan, stepCompletionSources });
      expect(task()).not.toHaveProperty('stepCompletionSources');
      await claim();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ planRevision: 3, steps: ['step-1', 'step-2'] });
    });

    it('drops only the replaced completion when the plan revision stays the same', async () => {
      await failLanding();
      const [first, second] = task().implementationPlan;
      await h.state.updateTask('task-1', { implementationPlan: [{ ...first, modifiedFiles: ['changed.ts'] }, second] });
      await claim();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ planRevision: 3, steps: ['step-1'] });
    });

    it('refuses a step redone after a failed landing even in the same clock tick', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await failLanding();
      await h.state.updateTask('task-1', { implementationPlan: resetPlanStepsToPending(task().implementationPlan), stepsCompleted: [] });
      expect(task()).toMatchObject({ planRevision: 3, landingRetry: { count: 1 } });
      await claim();
      await work('step-1');
      expect(task().implementationPlan[0].completedAt).toBe(task().landingRetry!.at);
      await release();
      await claim();
      await work('step-2');
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ generation: 3, planRevision: 3, steps: ['step-1'] });
    });

    it("never counts one step's evidence for another", async () => {
      await failLanding();
      const second = evidence()![1];
      await rawEdit('attempts', attempt.id, { stepCompletions: [second, second] });
      await claim();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toMatchObject({ generation: 2, planRevision: 3, steps: ['step-1'] });
    });

    it('refuses steps redone under observe after a rejection, whatever the rejected round recorded', async () => {
      await rawEdit('tasks', 'task-1', { executionPolicySnapshot: { ...STRICT, profile: 'observe' } });
      await setProfile('verified-local');
      await completeAll();
      await finalize({ outcome: 'landed', landedRevision: 'c'.repeat(40) });
      const rejected = attempt.id;
      await setProfile('observe');
      await qaRejectTool(h.state).handler({ taskId: 'task-1', reason: 'step-2 is wrong' }, h.state);
      await failLanding();
      expect([evidence(rejected)?.map((e) => e.stepId), evidence()]).toEqual([['step-1', 'step-2'], undefined]);
      expect(task()).toMatchObject({ status: 'WORKING', planRevision: 3, approvedPlanRevision: 3, landingRetry: { count: 1 } });
      await setProfile('verified-local');
      await claim();
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toEqual(
        { taskId: 'task-1', attemptId: attempt.id, generation: 3, planRevision: 3, steps: ['step-1', 'step-2'] });
    });

    it('refuses an orphaned strict append when another worker finished that same step under observe', async () => {
      await observePlan();
      await setProfile('verified-local');
      await claim('worker-a');
      await tools.start();
      await failStepWrite();
      await deregisterWorkerTool(h.state).handler({ workerId: 'worker-a', reason: 'terminal_closed' }, h.state);

      await setProfile('observe');
      await claim('worker-b');
      await tools.step({ modifiedFiles: ['file.ts'] });
      expect(evidence()).toBeUndefined();
      await tools.task();
      await unland();
      expect(task().landingRetry?.count).toBe(1);

      await setProfile('verified-local');
      await claim('worker-c');
      const err = await refused('task', {}, 'EXECUTION_EVIDENCE_INELIGIBLE');
      expect(err.context).toEqual(
        { taskId: 'task-1', attemptId: attempt.id, generation: 3, planRevision: 1, steps: ['step-1'] });
      expect(task().status).toBe('WORKING');
      expect(getAttempt(h.state, attempt.id)?.phase).toBe('running');
    });

    describe('no failed landing: a new strict worker attempt redoes the completed steps', () => {
      it('lets the next VM seat check and complete a lost seat\'s step again, then complete the task', async () => {
        expectGuestTools('moe.get_context', 'moe.start_step', 'moe.complete_step', 'moe.complete_task');
        await claim('worker-a');
        await tools.start();
        await tools.step({ note: 'parser added' });
        const lost = attempt.id;
        const lostEvidence = evidence();
        expect(lostEvidence).toHaveLength(1);
        await release();

        const served = await claim('worker-b');
        expect(served.nextAction).toMatchObject({ tool: 'moe.start_step', args: { stepId: 'step-1' } });
        expect(served.task.implementationPlan).toEqual(
          [{ ...step('step-1'), note: 'parser added', modifiedFiles: ['a.ts'] }, step('step-2')]);
        expect(served.task.declaredPaths).toEqual(['a.ts']);
        expect(task()).toMatchObject({ stepsCompleted: [], planRevision: 3, approvedPlanRevision: 3 });
        expect([evidence(lost), evidence()]).toEqual([lostEvidence, undefined]);

        await tools.start({ stepId: 'step-2' });
        await tools.step({ stepId: 'step-2', modifiedFiles: ['b.ts'] });
        expect((await refused('task', {}, 'NOT_ALLOWED')).context).toMatchObject({ remaining: 1, totalSteps: 2 });

        await tools.start();
        await tools.step({ modifiedFiles: served.task.implementationPlan[0].modifiedFiles });
        await expect(tools.task()).resolves.toMatchObject({ status: 'REVIEW', attemptId: attempt.id });
        expect(evidence()?.map((e) => e.stepId)).toEqual(['step-2', 'step-1']);
        expect(task().stepCompletionSources?.map((s) => [s.stepId, s.attemptId]))
          .toEqual([['step-2', attempt.id], ['step-1', attempt.id]]);
        expect(task()).toMatchObject({ filesModified: ['a.ts', 'b.ts'], verification: { command: 'npm test', exitCode: 0 } });
      });

      it('keeps completed steps and their evidence when the same seat resumes its running attempt', async () => {
        await claim();
        await work('step-1');
        const { id } = attempt;
        const { implementationPlan } = task();
        await claim();
        expect(attempt.id).toBe(id);
        expect(task()).toMatchObject({ implementationPlan, stepsCompleted: ['step-1'] });
        await work('step-2');
        await expect(tools.task()).resolves.toMatchObject({ status: 'REVIEW', attemptId: id });
      });

      it.each([
        ['the same worker, once its own attempt was closed', 'worker-s', () => setAttemptPhase(h.state, attempt.id, 'closed')],
        ['a worker that replaces a leftover running attempt', 'worker-b', () => rawEdit('tasks', 'task-1', { assignedWorkerId: null })],
      ])('resets only the completed steps, and only what completing them set, for %s', async (_n, next, lose) => {
        const amended = { activeAmendmentId: 'amend-1', amendments: [{
          amendmentId: 'amend-1', description: 'also cover tabs', reason: 'scope', amendedBy: 'architect-t', amendedAt: '2026-10-26T00:00:00Z' }] };
        await rawEdit('tasks', 'task-1', {
          implementationPlan: [{ ...step('step-1'), ...amended }, step('step-2'), step('step-3'), { ...step('step-4'), affectedFiles: ['planned.ts'] }],
          filesModified: ['earlier.ts'],
        });
        await claim();
        await tools.start();
        await tools.step({ note: 'parser added' });
        await tools.start({ stepId: 'step-4' });
        await tools.step({ stepId: 'step-4', modifiedFiles: [] });
        await tools.start({ stepId: 'step-2' });
        const lost = attempt.id;
        const [first, active, untouched, last] = task().implementationPlan;
        await lose();

        const served = await claim(next);
        expect(attempt.generation).toBe(2);
        expect(getAttempt(h.state, lost)?.phase).toBe('closed');
        const reset = { status: 'PENDING', startedAt: undefined, completedAt: undefined };
        expect(task().implementationPlan).toEqual([{ ...first, ...reset }, active, untouched, { ...last, ...reset }]);
        expect(first).toMatchObject({ ...amended, note: 'parser added', modifiedFiles: ['a.ts'] });
        expect(task().stepsCompleted).toEqual([]);
        expect(served.task.declaredPaths).toEqual(['earlier.ts', 'a.ts']); // step-4 reported [], so not planned.ts
      });

      it.each([
        ['legacy', LEGACY],
        ['observe', { ...STRICT, profile: 'observe' }],
      ] as const)('leaves the completed steps of %s work alone', async (profile, snapshot) => {
        await rawEdit('tasks', 'task-1', { executionPolicySnapshot: snapshot });
        await setProfile(profile);
        await claim('worker-a');
        await work('step-1');
        const { implementationPlan } = task();
        await release();
        await claim('worker-b');
        expect(attempt).toMatchObject({ generation: 2, executionPolicySnapshot: { profile } });
        expect(task()).toMatchObject({ implementationPlan, stepsCompleted: ['step-1'] });
      });

      it('leaves the completed steps alone when QA claims the finished task', async () => {
        await completeAll();
        await finalize({ outcome: 'landed', landedRevision: 'c'.repeat(40) });
        const { implementationPlan } = task();
        await claim('qa-1', 'REVIEW');
        expect(attempt).toMatchObject({ generation: 2, workerId: 'qa-1', executionPolicySnapshot: { profile: 'verified-local' } });
        expect(task()).toMatchObject({ status: 'REVIEW', implementationPlan, stepsCompleted: ['step-1', 'step-2'] });
      });

      it.each([
        ['a new seat', 'worker-b', 1, null],
        ['a seat that already held the task', 'worker-s', 1, null],
        ['a new seat whose hand-back fails too', 'worker-b', Infinity, 'worker-b'],
        ['a seat that already held the task and whose hand-back fails too', 'worker-s', Infinity, 'worker-s'],
      ])('fails the claim of %s when the reset is not written: no progress lost, no attempt left open', async (_n, next, failures, holder) => {
        await claim();
        await work('step-1');
        await (next === attempt.workerId ? setAttemptPhase(h.state, attempt.id, 'closed') : release());
        const { implementationPlan, stepsCompleted, filesModified } = task();
        const write = h.state.writeEntity.bind(h.state);
        let [opened, left] = [false, failures];
        const spy = vi.spyOn(h.state, 'writeEntity').mockImplementation(async (kind, id, entity) => {
          if (kind === 'tasks' && opened && left-- > 0) throw new Error('reset not written');
          await write(kind, id, entity);
          opened ||= kind === 'attempts';
        });
        await expect(claim(next)).rejects.toThrow('reset not written');
        spy.mockRestore();

        await h.state.load(); // what the disk holds, not only what memory says
        expect(listAttempts(h.state, 'task-1').map((a) => a.phase)).toEqual(['closed', 'closed']);
        expect(task()).toMatchObject({ assignedWorkerId: holder, implementationPlan, stepsCompleted });
        expect(task().filesModified).toEqual(filesModified);
        // worker-s points at the task only while the task is still assigned to it.
        expect(h.state.getWorker('worker-s')).toMatchObject(
          holder === 'worker-s' ? { currentTaskId: 'task-1', status: 'CODING' } : { currentTaskId: null, status: 'IDLE' });

        await claim(next);
        expect(attempt.generation).toBe(3);
        expect(task().implementationPlan[0].status).toBe('PENDING');
      });
    });
  });

  describe('legacy compatibility', () => {
    it('completes an unapproved legacy row with no identity as before, recording no evidence', async () => {
      await seed({ executionPolicySnapshot: undefined, approvedPlanRevision: undefined });
      await finish(NONE);
      await expect(tools.task(NONE)).resolves.toMatchObject({ success: true, status: 'REVIEW', attemptId: attempt.id });
      expect(getAttempt(h.state, attempt.id)).not.toHaveProperty('stepCompletions');
      expect(task()).not.toHaveProperty('stepCompletionSources');
    });

    it('completes a legacy row that presents its current identity, recording no evidence', async () => {
      await seed({ executionPolicySnapshot: LEGACY });
      await finish();
      await expect(tools.task()).resolves.toMatchObject({ success: true, status: 'REVIEW' });
      expect(getAttempt(h.state, attempt.id)).not.toHaveProperty('stepCompletions');
    });
  });

  it('writes evidence before the task: a failed attempt write leaves the step in progress, and a retry records once', async () => {
    await seed();
    const write = vi.spyOn(h.state, 'writeEntity').mockRejectedValueOnce(new Error('disk full'));
    await expect(tools.step()).rejects.toThrow('disk full');
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toBe('attempts');
    expect(task().implementationPlan[0].status).toBe('IN_PROGRESS');
    await expect(tools.step()).resolves.toMatchObject({ success: true });
    expect(evidence()).toHaveLength(1);
  });
});
