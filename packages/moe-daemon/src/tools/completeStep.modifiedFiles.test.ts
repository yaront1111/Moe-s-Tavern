import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { ToolTestHarness } from './toolTestHarness.js';
import { flushActivityLog } from '../state/activityLog.js';
import { completeStepTool } from './completeStep.js';
import { declareFilesTool } from './declareFiles.js';
import { getCommitScopeTool } from './getCommitScope.js';
import { startStepTool } from './startStep.js';
import { submitPlanTool } from './submitPlan.js';
import { sanitizeImplementationPlan } from '../state/validators.js';
import { MAX_STEP_FILES } from '../util/planSize.js';
import { MoeErrorCode } from '../util/errors.js';

// complete_step's modifiedFiles is the ASSERTED tier the wrapper commits from.
// The plan sanitizer bounds every per-step file list at MAX_STEP_FILES, so the
// tool must refuse more up front (as submit_plan and the note cap do) instead
// of storing a list the next write cuts.
describe('moe.complete_step modifiedFiles bound', () => {
  const h = new ToolTestHarness();
  const paths = (n: number) => Array.from({ length: n }, (_, i) => `src/gen/file${String(i + 1).padStart(3, '0')}.ts`);

  beforeEach(async () => {
    h.init();
    h.setupMoeFolder({ schemaVersion: 6 } as never);
    h.createEpic();
    h.createTask({
      id: 'task-w', status: 'WORKING', assignedWorkerId: 'worker-1', contextFetchedBy: ['worker-1'],
      implementationPlan: [{ stepId: 'step-1', description: 'regenerate fixtures', status: 'IN_PROGRESS', affectedFiles: [] }],
    });
    h.createWorker({ id: 'worker-1', status: 'CODING', currentTaskId: 'task-w' });
    await h.state.load();
  });
  afterEach(async () => {
    await flushActivityLog(h.state);
    h.cleanup();
  });

  const complete = (modifiedFiles: string[]) => completeStepTool(h.state).handler(
    { taskId: 'task-w', stepId: 'step-1', workerId: 'worker-1', modifiedFiles }, h.state) as Promise<Record<string, unknown>>;
  const asserted = async () => (await getCommitScopeTool(h.state).handler(
    { taskId: 'task-w', workerId: 'worker-1' }, h.state) as { asserted: string[] }).asserted;

  it('the bound is 50', () => {
    expect(MAX_STEP_FILES).toBe(50);
  });

  it(`stores and asserts all ${MAX_STEP_FILES} paths at the bound, with no warning`, async () => {
    const reported = paths(MAX_STEP_FILES);
    const res = await complete(reported);
    expect(res.success).toBe(true);
    expect(res.warning).toBeUndefined();
    const step = h.state.getTask('task-w')!.implementationPlan[0];
    expect(step.status).toBe('COMPLETED');
    expect(step.modifiedFiles).toEqual(reported);
    const a = await asserted();
    expect(reported.filter((p) => !a.includes(p))).toEqual([]);
  });

  it(`refuses ${MAX_STEP_FILES + 10} paths with INVALID_INPUT before any write and names the escape`, async () => {
    const before = JSON.stringify(h.state.getTask('task-w'));
    await expect(complete(paths(MAX_STEP_FILES + 10))).rejects.toMatchObject({
      code: MoeErrorCode.INVALID_INPUT,
      message: expect.stringMatching(new RegExp(`too many paths \\(${MAX_STEP_FILES + 10}\\)[\\s\\S]*${MAX_STEP_FILES}[\\s\\S]*moe\\.declare_files`)),
    });
    expect(JSON.stringify(h.state.getTask('task-w'))).toBe(before);
    expect(h.state.getTask('task-w')!.implementationPlan[0].status).toBe('IN_PROGRESS');
  });

  it('the escape keeps every path asserted: declare_files the rest, then complete with the bound', async () => {
    const reported = paths(MAX_STEP_FILES + 10);
    await declareFilesTool(h.state).handler({ taskId: 'task-w', workerId: 'worker-1', paths: reported }, h.state);
    await complete(reported.slice(0, MAX_STEP_FILES));
    const a = await asserted();
    expect(reported.filter((p) => !a.includes(p))).toEqual([]);
  });

  it('submit_plan and the plan sanitizer use the same bound', async () => {
    h.createTask({ id: 'task-p', status: 'PLANNING', assignedWorkerId: 'architect-a1' });
    h.createWorker({ id: 'architect-a1', status: 'PLANNING', currentTaskId: 'task-p' });
    await h.state.load();
    await expect(submitPlanTool(h.state).handler({
      taskId: 'task-p', workerId: 'architect-a1',
      steps: [{ description: 'regen', affectedFiles: paths(MAX_STEP_FILES + 1) }],
    }, h.state)).rejects.toThrow(`too many affected files (max ${MAX_STEP_FILES})`);
    const [step] = sanitizeImplementationPlan([{
      stepId: 's', description: 'd', status: 'COMPLETED',
      affectedFiles: paths(MAX_STEP_FILES + 1), newFiles: paths(MAX_STEP_FILES + 1), modifiedFiles: paths(MAX_STEP_FILES + 1),
    }]);
    expect([step.affectedFiles.length, step.newFiles?.length, step.modifiedFiles?.length])
      .toEqual([MAX_STEP_FILES, MAX_STEP_FILES, MAX_STEP_FILES]);
  });
});

// An explicit modifiedFiles: [] is the worker's assertion that the step changed
// no project path (a verify-only step, or work done in a private export). It
// must be stored as reported, so the step's planned affectedFiles never enter
// the ASSERTED tier, where a peer's landing of those paths reads as contested.
// Only an omitted list falls back to affectedFiles and warns.
describe('moe.complete_step explicit empty modifiedFiles', () => {
  const h = new ToolTestHarness();
  const planned = ['src/planned-a.ts', 'src/planned-b.ts'];

  beforeEach(async () => {
    h.init();
    h.setupMoeFolder({ schemaVersion: 6 } as never);
    h.createEpic();
    h.createTask({
      id: 'task-e', status: 'WORKING', assignedWorkerId: 'worker-1', contextFetchedBy: ['worker-1'],
      implementationPlan: [
        { stepId: 'step-1', description: 'verify the export', status: 'IN_PROGRESS', affectedFiles: planned },
        { stepId: 'step-2', description: 're-apply the export', status: 'PENDING', affectedFiles: [] },
      ],
    });
    h.createWorker({ id: 'worker-1', status: 'CODING', currentTaskId: 'task-e' });
    await h.state.load();
  });
  afterEach(async () => {
    await flushActivityLog(h.state);
    h.cleanup();
  });

  const complete = (extra: { modifiedFiles?: string[] }) => completeStepTool(h.state).handler(
    { taskId: 'task-e', stepId: 'step-1', workerId: 'worker-1', ...extra }, h.state) as Promise<Record<string, unknown>>;
  const scope = async () => await getCommitScopeTool(h.state).handler(
    { taskId: 'task-e', workerId: 'worker-1' }, h.state) as { asserted: string[]; planned: string[] };
  const firstStep = () => h.state.getTask('task-e')!.implementationPlan[0];

  it('stores [], returns no warning, and keeps the planned affectedFiles out of asserted', async () => {
    const res = await complete({ modifiedFiles: [] });
    expect(res.success).toBe(true);
    expect(res.warning).toBeUndefined();
    expect(firstStep().status).toBe('COMPLETED');
    expect(firstStep().modifiedFiles).toEqual([]);
    const { asserted, planned: plannedTier } = await scope();
    expect(asserted.filter((p) => planned.includes(p))).toEqual([]);
    // Still plan-declared: committed only when changed since the baseline.
    expect(plannedTier).toEqual(expect.arrayContaining(planned));
  });

  it('keeps [] on disk through the next plan write', async () => {
    await complete({ modifiedFiles: [] });
    // start_step rewrites the whole plan through updateTask's plan sanitizer.
    await startStepTool(h.state).handler({ taskId: 'task-e', stepId: 'step-2', workerId: 'worker-1' }, h.state);
    const onDisk = JSON.parse(fs.readFileSync(path.join(h.moePath, 'tasks', 'task-e.json'), 'utf8'));
    expect(onDisk.implementationPlan[0].modifiedFiles).toEqual([]);
    expect(onDisk.implementationPlan[1].status).toBe('IN_PROGRESS');
    expect((await scope()).asserted.filter((p) => planned.includes(p))).toEqual([]);
  });

  // A step that a new strict attempt reset keeps the earlier seat's list for the
  // new seat to read (claimNextTask.resetCompletedSteps). It never stands in for
  // the new seat's own report.
  it.each([
    ['no list', undefined],
    ['an earlier []', []],
    ['an earlier list', ['src/earlier.ts']],
  ])('an omitted list on a step carrying %s stores nothing, warns MODIFIED-FILES-OMITTED and asserts the affectedFiles', async (_carrying, earlier) => {
    const [first, second] = h.state.getTask('task-e')!.implementationPlan;
    await h.state.updateTask('task-e', { implementationPlan: [{ ...first, modifiedFiles: earlier }, second] });
    expect(firstStep().modifiedFiles).toEqual(earlier);
    const res = await complete({});
    expect(res.success).toBe(true);
    expect(res.warning).toEqual(expect.stringContaining('MODIFIED-FILES-OMITTED: step step-1'));
    expect(firstStep().status).toBe('COMPLETED');
    expect(firstStep()).not.toHaveProperty('modifiedFiles');
    const { asserted } = await scope();
    expect(planned.filter((p) => !asserted.includes(p))).toEqual([]);
  });
});
