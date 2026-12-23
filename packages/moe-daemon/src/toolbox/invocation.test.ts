import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as basis from '../context/planReuseState.js';
import { evaluateDeliveryEvidence } from '../delivery/policy.js';
import { definitionDigest } from '../delivery/requiredChecks.js';
import { openAttempt, recordContextReceipt, setAttemptPhase } from '../state/attemptStore.js';
import { recordCandidate } from '../state/candidateStore.js';
import { StateManager } from '../state/StateManager.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { invocationSide } from './comparison.js';
import * as host from './host.js';
import { readToolInvocation, runMilestoneInvocation, runToolInvocation, type MilestoneBinding, type ToolExecutionResult, type ToolExecutor } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';
import * as trust from './trust.js';

const { pinTool, readToolboxTrust } = trust; // The real ones: beforeEach spies on the module.
const h = new ToolTestHarness();
const invocationId = 'inv-' + 'a'.repeat(32);
const project = { scope: 'project', invocationId }, tool = 'lint';
const args = { name: 'SECRET', count: 2 };
const owner = { taskId: 'task-1', attemptId: 'attempt-1', generation: 1 };
const caller = { ...owner, workerId: 'worker-1', sessionId: 'seat' }, seat = { scope: 'task', ...caller };
const revision = { planRevision: 1, approvedPlanRevision: 1 };
const tree = 'c'.repeat(40), commit = 'b'.repeat(40), sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const timeout: ToolExecutionResult = { outcome: 'timeout', environment: 'vm', source: { commit, tree }, exitCode: null, stdout: null };
const at = (name: string) => path.join(h.testDir, name), toolbox = 'moe-toolbox.json';
const file = (id = invocationId) => path.join(h.moePath, 'receipts/toolbox', id + '.json');
const candidate = (id: string) => recordCandidate(h.state, { ...owner, id, treeSha: tree, baseRevision: commit, deliveryTarget: 'main', protectedEntries: [] });
const serve = (sessionId = seat.sessionId, planRevision = 1) => recordContextReceipt(h.state,
  { ...seat, planRevision, approvedPlanRevision: planRevision, sessionId, packetId: 'sha256:' + '1'.repeat(64), view: 'default' });
const withdraw = () => Object.assign(h.state.project!.settings, { toolbox: {} }); // No tool is approved any more.
let pin: trust.ToolPin, finish: (result: ToolExecutionResult) => void;
const execute = vi.fn<ToolExecutor>(() => new Promise(resolve => { finish = resolve; }));
const run = (over = {}) => runToolInvocation(h.state, { ...project, tool, identity: pin.tool.identity, args, ...over }, pin, execute);
const read = (over = {}) => readToolInvocation(h.state, { ...project, ...over });
const refused = (over = {}, codeName = 'INVALID_INPUT') => expect(run(over)).rejects.toMatchObject({ codeName });

async function approve(over = {}, kept: readonly object[] = []) {
  const json = JSON.stringify({ protocol: 1, tools: [{
    id: tool, version: '1', entry: { path: 'file.ts', sha256: sha256('') },
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'], scope: { read: ['src'], write: [] },
    arguments: [{ name: 'name', type: 'string' }, { name: 'count', type: 'integer' }],
    limits: { timeoutMs: 1000, maxOutputBytes: 262144, maxCpuSeconds: 1 }, ...over,
  }] });
  fs.writeFileSync(at(toolbox), json);
  const manifest = parseToolboxManifest(json);
  const project = h.state.project!, approvals = [...kept, { project: project.id, tool, identity: manifest.tools[0].identity }];
  Object.assign(project.settings, { checkEnvironments: ['vm'], toolbox: { approvals } });
  pin = await pinTool({ project, projectRoot: h.testDir, manifest, toolId: tool });
}
beforeEach(async () => {
  vi.spyOn(basis, 'capturePlanSourceBasis').mockImplementation(async () => h.state.mutex.isHeld() ? null : { commit });
  vi.spyOn(trust, 'pinTool').mockImplementation(async input => h.state.mutex.isHeld() ? null! : pinTool(input));
  h.init(); h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
  h.createTask({ ...revision, assignedWorkerId: seat.workerId, status: 'WORKING' });
  await h.state.load();
  await openAttempt(h.state, { ...seat, id: seat.attemptId, runnerId: 'runner', workspace: h.testDir + '-work', workspaceMode: 'worktree' });
  await serve(); await approve();
});
afterEach(() => { vi.restoreAllMocks(); execute.mockReset(); h.cleanup(); });

it('refuses identity drift, non-callable pins and caller-supplied evidence before any write', async () => {
  const write = vi.spyOn(h.state, 'writeEntity'), identity = pin.tool.identity;
  await approve({ version: '2' });
  for (const bad of [{ identity }, { tool: 'test' }, { result: {} }, { approved: true }, { exitCode: 0 },
    { trigger: 'after-step' }, { planRevision: 1 }, { milestone: {} }, { source: {} }, { candidate: null }, { signal: {} },
    { invocationId: invocationId.toUpperCase() }, { invocationId: '../file' }, { scope: undefined }]) await refused(bad);
  await expect(read({ result: {} })).rejects.toMatchObject({ codeName: 'INVALID_INPUT' });
  pin = { ...pin, projectId: 'other' }; await refused();
  for (const spec of [{ triggers: ['after-step'] }, { outcomes: ['patch'], scope: { read: [], write: ['src'] } }]) {
    await approve(spec); await refused({}, 'TOOL_NOT_CALLABLE');
  }
  await approve();
  Object.assign(h.state.project!.settings, { toolbox: { disabled: ['lint'] } });
  await refused({}, 'TOOL_DISABLED');
  expect(write).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it('fences both actions even on legacy; no partial seat can use project scope', async () => {
  for (const [key, value] of Object.entries(caller)) {
    for (const bad of [{ [key]: value }, { ...seat, [key]: undefined }, { ...seat, [key]: 'wrong' }]) {
      await expect(run(bad)).rejects.toThrow();
      await expect(read(bad)).rejects.toThrow();
    }
  }
  await refused({ candidateId: 'cand-1' });
  await expect(run({ ...seat, generation: 2 })).rejects.toThrow();
  await serve('new'); await refused(seat, 'NOT_ALLOWED');
  await setAttemptPhase(h.state, seat.attemptId, 'finalizing');
  await expect(run({ ...seat, sessionId: 'new' })).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it('requires project readiness, the attempt floor and an approved environment', async () => {
  const settings = h.state.project!.settings;
  settings.executionProfile = 'verified-local'; await refused({}, 'EXECUTION_PROFILE_NOT_READY');
  settings.executionProfile = 'legacy';
  h.state.attempts.get(seat.attemptId)!.executionPolicySnapshot = { version: 1, profile: 'verified-local', planRevision: 1 };
  await refused(seat, 'EXECUTION_PROFILE_NOT_READY');
  settings.checkEnvironments = []; await refused({}, 'NOT_ALLOWED');
  expect(execute).not.toHaveBeenCalled();
});

it('accepts only the latest candidate of this attempt', async () => {
  await candidate('cand-1'); await candidate('cand-2');
  await expect(run({ ...seat, candidateId: 'cand-1' })).rejects.toThrow();
  const latest = h.state.candidates.get('cand-2')!;
  for (const bad of [{ attemptId: 'foreign' }, { treeSha: '' }]) {
    h.state.candidates.set(latest.id, { ...latest, ...bad });
    await expect(run({ ...seat, candidateId: latest.id })).rejects.toThrow();
  }
  h.state.candidates.set(latest.id, latest);
  expect(await run({ ...seat, candidateId: latest.id })).toEqual({ invocationId });
  await expect(read()).rejects.toThrow();
  await expect(read(seat)).resolves.toMatchObject({ outcome: 'pending' });
  const task = h.state.getTask(seat.taskId)!;
  task.executionPolicySnapshot = { version: 1, profile: 'observe', planRevision: 1 };
  await expect(read(seat)).rejects.toThrow();
  delete task.executionPolicySnapshot;
  await serve('other');
  await expect(read({ ...seat, sessionId: 'other' })).rejects.toThrow();
});

async function restart() {
  const settings = h.state.project!.settings;
  h.state = new StateManager({ projectPath: h.testDir });
  await h.state.load(); h.state.project!.settings = settings;
}
const launched = () => vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
const settled = (outcome: string, scope = {}) => vi.waitFor(async () => expect(await read(scope)).toMatchObject({ outcome }));

it('reserves once across concurrent, reordered and post-restart retries; rejects changed inputs', async () => {
  for (const args of [null, [], { count: {} }, { name: 'x'.repeat(4097) }, { extra: 0 }]) await refused({ args });
  const ids = await Promise.all([run(), run({ args: { count: 2, name: 'SECRET' } })]);
  expect(ids).toEqual([{ invocationId }, { invocationId }]);
  await launched();
  expect(execute.mock.calls[0][0]).toMatchObject({ owner: null, workspace: h.testDir, candidateTree: null });
  await refused({ args: { count: 1 } }, 'INVOCATION_CONFLICT');
  expect(fs.readFileSync(file(), 'utf8')).not.toContain('SECRET');
  finish(timeout); await settled('timeout');
  const result = await read();
  expect(result).toMatchObject({ report: { status: 'incomplete' } });
  await restart(); await run();
  expect(await read()).toEqual(result);
  expect(execute).toHaveBeenCalledTimes(1);
});

it('does not launch after a reservation error or treat damaged records as absent', async () => {
  vi.spyOn(h.state, 'writeEntity').mockRejectedValueOnce(Error('SECRET'));
  await refused({}, 'INVALID_STATE');
  await h.state.writeEntity('receipts/toolbox', invocationId, null);
  await refused({}, 'INVALID_STATE'); await expect(read()).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it.each(['crash', 'write error'])('does not relaunch after a %s before finalization', async failure => {
  await run(); await launched();
  if (failure === 'write error') {
    vi.spyOn(h.state, 'writeEntity').mockRejectedValueOnce(Error('disk'));
    finish(timeout); await settled('interrupted');
  }
  await restart(); await run();
  expect(await read()).toMatchObject({ outcome: 'interrupted' });
  expect(execute).toHaveBeenCalledTimes(1);
});

const coverage = { total: 1, checked: 1, skipped: 0 };
const stdout = (n = 0, tool = 'lint') => Buffer.from(JSON.stringify({ moeReport: 1, complete: true, tool, coverage,
  findings: Array(n).fill({ rule: 'x', severity: 'error', message: 'SECRET' }) }));
const completed = { ...timeout, outcome: 'completed' as const, exitCode: 0, stdout: stdout() };

it('pins across reload; even clean diagnostics cannot satisfy a missing protected check', async () => {
  const task = h.state.getTask(seat.taskId)!, requiredChecks = [{ id: 'lint', command: 'lint' }];
  task.executionContract = { requiredChecks };
  task.requiredCheckSnapshot = { version: 1, revision: commit, definitionDigest: definitionDigest(requiredChecks), entries: [] };
  h.state.project!.settings.deliveryPolicy = 'local-branch';
  await candidate('cand-1');
  const before = evaluateDeliveryEvidence(h.state, task);
  expect(before.missingEvidence).toContain('required-check:lint');
  const write = vi.spyOn(h.state, 'writeEntity'), identity = pin.tool.identity;
  await run({ ...seat, candidateId: 'cand-1' }); await launched();
  expect(basis.capturePlanSourceBasis).toHaveBeenCalledWith(h.testDir + '-work');
  expect(execute.mock.calls[0][0]).toEqual({ pin, args, owner, commit, candidateTree: tree, projectPath: h.testDir,
    workspace: h.testDir + '-work', environments: ['vm'] });
  await approve({ version: '2' }); h.state.project!.settings.checkEnvironments = ['new'];
  finish(completed); await settled('completed', seat);
  expect(await read(seat)).toMatchObject({ advisory: true, identity, exitCode: 0, source: { commit, tree },
    report: { status: 'complete', coverage, findings: [] } });
  const { invoke } = await automatic();
  execute.mockResolvedValueOnce(completed);
  expect(await invoke(bound)).toMatchObject({ state: 'fresh', receipt: { result: { exitCode: 0 } } });
  expect(evaluateDeliveryEvidence(h.state, task)).toEqual(before);
  expect(write.mock.calls.map(([kind]) => kind)).toEqual(Array(4).fill('receipts/toolbox'));
  expect(h.state.checkRuns.size + h.state.receipts.size).toBe(0);
});

const broken = stdout(1);
broken[broken.indexOf('SECRET')] = 255;
it.each([
  ['rejection', null, 'failed'], ['source', { source: { commit: tree, tree } }, 'failed'],
  ['candidate', { source: { commit, tree: commit } }, 'failed'], ['environment', { environment: 'bad' }, 'failed'],
  ['tool', { stdout: stdout(1, 'wrong') }, 'malformed'], ['UTF-8', { stdout: broken }, 'malformed'],
  ['many findings', { stdout: stdout(300) }, 'complete'],
] as const)('projects only bounded advisory data: %s', async (_, change, status) => {
  if (!change) execute.mockRejectedValueOnce(Error('SECRET'));
  else execute.mockResolvedValueOnce({ ...completed, ...change });
  await candidate('cand-1'); await run({ ...seat, candidateId: 'cand-1' });
  await settled(status === 'failed' ? 'failed' : 'completed', seat);
  const result = await read(seat);
  if (status !== 'failed') expect(result).toMatchObject({ report: { status, findings: status === 'malformed' ? [] :
    expect.arrayContaining([{ fingerprint: expect.stringMatching(/^sha256:/), severity: 'error' }]) } });
  expect(JSON.stringify(result).length).toBeLessThan(10_000);
  expect(JSON.stringify(result) + fs.readFileSync(file(), 'utf8')).not.toContain('SECRET');
});

const auto = { triggers: ['after-step', 'before-review'], args: ['--literal', '$name', '\uFFFD'],
  entry: { path: 'bin/tool', sha256: sha256('clean') }, configs: [{ path: 'etc/lint.json', sha256: sha256('clean') }] };
const measurement = { commit, tree, digest: 'd'.repeat(64) }, drifted = { ...measurement, digest: '1'.repeat(64) };
const bound = { candidate: { id: 'cand-1', tree } };
async function automatic(over = {}) {
  for (const name of ['bin/tool', 'etc/lint.json']) { fs.mkdirSync(path.dirname(at(name))); fs.writeFileSync(at(name), 'clean'); }
  fs.symlinkSync(h.testDir, at('root'), 'junction'); Object.assign(h.state, { projectPath: at('root') }); // The project root may be a link.
  await approve({ ...auto, ...over });
  const controller = new AbortController(), write = vi.spyOn(h.state, 'writeEntity');
  const measure = vi.fn<ReturnType<typeof host.createMilestoneExecutor>['measure']>(async () => h.state.mutex.isHeld() ? null! : measurement);
  vi.spyOn(host, 'createMilestoneExecutor').mockReturnValue({ measure, run: execute });
  const invoke = (change: Partial<MilestoneBinding> = {}, trigger: 'after-step' | 'before-review' = 'after-step', signal = controller.signal) =>
    runMilestoneInvocation(h.state, { ...caller, planRevision: 1, candidate: null, ...change }, trigger, tool, signal);
  const denied = async (...args: Parameters<typeof invoke>) => expect(await invoke(...args)).toEqual({ state: 'refused' });
  return { controller, measure, write, invoke, denied };
}

it('requires a free board lock, a signal, the held working task, current served attempt and approved revision even on legacy', async () => {
  const { denied, measure, write } = await automatic();
  const task = h.state.getTask(owner.taskId)!, attempt = h.state.attempts.get(owner.attemptId)!;
  await h.state.runExclusive(() => denied());
  await denied({}, 'after-step', null as never);
  for (const bad of [{ workerId: 'other' }, { taskId: 'other' }, { attemptId: 'other' }, { generation: 2 },
    { sessionId: 'other' }, { planRevision: 2 }, bound]) await denied(bad);
  for (const change of [{ status: 'REVIEW' }, { assignedWorkerId: null }, { approvedPlanRevision: 2 }]) {
    Object.assign(task, change); await denied();
    Object.assign(task, revision, { status: 'WORKING', assignedWorkerId: caller.workerId });
  }
  for (const change of [{ phase: 'finalizing' }, { executionPolicySnapshot: { version: 1, planRevision: 1, profile: 'verified-local' } },
    { contextReceipt: undefined }]) {
    h.state.attempts.set(attempt.id, Object.assign({ ...attempt }, change)); await denied();
  }
  h.state.attempts.set(attempt.id, attempt);
  for (const [planRevision, approvedPlanRevision] of [[1, 2], [2, 1], [0, 0]]) {
    for (const holder of [task, attempt.contextReceipt!]) Object.assign(holder, { planRevision, approvedPlanRevision });
    await denied({ planRevision: Math.min(planRevision, approvedPlanRevision) }); // One comparison is left to refuse each pair.
  }
  for (const spy of [trust.pinTool, basis.capturePlanSourceBasis, measure, write]) expect(spy).not.toHaveBeenCalled();
});

it('only measures trusted diagnostic triggers with no patch or mandatory input and a ready environment', async () => {
  const { denied, measure, write } = await automatic(), settings = h.state.project!.settings, trusted = readToolboxTrust(settings);
  await refused({}, 'TOOL_NOT_CALLABLE');
  for (const spec of [{ triggers: ['on-demand'] }, { triggers: ['before-review'] }, { outcomes: ['summary'] },
    { outcomes: ['diagnostics', 'patch'], scope: { read: [], write: ['src'] } },
    { arguments: [{ name: 'name', type: 'string', required: true }] }]) {
    await approve({ ...auto, ...spec }); await denied();
  }
  for (const change of [{ checkEnvironments: [] }, { executionProfile: 'verified-local' }, { toolbox: {} },
    { toolbox: { ...trusted, disabled: [tool] } }]) {
    await approve(auto);
    Object.assign(settings, { executionProfile: 'legacy' }, change); await denied();
  }
  await approve(auto);
  fs.writeFileSync(at('bin/tool'), 'drift'); await denied();
  for (const spy of [measure, execute, write]) expect(spy).not.toHaveBeenCalled();
});

it.each(['after-step', 'before-review'] as const)('runs %s with literal argv, no supplied arguments', async trigger => {
  const { invoke, controller, measure } = await automatic({ triggers: [trigger] }), workspace = h.testDir + '-work';
  execute.mockResolvedValueOnce(completed);
  expect(await invoke({}, trigger)).toMatchObject({ state: 'fresh' });
  expect(basis.capturePlanSourceBasis).toHaveBeenCalledWith(workspace);
  expect(measure.mock.calls[0]).toEqual([{ owner, commit, workspace: {
    mode: 'worktree', path: workspace, branch: 'moe/task/task-1', target: 'main' } }, controller.signal]);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ pin, args: {}, workspace, candidateTree: null }), measurement, controller.signal);
});

it('never previews shared edits or substitutes another tree for a committed candidate', async () => {
  const { invoke, denied, controller, measure } = await automatic();
  h.state.attempts.get(owner.attemptId)!.workspaceMode = 'shared'; await denied();
  await candidate(bound.candidate.id); await denied();
  for (const wrong of [{ tree: commit }, { id: 'other' }]) await denied({ candidate: { ...bound.candidate, ...wrong } });
  expect(measure).not.toHaveBeenCalled();
  execute.mockResolvedValueOnce(completed);
  expect(await invoke(bound)).toMatchObject({ state: 'fresh', receipt: { key: { milestone: ['candidate', bound.candidate.id, tree] } } });
  expect(measure.mock.calls[0]).toEqual([{ owner, commit, tree, workspace: {
    mode: 'shared', path: h.testDir + '-work', branch: null, target: null } }, controller.signal]);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ candidateTree: tree }), measurement, controller.signal);
});

it('does not reserve on a change while waiting for the board, measurement failure, or a newer version or candidate during measurement', async () => {
  const { denied, measure, write } = await automatic(), { mutex } = h.state, acquire = mutex.acquire.bind(mutex);
  const { approvals } = readToolboxTrust(h.state.project!.settings);
  measure.mockImplementationOnce(async () => { await approve({ ...auto, version: '2' }, approvals); return measurement; }).mockImplementationOnce(async () => {
    vi.spyOn(mutex, 'acquire').mockImplementationOnce(() => { h.state.project!.settings.checkEnvironments = ['alt']; return acquire(); });
    return measurement;
  }).mockRejectedValueOnce(Error('SECRET')).mockImplementationOnce(async () => { await h.state.runExclusive(() => candidate('cand-2')); return measurement; });
  await denied(); await denied(); await denied(); await denied();
  expect(write.mock.calls.map(([kind]) => kind)).toEqual(['candidates']);
  const { candidate: newer } = await candidate('cand-3');
  h.state.candidates.set(newer.id, { ...newer, attemptId: 'other' });
  await denied({ candidate: { id: newer.id, tree } });
  expect(measure).toHaveBeenCalledTimes(4);
  expect(execute).not.toHaveBeenCalled();
});

it('shares one reservation across steps, triggers, concurrent callers and restarts, never public run', async () => {
  const { invoke } = await automatic({ triggers: [...auto.triggers, 'on-demand'] });
  h.state.project!.settings.checkEnvironments = ['vm', 'alt', 'alt'];
  const pending = invoke(); await launched();
  h.state.getTask(owner.taskId)!.implementationPlan.push({ stepId: 's', description: '', status: 'COMPLETED', affectedFiles: [] });
  h.state.project!.settings.checkEnvironments = ['alt', 'vm'];
  const replay = await invoke({}, 'before-review');
  expect(replay).toEqual({ state: 'replay', invocationId: expect.stringMatching(/^inv-[0-9a-f]{32}$/) });
  if (replay.state !== 'replay') throw Error(replay.state);
  await refused({ ...seat, invocationId: replay.invocationId, args: {} }, 'INVOCATION_CONFLICT');
  finish(completed);
  expect(await pending).toMatchObject({ state: 'fresh', receipt: { key: { invocationId: replay.invocationId } } });
  expect(await invoke()).toEqual(replay);
  await restart();
  expect(await invoke()).toEqual(replay);
  expect(execute).toHaveBeenCalledTimes(1);
});

it('separates preview bytes, approved identity, environment set, revision and candidate ids', async () => {
  const { invoke, measure } = await automatic(), ids = new Set<string>(), next = { candidate: { id: 'cand-2', tree } };
  execute.mockResolvedValue(completed);
  const fresh = async (change = {}) => {
    const value = await invoke(change);
    if (value.state !== 'fresh') throw Error(value.state);
    ids.add(value.receipt.key.invocationId);
  };
  await fresh(); measure.mockResolvedValue(drifted); await fresh();
  await approve({ ...auto, version: '2' }); await fresh();
  h.state.project!.settings.checkEnvironments = ['vm', 'alt']; await fresh();
  await candidate('cand-1'); await fresh(bound);
  await candidate('cand-2'); await fresh(next);
  Object.assign(h.state.getTask(owner.taskId)!, { planRevision: 2, approvedPlanRevision: 2 });
  await serve('seat', 2); await fresh({ ...next, planRevision: 2 });
  expect(ids.size).toBe(7);
});

it('leaves a failed terminal write interrupted and never retries the orphan on restart', async () => {
  const { invoke, write } = await automatic(), pending = invoke();
  await launched(); write.mockRejectedValueOnce(Error('SECRET')); finish(completed);
  expect(await pending).toEqual({ state: 'failed' });
  await restart(); const replay = await invoke();
  if (replay.state !== 'replay') throw Error(replay.state);
  expect(await read({ ...seat, invocationId: replay.invocationId })).toMatchObject({ outcome: 'interrupted' });
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(['abort', 'session', 'candidate', 'preview', 'disabled', 'version', 'environment', 'last-moment approval'] as const)(
  'holds through cleanup but discards late success on %s change', async change => {
    const { invoke, measure, controller, write } = await automatic(), settings = h.state.project!.settings;
    let done = false; const pending = invoke().finally(() => { done = true; }); await launched();
    await { abort: () => controller.abort(), session: () => serve('next'), candidate: () => candidate('cand-2'), disabled: withdraw,
      preview: () => measure.mockResolvedValue(drifted), environment: () => Object.assign(settings, { checkEnvironments: ['vm', 'extra'] }),
      version: () => approve({ ...auto, version: '2' }, readToolboxTrust(settings).approvals),
      // During the last measurement before the save: only the check beside that write is left to see it.
      'last-moment approval': () => measure.mockResolvedValueOnce(measurement).mockImplementationOnce(async () => { withdraw(); return measurement; }) }[change]();
    await h.state.runExclusive(async () => expect(done).toBe(false)); finish({ ...completed, stdout: stdout(1) });
    expect(await pending).toEqual({ state: 'cancelled' });
    expect(write.mock.calls.at(-1)?.[2]).toMatchObject({ receipt: { result: { outcome: 'cancelled' } } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

it.each(['reservation', 'launch', 'terminal write', 'final board read', 'preview in pin', 'split pin', 'tool after pin', 'version in pin',
  'second measurement', 'undone', 'bin/tool', 'etc/lint.json', toolbox, 'UTF-8', 'bin', 'etc', 'root', 'Bin',
  'approval', 'receipt', 'abort'])('discards drift while waiting: %s', async phase => {
  const save = h.state.writeEntity.bind(h.state), { invoke, measure, controller, write } = await automatic(), held = /^(reservation|launch)$/.test(phase) ? 1 : 2;
  let release: (() => void) | undefined, done = false, preview = measurement;
  write.mockImplementation(async (...args) => {
    if (write.mock.calls.length === held) await new Promise<void>(resolve => { release = resolve; });
    await save(...args);
  });
  execute.mockResolvedValueOnce({ ...completed, stdout: stdout(1) });
  const pending = invoke().finally(() => { done = true; });
  await vi.waitFor(() => expect(release).toBeDefined()); expect(done).toBe(false);
  // One clock tick: whatever is written now, the stats stay as first seen. Only 'undone' needs them to move.
  const seen: Record<string, never> = {}, { lstatSync } = fs;
  if (phase !== 'undone') vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => seen[String(args[0])] ??= lstatSync(...args) as never);
  const editPreview = () => { preview = drifted; }, editTool = (text = 'drift', name = 'bin/tool') => fs.writeFileSync(at(name), text);
  const editVersion = () => editTool(fs.readFileSync(at(toolbox), 'utf8').replace('"version":"1"', '"version":"2"'), toolbox);
  const link = (to = 'moved') => { fs.renameSync(at(phase), at('moved')); fs.symlinkSync(at(to), at(phase), 'junction'); };
  if (phase === 'reservation' || phase === 'split pin') editTool();
  // Edits around the first pin and during the first and the last measurement, all after the held write.
  const { before, after, first, last }: Partial<Record<'before' | 'after' | 'first' | 'last', () => unknown>> = {
    'preview in pin': { before: editPreview }, 'version in pin': { before: editVersion }, 'tool after pin': { after: editTool },
    // The tool is wrong until the preview has changed, so the two are never both current.
    'split pin': { before: () => { editPreview(); editTool('clean'); } }, 'terminal write': { first: editPreview },
    'second measurement': { last: editPreview }, undone: { first: editTool, last: () => editTool('clean') }, 'bin/tool': { last: editTool },
    'etc/lint.json': { last: () => editTool('drift', phase) }, [toolbox]: { last: editVersion }, abort: { last: () => controller.abort() },
    'UTF-8': { last: () => fs.writeFileSync(at(toolbox), fs.readFileSync(at(toolbox), 'utf8'), 'latin1') }, // U+FFFD becomes a bad byte that decodes to it.
    bin: { last: link }, etc: { last: link }, root: { last: () => link('etc') },
    Bin: { last: () => fs.renameSync(at('bin'), at(process.platform === 'win32' ? 'Bin' : 'moved')) }, // Elsewhere realpath may miss a new letter case.
    launch: { after: withdraw }, approval: { last: withdraw }, receipt: { last: () => save(...write.mock.calls[0]) },
  }[phase] ?? {};
  vi.spyOn(trust, 'pinTool').mockImplementationOnce(input => { before?.(); return trust.pinTool(input).finally(after); });
  for (const edit of [first, last]) measure.mockImplementationOnce(async () => { await edit?.(); return preview; });
  const holder = phase === 'final board read' && h.state.runExclusive(async () => {
    const queued = vi.spyOn(h.state.mutex, 'acquire');
    await vi.waitFor(() => expect(queued).toHaveBeenCalled());
    editTool();
  });
  release!(); await holder;
  expect(await pending).toEqual({ state: { reservation: 'cancelled', launch: 'cancelled', abort: 'cancelled', receipt: 'failed' }[phase] ?? 'refused' });
  expect(execute).toHaveBeenCalledTimes(held === 1 ? 0 : 1);
});

it.each([tool, 'other'])('projects only exact transient positions from authorized %s findings', async reported => {
  const { invoke } = await automatic(), task = h.state.getTask(owner.taskId)!;
  const step = { description: '', status: 'COMPLETED' as const, affectedFiles: ['first.ts'] };
  task.implementationPlan = [{ ...step, stepId: '1' },
    { ...step, stepId: '2', newFiles: ['added.ts'], modifiedFiles: ['last.ts', 'added.ts'] }];
  const item = { rule: 'SECRET', severity: 'error', message: '@workers SECRET', path: 'added.ts' };
  const findings = [{ ...item, range: { startLine: 12 } }, item, { ...item, severity: 'info' },
    { ...item, path: 'last.ts' }, { ...item, path: 'FIRST.ts' }, { ...item, path: 'first.ts' }];
  execute.mockResolvedValueOnce({ ...completed, stdout: Buffer.from(JSON.stringify({
    moeReport: 1, tool: reported, complete: true, coverage, findings })) });
  const result = await invoke();
  if (result.state !== 'fresh') throw Error(result.state);
  const { receipt, hints } = result, { invocationId } = receipt.key;
  const stored = fs.readFileSync(file(invocationId), 'utf8');
  expect(JSON.parse(stored).receipt).toEqual(receipt);
  expect(stored).not.toContain(path.basename(h.testDir));
  expect(receipt.key.milestone).toEqual(['preview', commit, measurement.digest]);
  expect(stored).not.toContain('hints');
  expect(stored + JSON.stringify(result)).not.toMatch(/SECRET|@workers|\.ts|worktrees/);
  await expect(read({ invocationId })).rejects.toThrow();
  expect(await read({ ...seat, invocationId })).toMatchObject({ advisory: true, outcome: 'completed' });
  const report = invocationSide(receipt).report!;
  expect(report.status).toBe(reported === tool ? 'complete' : 'malformed');
  const keys = report.findings.map(f => `${f.severity}:${f.fingerprint}`);
  expect(hints).toEqual(reported === tool ? {
    [keys[0]]: { step: 2, file: 2, line: 12 }, [keys[2]]: { step: 2, file: 2 },
    [keys[3]]: { step: 2, file: 3 }, [keys[5]]: { step: 1, file: 1 },
  } : {});
});
