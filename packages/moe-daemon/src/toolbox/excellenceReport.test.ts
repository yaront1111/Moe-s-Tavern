import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import * as accounts from '../accounts/accountCommand.js';
import * as basis from '../context/planReuseState.js';
import type { StateManager } from '../state/StateManager.js';
import { openAttempt, recordContextReceipt } from '../state/attemptStore.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { parseExcellenceSources, readExcellenceReport } from './excellenceReport.js';
import * as host from './host.js';
import * as invocation from './invocation.js';
import { parseToolboxManifest } from './manifest.js';
import { pinTool } from './trust.js';

const ids = Array.from({ length: 9 }, (_, i) => 'inv-' + i.toString(16).padStart(32, 'a'));
const [first] = ids;

it('selects nothing by default and copies up to eight distinct ids in order', () => {
  expect(parseExcellenceSources(undefined)).toEqual([]);
  expect(parseExcellenceSources([])).toEqual([]);
  const input = ids.slice(0, 8).reverse();
  const parsed = parseExcellenceSources(input);
  expect(parsed).toEqual(input);
  expect(parsed).not.toBe(input);
});

it.each([
  null, first, ids, [first, first], new Array(1), [first.replace('a', 'A')], [first.slice(0, -1)],
  [first + 'a'], [first, { scope: 'task', taskId: 'SECRET' }], [first, { workerId: 'SECRET' }],
  Object.assign([first], { scope: 'task', workerId: 'SECRET' }),
  Object.setPrototypeOf(new Array(1), [first]), Object.defineProperty([first], 0, { get: () => first }),
].map(raw => ({ raw })))('rejects invalid source list %# without echoing input', ({ raw }) => {
  expect(() => parseExcellenceSources(raw)).toThrow(expect.objectContaining({
    codeName: 'INVALID_INPUT', message: expect.not.stringMatching(/SECRET|aaaa/),
  }));
});

const signal = new AbortController().signal;
const seat = { scope: 'task', taskId: 'task-1', workerId: 'worker-1', attemptId: 'attempt-1', generation: 1, sessionId: 'seat' };
const revision = { planRevision: 1, approvedPlanRevision: 1 };
const commit = 'b'.repeat(40);
beforeEach(() => { vi.spyOn(basis, 'capturePlanSourceBasis').mockResolvedValue({ commit }); });
afterEach(() => { vi.restoreAllMocks(); });

async function loadProject(held = false) {
  const h = new ToolTestHarness();
  h.init();
  onTestFinished(() => h.cleanup());
  h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
  if (held) {
    h.createWorker({ currentTaskId: seat.taskId, status: 'CODING' });
    h.createTask({ ...revision, status: 'WORKING', assignedWorkerId: seat.workerId, title: 'SECRET task',
      reopenCount: 3, metrics: { reopenCount: 99, rejectCount: 2, agentToolCallCount: 7 } });
    h.createTask({ id: 'task-2', status: 'DONE', metrics: { wallClockMs: 123, executedStepCount: 5 } });
  }
  const { state } = h;
  await state.load();
  if (held) await state.runExclusive(async () => {
    await openAttempt(state, { ...seat, id: seat.attemptId, runnerId: 'runner', workspace: h.testDir });
    await recordContextReceipt(state, { ...seat, ...revision, packetId: 'sha256:' + '1'.repeat(64), view: 'default' });
  });
  return state;
}

const error = { rule: 'SECRET-rule', severity: 'error', message: 'SECRET message', path: 'src/private.ts' };
const coverage = { total: 1, checked: 1, skipped: 0 };
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

const waitForResult = (state: StateManager, request: object, expected = 'completed') => vi.waitFor(async () => {
  const result = await invocation.readToolInvocation(state, request);
  expect(result.outcome).toBe(expected);
  return result;
}, { interval: 5 });

async function invoke(state: StateManager, invocationId: string, options: {
  version?: string; task?: boolean; hold?: Promise<void>;
  complete?: boolean; coverage?: typeof coverage; findings?: typeof error[];
} = {}) {
  const { version = '1', task, hold, ...report } = options;
  const manifest = parseToolboxManifest(JSON.stringify({ protocol: 1, tools: [{
    id: 'lint', version, entry: { path: 'file.ts', sha256: createHash('sha256').digest('hex') },
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'], scope: { read: ['src'], write: [] },
    limits: { timeoutMs: 1000, maxOutputBytes: 262144, maxCpuSeconds: 1 },
  }] }));
  const project = state.project!, identity = manifest.tools[0].identity;
  const approvals = [{ project: project.id, tool: 'lint', identity }];
  Object.assign(project.settings, { checkEnvironments: ['vm'], toolbox: { approvals } });
  const pin = await pinTool({ project, projectRoot: state.projectPath, manifest, toolId: 'lint' });
  const request = { invocationId, ...(task ? seat : { scope: 'project' }) };
  await invocation.runToolInvocation(state, { ...request, tool: 'lint', identity, args: {} }, pin, async () => {
    await hold;
    return { outcome: 'completed', source: { commit, tree: 'c'.repeat(40) }, environment: 'vm', exitCode: report.findings?.length === 0 ? 0 : 1,
      stdout: Buffer.from(JSON.stringify({ moeReport: 1, tool: 'lint', complete: true, coverage, findings: [error], ...report })) };
  });
  return waitForResult(state, request, hold ? 'pending' : 'completed');
}

const emptyBoard = { taskCount: 0, doneCount: 0, avgWallClockMs: 0, firstPassApprovalPct: 0,
  avgReopenCount: 0, totalRejectCount: 0, totalExecutedStepCount: 0, totalToolCalls: 0 };
const board = { taskCount: 2, doneCount: 1, avgWallClockMs: 123, firstPassApprovalPct: 100,
  avgReopenCount: 1.5, totalRejectCount: 2, totalExecutedStepCount: 5, totalToolCalls: 7 };

it('keeps same-id boards separate and reads canonical reopens, not the stale mirror', async () => {
  const held = await loadProject(true), empty = await loadProject();
  expect(held.project!.id).toBe(empty.project!.id);
  for (const [state, expected] of [[held, board], [empty, emptyBoard]] as const) {
    expect(await readExcellenceReport(state, undefined, signal)).toEqual({
      board: expected, coverage: { selected: 0, complete: 0, unavailable: 0 }, groups: [], truncated: false,
      runtimes: [],
    });
  }
});

it.each(['SECRET', Infinity])('refuses invalid aggregate %# without echoing it', async rejectCount => {
  const state = await loadProject(true);
  Object.assign(state.getTask(seat.taskId)!.metrics!, { rejectCount });
  await expect(readExcellenceReport(state, [], signal)).rejects.toMatchObject({
    codeName: 'INVALID_STATE', message: expect.not.stringMatching(/SECRET|Infinity/),
  });
});

it('counts only authorized complete project diagnostics among seven unavailable sources', async () => {
  const state = await loadProject(true), other = await loadProject();
  const [valid, task, foreign, missing, stale, corrupt, pending, partial] = ids;
  const ok = await invoke(state, valid);
  await invoke(state, task, { task: true });
  await invoke(other, foreign);
  state.project!.settings.executionProfile = 'observe';
  await invoke(state, stale);
  state.project!.settings.executionProfile = 'legacy';
  await state.writeEntity('receipts/toolbox', corrupt, null);
  const incomplete = await invoke(state, partial, { complete: false });
  expect(incomplete.report).toMatchObject({ status: 'incomplete', findingCount: 1 });
  const hold = deferred();
  await invoke(state, pending, { hold: hold.promise });
  try {
    const batch = [task, foreign, missing, stale, corrupt, pending, partial, valid];
    expect(await readExcellenceReport(state, batch, signal)).toEqual({
      board, coverage: { selected: 8, complete: 1, unavailable: 7 }, truncated: false,
      runtimes: [{ identity: ok.identity, durationMs: ok.finishedAt! - ok.startedAt }],
      groups: [{ identity: ok.identity, ...ok.report!.findings[0], invocationCount: 1 }],
    });
  } finally {
    hold.release();
    await waitForResult(state, { scope: 'project', invocationId: pending });
  }
});

it('excludes skipped and zero coverage even with complete status, but counts a full report without findings', async () => {
  const state = await loadProject();
  const skipped = await invoke(state, first, { coverage: { total: 2, checked: 1, skipped: 1 } });
  const zero = await invoke(state, ids[1], { coverage: { total: 0, checked: 0, skipped: 0 } });
  expect([skipped.report?.status, zero.report?.status]).toEqual(['complete', 'complete']);
  const clean = await invoke(state, ids[2], { findings: [] });
  expect(await readExcellenceReport(state, ids.slice(0, 3), signal)).toEqual({
    board: emptyBoard, coverage: { selected: 3, complete: 1, unavailable: 2 }, groups: [], truncated: false,
    runtimes: [{ identity: clean.identity, durationMs: clean.finishedAt! - clean.startedAt }],
  });
});

it('counts distinct invocations per pin, severity and fingerprint, not duplicate rows', async () => {
  const state = await loadProject();
  const warning = { ...error, severity: 'warning' };
  const findings = [{ ...error, severity: 'info' }, error, error];
  const old = await invoke(state, first, { findings: [warning, ...findings] });
  await invoke(state, ids[1], { findings: [warning] });
  const current = await invoke(state, ids[2], { version: '2', findings });
  const fingerprint = old.report!.findings[0].fingerprint;
  const group = (identity: string, severity: string, invocationCount = 1) =>
    ({ identity, severity, fingerprint, invocationCount });
  const [low, high] = [old.identity, current.identity].sort();
  const report = await readExcellenceReport(state, [ids[2], first, ids[1]], signal);
  expect(report?.groups).toEqual([
    group(old.identity, 'warning', 2),
    group(low, 'error'), group(low, 'info'), group(high, 'error'), group(high, 'info'),
  ]);
});

it.each([32, 33])('ranks all %i groups before applying the display cap', async count => {
  const state = await loadProject();
  const findings = Array.from({ length: count }, (_, i) => ({ ...error, rule: String(i) }));
  const source = await invoke(state, first, { findings });
  const hashes = source.report!.findings.map(f => f.fingerprint);
  const sorted = [...hashes].sort();
  const last = sorted.pop()!;
  await invoke(state, ids[1], { findings: [findings[hashes.indexOf(last)]] });
  const report = await readExcellenceReport(state, ids.slice(0, 2), signal);
  expect(report?.groups.map(g => g.fingerprint)).toEqual([last, ...sorted.slice(0, 31)]);
  expect(report?.truncated).toBe(count > 32);
});

it('accepts 64 findings but discards the entire clipped projection of 65', async () => {
  const state = await loadProject();
  const rows = Array<typeof error>(64).fill(error);
  const full = await invoke(state, first, { findings: rows });
  const cut = await invoke(state, ids[1], { findings: [...rows, error] });
  expect(cut.report?.findings).toHaveLength(64);
  const groups = [{ identity: full.identity, ...full.report!.findings[0], invocationCount: 1 }];
  const runtimes = [{ identity: full.identity, durationMs: full.finishedAt! - full.startedAt }];
  expect(await readExcellenceReport(state, [first], signal)).toEqual({
    board: emptyBoard, coverage: { selected: 1, complete: 1, unavailable: 0 }, groups, runtimes, truncated: false,
  });
  expect(await readExcellenceReport(state, [first, ids[1]], signal)).toEqual({
    board: emptyBoard, coverage: { selected: 2, complete: 1, unavailable: 1 }, groups, runtimes, truncated: true,
  });
});

it('refuses a bad suffix and honors pre-cancellation before reading board or receipts', async () => {
  const state = await loadProject();
  const tasks = vi.spyOn(state.tasks, 'values'), read = vi.spyOn(invocation, 'readToolInvocation');
  await expect(readExcellenceReport(state, [first, seat], signal)).rejects.toMatchObject({ codeName: 'INVALID_INPUT' });
  await expect(readExcellenceReport(state, [first], AbortSignal.abort())).resolves.toBeNull();
  expect(tasks).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ['resolve', 2], ['reject', 2], ['resolve', 3], ['reject', 3],
] as const)('discards progress on late %s after cancelling read 2 of %i', async (action, count) => {
  const state = await loadProject(), controller = new AbortController();
  const done = await invoke(state, first);
  const gate = deferred();
  const read = vi.spyOn(invocation, 'readToolInvocation').mockResolvedValueOnce(done).mockImplementationOnce(async () => {
    await gate.promise;
    if (action === 'reject') throw new Error('SECRET');
    return { ...done, invocationId: ids[1] };
  });
  const batch = readExcellenceReport(state, ids.slice(0, count), controller.signal);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2), { interval: 5 });
  controller.abort();
  gate.release();
  await expect(batch).resolves.toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it('reads a copy with project scope only, without writes, execution, provider calls or raw details', async () => {
  const state = await loadProject(true);
  const ok = await invoke(state, first);
  await invoke(state, ids[1], { task: true });
  Object.assign(state.project!.settings, { apiKey: 'SECRET-key' });
  const snapshot = () => structuredClone([state.stateVersion, state.boardVersion, state.project, state.tasks,
    state.workers, state.attempts, state.candidates, state.reviews, state.checkRuns, state.receipts, state.proposals]);
  const before = snapshot();
  const read = vi.spyOn(invocation, 'readToolInvocation').mockRejectedValueOnce(new Error('SECRET error'));
  const effects = [
    vi.spyOn(state, 'writeEntity'), vi.spyOn(invocation, 'runToolInvocation'), vi.spyOn(host, 'createToolExecutor'),
    vi.spyOn(childProcess, 'spawn'), vi.spyOn(childProcess, 'fork'), vi.spyOn(childProcess, 'spawnSync'),
    vi.spyOn(childProcess, 'exec'), vi.spyOn(childProcess, 'execFile'), vi.spyOn(childProcess, 'execFileSync'),
    vi.spyOn(childProcess, 'execSync'),
    vi.spyOn(accounts, 'runAccountCommand'), vi.spyOn(globalThis, 'fetch'), vi.spyOn(Socket.prototype, 'connect'),
  ];
  for (const spy of effects) spy.mockImplementation(() => { throw new Error('unexpected side effect'); });
  // Named node:child_process imports otherwise bypass the default export spies.
  syncBuiltinESMExports();
  onTestFinished(syncBuiltinESMExports);
  const input = [ids[2], ids[1], first];
  const expected = input.map(invocationId => [state, { scope: 'project', invocationId }]);
  const batch = readExcellenceReport(state, input, signal);
  input.pop();
  const report = await batch;
  expect(read.mock.calls).toStrictEqual(expected);
  for (const spy of effects) expect(spy).not.toHaveBeenCalled();
  expect(snapshot()).toStrictEqual(before);
  expect(report).toStrictEqual({
    board, coverage: { selected: 3, complete: 1, unavailable: 2 }, truncated: false,
    runtimes: [{ identity: ok.identity, durationMs: ok.finishedAt! - ok.startedAt }],
    groups: [{ identity: ok.identity, ...ok.report!.findings[0], invocationCount: 1 }],
  });
  expect(JSON.stringify(report)).not.toMatch(/SECRET|settings|apiKey|moe-tools-test|private\.ts|worker-1|inv-/);
});
