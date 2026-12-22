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
import { readToolInvocation, runToolInvocation, type ToolExecutionResult, type ToolExecutor } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';
import { pinTool, type ToolPin } from './trust.js';

const h = new ToolTestHarness();
const invocationId = 'inv-' + 'a'.repeat(32);
const project = { scope: 'project', invocationId }, tool = 'lint';
const args = { name: 'SECRET', count: 2 };
const owner = { taskId: 'task-1', attemptId: 'attempt-1', generation: 1 };
const caller = { ...owner, workerId: 'worker-1', sessionId: 'seat' }, seat = { scope: 'task', ...caller };
const revision = { planRevision: 1, approvedPlanRevision: 1 };
const tree = 'c'.repeat(40), commit = 'b'.repeat(40);
const timeout: ToolExecutionResult = { outcome: 'timeout', environment: 'vm', source: { commit, tree }, exitCode: null, stdout: null };
const file = () => path.join(h.moePath, 'receipts/toolbox', invocationId + '.json');
const candidate = (id: string) => recordCandidate(h.state, { ...owner, id, treeSha: tree, baseRevision: commit, deliveryTarget: 'main', protectedEntries: [] });
const serve = (sessionId = seat.sessionId) => recordContextReceipt(h.state,
  { ...seat, ...revision, sessionId, packetId: 'sha256:' + '1'.repeat(64), view: 'default' });
let pin: ToolPin, finish: (result: ToolExecutionResult) => void;
const execute = vi.fn<ToolExecutor>(() => new Promise(resolve => { finish = resolve; }));
const run = (over = {}) => runToolInvocation(h.state, { ...project, tool, identity: pin.tool.identity, args, ...over }, pin, execute);
const read = (over = {}) => readToolInvocation(h.state, { ...project, ...over });
const refused = (over = {}, codeName = 'INVALID_INPUT') => expect(run(over)).rejects.toMatchObject({ codeName });

async function approve(over = {}) {
  const manifest = parseToolboxManifest(JSON.stringify({ protocol: 1, tools: [{
    id: tool, version: '1', entry: { path: 'file.ts', sha256: createHash('sha256').digest('hex') },
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'], scope: { read: ['src'], write: [] },
    arguments: [{ name: 'name', type: 'string' }, { name: 'count', type: 'integer' }],
    limits: { timeoutMs: 1000, maxOutputBytes: 262144, maxCpuSeconds: 1 }, ...over,
  }] }));
  const project = h.state.project!, approvals = [{ project: project.id, tool, identity: manifest.tools[0].identity }];
  Object.assign(project.settings, { checkEnvironments: ['vm'], toolbox: { approvals } });
  pin = await pinTool({ project, projectRoot: h.testDir, manifest, toolId: tool });
}
beforeEach(async () => {
  vi.spyOn(basis, 'capturePlanSourceBasis').mockImplementation(async () => h.state.mutex.isHeld() ? null : { commit });
  h.init(); h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
  h.createTask({ ...revision, assignedWorkerId: seat.workerId, status: 'WORKING' });
  await h.state.load();
  await openAttempt(h.state, { ...seat, id: seat.attemptId, runnerId: 'runner', workspace: h.testDir + '-work' });
  await serve(); await approve();
});
afterEach(() => { vi.restoreAllMocks(); execute.mockClear(); h.cleanup(); });

it('refuses identity drift, non-callable pins and caller-supplied evidence before any write', async () => {
  const write = vi.spyOn(h.state, 'writeEntity'), identity = pin.tool.identity;
  await approve({ version: '2' });
  for (const bad of [{ identity }, { tool: 'test' }, { result: {} }, { approved: true }, { exitCode: 0 },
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
  expect(evaluateDeliveryEvidence(h.state, task)).toEqual(before);
  expect(write.mock.calls.map(([kind]) => kind)).toEqual(['receipts/toolbox', 'receipts/toolbox']);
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
