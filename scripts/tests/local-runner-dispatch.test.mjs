// CQ-V04b check-dispatch.mjs, against scripted fakes: the /runner `call`, and a `runCheck` logging VM create/delete around onReady.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { dispatchFocusedChecks, landedRunCheck, owedChecks, runDispatchCli } from '../local-runner/check-dispatch.mjs';
import { runCheckJob } from '../local-runner/check-lifecycle.mjs';
import { checkEnvironment } from '../local-runner/check-evidence.mjs';
import { MAX_CHECK_TAIL_BYTES } from '../local-runner/check-session.mjs';
import { GUEST_RESOURCES } from '../local-runner/guest-bootstrap.mjs';
import { validateImport } from '../local-runner/source-snapshot.mjs';
import { admitCandidate } from '../local-runner/admission.mjs';
import { checkApprovedPatch, stageApprovedPatch } from '../local-runner/approved-patch.mjs';

const [TASK, TREE, ENV] = ['task-0123456789abcdef0123456789abcdef', 'a'.repeat(40), `check-env-${'e'.repeat(64)}`];
const SECRET = 'SENTINELKEYsentinelkeySENTINELKEYsentinelk';
const ENTRIES = [['scripts/check.sh', 1], ['test/a.test.mjs', 2], ['test/b/c.mjs', 3], ['testdata/x', 4], ['vitest.config.ts', 5]]
  .map(([path, n]) => ({ path, oid: String(n).repeat(40) }));
const UNIT = { id: 'unit', command: ' npm test ', scripts: ['scripts/check.sh'], assertionRoots: ['test'] };
const LINT = { id: 'lint', command: 'npm run lint', configs: ['vitest.config.ts'] };
const GATE_DEF = { id: 'gate', command: 'npm run gate' };
const UNIT_FRAME = { id: 'unit', command: 'npm test', protected: ENTRIES.slice(0, 3) };
const GATE_FRAME = { id: 'gate', command: 'npm run gate', protected: [] };
const fail = (code, codeName) => Object.assign(new Error(`Runner channel failed: ${code}. ${SECRET}`), { code, ...(codeName ? { codeName } : {}) });
const times = (n, make) => Array.from({ length: n }, make);
const [SNAP, DIRTY] = [{ tree: TREE, overlay: { entries: [] } }, { tree: TREE, overlay: { entries: [{ kind: 'file', path: 'peer-dirt' }] } }];

function context({ defs = [UNIT, GATE_DEF], bound = true, gate = 'npm run gate', scope = 'everyTask', final = false, autoCommit, envs = [ENV],
  plan = [2, 2], candidate = { id: 'cand-1', treeSha: TREE } } = {}) {
  return {
    project: { settings: { qualityGate: gate, qualityGateScope: scope, autoCommit, checkEnvironments: envs } },
    task: { id: TASK, isEpicFinal: final, executionContract: { requiredChecks: defs },
      ...(bound ? { requiredCheckSnapshot: { version: 1, revision: TREE, definitionDigest: 'd'.repeat(64), entries: ENTRIES } } : {}) },
    ...(candidate ? { currentCandidate: candidate } : {}),
    servedContext: { taskId: TASK, planRevision: plan[0], approvedPlanRevision: plan[1], attemptId: 'attempt-1', generation: 3 },
  };
}

// tools: per-tool scripted answers (a value, an Error to throw, or a function of args); runs: per-run results or Errors.
function harness(ctx, { tools = {}, runs = [], environment = ENV, ready = true } = {}) {
  const [events, inputs] = [[], []];
  const call = async (tool, args) => {
    events.push(['call', tool, structuredClone(args)]);
    if (tool === 'moe.get_context') return typeof ctx === 'function' ? ctx() : ctx;
    const next = typeof tools[tool]?.[0] === 'function' ? tools[tool].shift()(args) : tools[tool]?.shift();
    if (next instanceof Error) throw next;
    return { success: true, checkRun: { outcome: args.outcome }, ...await next }; // the daemon records the claimed outcome unless scripted
  };
  const runCheck = async input => {
    inputs.push(input);
    events.push(['create', structuredClone(input.check)]);
    try {
      if (!ready) return { outcome: 'infra-failure', exitCode: null, outputTail: '', environment: null, workspace: 'unverified', failure: 'CHECK_PROVISION_FAILED' };
      await input.onReady(environment);
      const result = runs.shift() ?? {};
      return result instanceof Error ? Promise.reject(result) : { outcome: 'passed', exitCode: 0, outputTail: 'ok', environment, workspace: 'intact', ...result };
    } finally { events.push(['delete']); }
  };
  return { events, inputs, call, runCheck,
    of: tool => events.filter(([kind, name]) => kind === 'call' && name === tool).map(event => event[2]),
    trace: () => events.map(([kind, name]) => (kind === 'call' ? name.slice(4) : kind)),
    frames: () => events.filter(([kind]) => kind === 'create').map(event => event[1]) };
}

const run = (h, extra = {}) => dispatchFocusedChecks({ taskId: TASK, snapshot: SNAP, call: h.call, runCheck: h.runCheck, ...extra });
// Every create has exactly one delete before the next create: never two VMs, never one left behind.
const assertPaired = h => {
  const vm = h.events.filter(([kind]) => kind === 'create' || kind === 'delete').map(([kind]) => kind);
  assert.deepEqual(vm, times(vm.length + (vm.length % 2), (_, index) => (index % 2 ? 'delete' : 'create')));
};

test('O: owedChecks mirrors the daemon rule from get_context', () => {
  assert.deepEqual(owedChecks(context({ defs: [UNIT, LINT], gate: '' })), [
    { checkId: 'unit', command: 'npm test', protected: ENTRIES.slice(0, 3), dependencies: [] },
    { checkId: 'lint', command: 'npm run lint', protected: [ENTRIES[4]], dependencies: [] }]);
  const gateOnly = [{ command: 'npm run gate', protected: [] }];
  assert.deepEqual(owedChecks(context({ bound: false, gate: ' npm run gate ' })), gateOnly);
  assert.deepEqual(owedChecks(context({ bound: false, scope: 'epicFinal', final: true })), gateOnly);
  assert.deepEqual(owedChecks(context({ defs: [UNIT], gate: 'npm test' })), [
    { checkId: 'unit', command: 'npm test', protected: ENTRIES.slice(0, 3), dependencies: [] }]);
  const configs = ['package-lock.json', 'pkg/package-lock.json', 'pkg', 'vitest.config.ts', 'xpackage-lock.json', 'a/package-lock.json.bak'];
  assert.deepEqual(owedChecks(context({ defs: [{ ...LINT, configs }], gate: '' })), [
    { checkId: 'lint', command: 'npm run lint', protected: [ENTRIES[4]], dependencies: ['.', 'pkg'] }]);
  for (const ctx of [context({ bound: false, scope: 'epicFinal' }), context({ bound: false, autoCommit: false }), context({ bound: false, gate: '   ' }),
    context({ plan: [3, 2] }), context({ plan: [2, null] })]) assert.deepEqual(owedChecks(ctx), []);
});

test('B: no candidate, a foreign snapshot tree or an unapproved revision dispatches nothing', async () => {
  const foreign = [{ ...SNAP, tree: 'b'.repeat(40) }, DIRTY, { tree: TREE }]; // another tree; checkout dirt on top; no overlay record
  for (const [ctx, code, snapshot] of [[context({ candidate: null }), 'RUNNER_NO_CANDIDATE'], ...foreign.map(s => [context(), 'RUNNER_SNAPSHOT_MISMATCH', s]),
    [context({ plan: [3, 2] }), 'RUNNER_PLAN_NOT_APPROVED'], [context({ bound: false, gate: '' }), 'RUNNER_NOTHING_OWED'],
    [context({ bound: false }), 'RUNNER_DEPENDENCIES_UNDECLARED'], [context({ defs: [UNIT] }), 'RUNNER_DEPENDENCIES_UNDECLARED']]) {
    const h = harness(ctx);
    assert.deepEqual(await run(h, snapshot ? { snapshot } : {}), { taskId: TASK, candidateId: ctx.currentCandidate?.id ?? null, results: [], stopped: { code } });
    assert.deepEqual(h.trace(), ['get_context']);
  }
});

test('C: malformed configs stop before any dispatch with a fixed context refusal', async () => {
  for (const configs of [null, {}, 'package-lock.json', [42]]) {
    const h = harness(context({ defs: [{ ...UNIT, configs }], gate: '' }));
    assert.deepEqual((await run(h)).stopped, { code: 'RUNNER_CONTEXT_INVALID' });
    assert.deepEqual(h.trace(), ['get_context']);
  }
});

test('H: each owed check is dispatched with its frozen frame, observed once, on its own VM', async () => {
  const [h, snapshot] = [harness(context()), { ...SNAP }];
  const summary = await run(h, { snapshot });
  assert.deepEqual(h.trace(), ['get_context', 'create', 'record_check_dispatch', 'delete', 'record_check_observation',
    'create', 'record_check_dispatch', 'delete', 'record_check_observation']);
  assert.deepEqual(h.frames(), [UNIT_FRAME, GATE_FRAME]);
  assert.deepEqual([h.inputs[0].snapshot === snapshot, h.inputs[0].owner], [true, { taskId: TASK, attemptId: 'attempt-1', generation: 3 }]);
  const [[d1, d2], [o1, o2]] = [h.of('moe.record_check_dispatch'), h.of('moe.record_check_observation')];
  for (const [d, o] of [[d1, o1], [d2, o2]]) {
    assert.match(d.id, /^dispatch-[0-9a-f]{32}$/);
    assert.match(o.id, /^check-[0-9a-f]{32}$/);
    assert.deepEqual(o, { id: o.id, dispatchId: d.id, exitCode: 0, outcome: 'passed', outputTail: 'ok', environment: ENV });
  }
  assert.deepEqual(d1, { id: d1.id, taskId: TASK, candidateId: 'cand-1', planRevision: 2, command: 'npm test', checkId: 'unit', environment: ENV });
  assert.deepEqual(d2, { id: d2.id, taskId: TASK, candidateId: 'cand-1', planRevision: 2, command: 'npm run gate', checkId: 'gate', environment: ENV });
  assert.notEqual(d1.id, d2.id);
  assert.deepEqual(summary, { taskId: TASK, candidateId: 'cand-1', results: [
    { checkId: 'unit', command: 'npm test', dispatchId: d1.id, outcome: 'passed' }, { checkId: 'gate', command: 'npm run gate', dispatchId: d2.id, outcome: 'passed' }] });
  assert.deepEqual([Object.isFrozen(summary), Object.isFrozen(summary.results[0])], [true, true]);
  assertPaired(h);
});

test('E: an environment outside settings.checkEnvironments is never dispatched and stops the run', async () => {
  for (const [envs, environment] of [[[ENV], 'unlisted'], [null, ENV], [['other'], ENV]]) {
    const h = harness(context({ envs }), { environment });
    assert.deepEqual(await run(h), { taskId: TASK, candidateId: 'cand-1', results: [], stopped: { code: 'RUNNER_ENVIRONMENT_NOT_APPROVED' } });
    assert.deepEqual(h.trace(), ['get_context', 'create', 'delete']);
  }
});

const WELL_FORMED = `moe-local-vm-v1:${'ab01'.repeat(16)}`;
test('E2: an unlisted environment of the fixed form is named in the stop; nothing is dispatched', async () => {
  const h = harness(context({ envs: [ENV] }), { environment: WELL_FORMED });
  const summary = await run(h);
  assert.deepEqual(summary, { taskId: TASK, candidateId: 'cand-1', results: [], stopped: { code: 'RUNNER_ENVIRONMENT_NOT_APPROVED', environment: WELL_FORMED } });
  assert.deepEqual(h.trace(), ['get_context', 'create', 'delete']);
  assert.deepEqual([Object.isFrozen(summary), Object.isFrozen(summary.stopped)], [true, true]);
});

test('E3: an unlisted environment of any other form stops with the code alone', async () => {
  const hex = 'ab01'.repeat(16);
  for (const [kind, environment] of [['wrong prefix', `moe-local-vm-v2:${hex}`], ['text before the prefix', `x moe-local-vm-v1:${hex}`],['uppercase hex', `moe-local-vm-v1:${hex.toUpperCase()}`],
    ['63 hex', `moe-local-vm-v1:${hex.slice(1)}`], ['65 hex', `moe-local-vm-v1:${hex}a`], ['trailing newline', `moe-local-vm-v1:${hex}\n`],
    ['control character', `moe-local-vm-v1:${hex.slice(1)}\x1b`], ['number', 7], ['null', null], ['object', { toString: () => WELL_FORMED }],
    ['String object', new String(WELL_FORMED)]]) {
    const h = harness(context({ envs: [ENV] }), { environment });
    assert.deepEqual((await run(h)).stopped, { code: 'RUNNER_ENVIRONMENT_NOT_APPROVED' }, kind);
    assert.deepEqual(h.trace(), ['get_context', 'create', 'delete'], kind);
  }
});

test('E4: the CLI line names the unlisted environment and exits 2', async t => {
  const log = [];
  const { exit, report } = await dispatchCli(await landedSeam(t, log, { remove: 'deleted' }), log, { ctx: context({ envs: [ENV] }) });
  assert.deepEqual([exit, report.stopped.code, report.stopped.environment], [2, 'RUNNER_ENVIRONMENT_NOT_APPROVED', JOB_ENV]);
});

test('F: a daemon refusal stops the run, naming its codeName, with no observation and no further check', async () => {
  const h = harness(context(), { tools: { 'moe.record_check_dispatch': [fail('RUNNER_TOOL_ERROR', 'CHECK_DEFINITION_NOT_APPROVED')] } });
  assert.deepEqual((await run(h)).stopped, { code: 'RUNNER_TOOL_ERROR', codeName: 'CHECK_DEFINITION_NOT_APPROVED' });
  assert.deepEqual(h.trace(), ['get_context', 'create', 'record_check_dispatch', 'delete']);
  // A racing coordinator already answered this dispatch: the loser reports the refusal and stops.
  const race = harness(context(), { tools: { 'moe.record_check_observation': [fail('RUNNER_TOOL_ERROR', 'CHECK_DISPATCH_ALREADY_OBSERVED')] } });
  const summary = await run(race);
  assert.deepEqual([summary.stopped, summary.results], [{ code: 'RUNNER_TOOL_ERROR', codeName: 'CHECK_DISPATCH_ALREADY_OBSERVED',
    dispatchId: race.of('moe.record_check_dispatch')[0].id }, []]);
  assert.deepEqual(race.trace(), ['get_context', 'create', 'record_check_dispatch', 'delete', 'record_check_observation']);
});

test('I: a pass is published only with an intact workspace; other outcomes pass through', async () => {
  for (const [result, outcome, exitCode] of [[{ workspace: 'changed' }, 'inconclusive', 0], [{ workspace: 'unverified' }, 'inconclusive', 0],
    [{ workspace: 'intact' }, 'passed', 0], [{ outcome: 'code-failure', exitCode: 1, workspace: 'unverified' }, 'code-failure', 1],
    [{ outcome: 'timeout', exitCode: null }, 'timeout', -1], [{ outcome: 'infra-failure', exitCode: null }, 'infra-failure', -1]]) {
    const h = harness(context({ gate: '' }), { runs: [result] });
    const [summary, [o]] = [await run(h), h.of('moe.record_check_observation')];
    assert.deepEqual([o.outcome, o.exitCode, summary.results[0].outcome, summary.stopped], [outcome, exitCode, outcome, undefined]);
  }
});

test('R: a lost dispatch or observation is retried with the same id; three transport failures stop the run', async () => {
  const h = harness(context({ defs: [UNIT], gate: '' }), { tools: { 'moe.record_check_dispatch': [fail('RUNNER_CALL_TIMEOUT'), { success: true, duplicate: true }],
    'moe.record_check_observation': [fail('RUNNER_DISCONNECTED'), {}] } });
  assert.equal((await run(h)).stopped, undefined);
  for (const tool of ['moe.record_check_dispatch', 'moe.record_check_observation']) assert.deepEqual(h.of(tool), times(2, () => h.of(tool)[0]));
  const lost = harness(context(), { tools: { 'moe.record_check_observation': times(3, () => fail('RUNNER_DISCONNECTED')) } });
  assert.deepEqual((await run(lost)).stopped, { code: 'RUNNER_OBSERVATION_UNRECORDED', dispatchId: lost.of('moe.record_check_dispatch')[0].id });
  assert.deepEqual(lost.of('moe.record_check_observation'), times(3, () => lost.of('moe.record_check_observation')[0]));
  assert.deepEqual(lost.frames(), [UNIT_FRAME]);
  const gone = harness(context(), { tools: { 'moe.record_check_dispatch': times(3, () => fail('RUNNER_DISCONNECTED')) } });
  assert.deepEqual((await run(gone)).stopped, { code: 'RUNNER_DISCONNECTED' });
  assert.deepEqual(gone.trace(), ['get_context', 'create', 'record_check_dispatch', 'record_check_dispatch', 'record_check_dispatch', 'delete']);
  for (const each of [lost, gone]) assertPaired(each);
});

test('Y: a retry-infra decision re-runs the same check with fresh ids, capped at 10 re-runs', async () => {
  const infra = { outcome: 'infra-failure', exitCode: null };
  const h = harness(context(), { runs: [infra, infra], tools: { 'moe.record_check_observation': [
    { success: true, repair: { action: 'retry-infra', attempt: 1, remaining: 1 } }, { success: true, repair: { action: 'escalate' } }] } });
  const summary = await run(h);
  assert.deepEqual(h.frames(), [UNIT_FRAME, UNIT_FRAME, GATE_FRAME]);
  const [d1, d2, d3] = h.of('moe.record_check_dispatch');
  assert.deepEqual([d1.id !== d2.id, { ...d2, id: d1.id }], [true, d1]);
  assert.equal(new Set(h.of('moe.record_check_observation').map(o => o.id)).size, 3);
  assert.deepEqual(summary.results.map(r => [r.command, r.dispatchId, r.outcome]),
    [['npm test', d1.id, 'infra-failure'], ['npm test', d2.id, 'infra-failure'], ['npm run gate', d3.id, 'passed']]);
  const loop = harness(context(), { tools: { 'moe.record_check_observation': times(20, () => () => ({ repair: { action: 'retry-infra' } })) } });
  const [capped, dispatches] = [await run(loop), loop.of('moe.record_check_dispatch')];
  assert.deepEqual([dispatches.length, loop.frames()], [11, times(11, () => UNIT_FRAME)]);
  assert.deepEqual(capped.stopped, { code: 'RUNNER_RETRY_LIMIT', dispatchId: dispatches[10].id });
  for (const each of [h, loop]) assertPaired(each);
});

test('V: a run that cannot be observed stops without inventing an observation, and no VM starts after a stop', async () => {
  const rejected = harness(context(), { runs: [Object.assign(new Error(SECRET), { code: 'CHECK_SESSION_X' })] });
  assert.deepEqual((await run(rejected)).stopped, { code: 'RUNNER_CHECK_FAILED', dispatchId: rejected.of('moe.record_check_dispatch')[0].id });
  assert.deepEqual(rejected.trace(), ['get_context', 'create', 'record_check_dispatch', 'delete']);
  const unready = harness(context(), { ready: false });
  assert.deepEqual((await run(unready)).stopped, { code: 'RUNNER_CHECK_FAILED', failure: 'CHECK_PROVISION_FAILED' });
  assert.deepEqual(unready.trace(), ['get_context', 'create', 'delete']);
  const controller = new AbortController();
  const aborted = harness(context(), { tools: { 'moe.record_check_observation': [() => { controller.abort(); return {}; }] } });
  assert.deepEqual((await run(aborted, { signal: controller.signal })).stopped, { code: 'RUNNER_ABORTED' });
  assert.deepEqual([aborted.inputs[0].signal === controller.signal, aborted.frames()], [true, [UNIT_FRAME]]);
  for (const each of [rejected, unready, aborted]) assertPaired(each);
});

test('K: the CLI prints one line of fixed codes and never an error message or the key', async () => {
  const ARGS = ['--project', '/srv/project', '--task', TASK, '--commit', TREE];
  const cli = async (deps, argv = ARGS) => {
    const [lines, state] = [[], { opened: 0, closed: 0 }];
    const open = async input => { state.opened += 1; assert.equal(input.projectPath, ARGS[1]); return { call: deps.call, close: () => { state.closed += 1; } }; };
    const exit = await runDispatchCli(argv, { write: text => lines.push(text), exportSnapshot: async () => DIRTY,
      loadRunCheck: async () => harness(null).runCheck, open, ...deps });
    assert.deepEqual([lines.length, lines[0].includes(SECRET), lines[0].endsWith('\n')], [1, false, true]);
    return { exit, report: JSON.parse(lines[0]), ...state };
  };
  const ok = await cli({ call: harness(context()).call });
  assert.deepEqual([ok.exit, ok.report.results.map(r => r.outcome), ok.opened, ok.closed], [0, ['passed', 'passed'], 1, 1]);
  const refused = await cli({ call: async () => { throw fail('RUNNER_TOOL_ERROR', 'TASK_NOT_FOUND'); } });
  assert.deepEqual([refused.exit, refused.report.stopped, refused.closed], [2, { code: 'RUNNER_TOOL_ERROR', codeName: 'TASK_NOT_FOUND' }, 1]);
  const red = harness(context({ gate: '' }), { runs: [{ outcome: 'code-failure', exitCode: 1 }] });
  assert.equal((await cli({ call: red.call, loadRunCheck: async () => red.runCheck })).exit, 2);
  assert.deepEqual((await cli({ open: async () => { throw fail('RUNNER_AUTH_REFUSED'); } })).report, { code: 'RUNNER_AUTH_REFUSED' });
  const exported = async error => (await cli({ exportSnapshot: async () => { throw error; } })).report;
  assert.deepEqual(await exported(Object.assign(new Error(SECRET), { code: 'EXPORT_COMMIT_INVALID' })), { code: 'EXPORT_COMMIT_INVALID' });
  assert.deepEqual(await exported(new Error(SECRET)), { code: 'RUNNER_DISPATCH_FAILED' });
  const missing = await cli({ loadRunCheck: async () => null });
  assert.deepEqual([missing.exit, missing.report, missing.opened], [2, { code: 'RUNNER_SEAM_UNAVAILABLE' }, 0]);
  for (const argv of [ARGS.slice(0, 4), ['--project', 'relative', ...ARGS.slice(2)], [...ARGS.slice(0, 5), 'HEAD'], [...ARGS, '--x'],
    ['--project', '/srv/\nproject', ...ARGS.slice(2)], ['--task', TASK, '--project', '/srv/project', '--commit', TREE]]) {
    const bad = await cli({}, argv);
    assert.deepEqual([bad.exit, bad.report, bad.opened], [2, { code: 'RUNNER_CLI_INPUT_INVALID' }, 0]);
  }
  const entry = spawnSync(process.execPath, [fileURLToPath(new URL('../local-runner/check-dispatch.mjs', import.meta.url)), '--project', 'relative'],
    { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.deepEqual([entry.status, entry.stdout, entry.stderr], [2, '{"code":"RUNNER_CLI_INPUT_INVALID"}\n', '']);
});

test('D: the real dispatch adapter binds only approved lockfiles, with no dependency default', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'moe-dispatch-'));
  const project = path.join(root, 'project'), previous = process.env.MOE_RUNNER_STATE_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.MOE_RUNNER_STATE_DIR; else process.env.MOE_RUNNER_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(project);
  process.env.MOE_RUNNER_STATE_DIR = path.join(root, 'state');
  const [sha256, imageHash, supervisorSha256, toolchainSha256] = ['1', '2', '3', '4'].map(c => c.repeat(64));
  const pairs = [['.', 'ROOT'], ['pkg', 'PKG']], digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const digest = digestOf(pairs), inputs = [], installed = [], lines = [];
  const snapshot = { version: 1, tree: TREE, overlay: validateImport([]), base: validateImport([
    ['package-lock.json', 'ROOT'], ['pkg/package-lock.json', 'PKG'], ['other/package-lock.json', 'OTHER']
  ].map(([path, bytes]) => ({ kind: 'file', path, executable: false, data: Buffer.from(bytes) }))) };
  const steps = {
    provision: async ({ ledger, owner }) => {
      const { instance } = await ledger.reserve(owner);
      return { provisioned: true, instance, bootstrapReady: true, failures: [], supervisorSha256,
        image: { source: { arch: 'arm64', sha256 }, provider: { imageHash } } };
    },
    toolchain: async () => ({ file: path.join(root, 'node.tar.xz'), sha256: toolchainSha256, size: 1, version: '24.22.2' }),
    dependencies: async input => {
      inputs.push({ lockfiles: input.lockfiles.map(({ dir, bytes }) => [dir, Buffer.from(bytes).toString()]), cpu: input.cpu });
      const digest = digestOf(inputs.at(-1).lockfiles);
      return { tree: { entries: [], digest }, digest };
    },
    installDependencies: async ({ tree }) => { installed.push(tree.digest); }, materialize: async () => {}, installToolchain: async () => {},
    session: async () => ({ outcome: 'passed', exitCode: 0, signal: null, outputTail: 'ok' }), verify: async () => 'intact', remove: async () => 'deleted',
  };
  const envOf = dependencyDigest => checkEnvironment({ sourceImageSha256: sha256, providerImageHash: imageHash, supervisorSha256,
    resources: GUEST_RESOURCES, toolchainSha256, dependencyDigest });
  const LOCKED = { id: 'unit', command: 'npm test', configs: ['package-lock.json', 'pkg/package-lock.json', 'vitest.config.ts'] };
  const PLAIN = { id: 'plain', command: 'python3 -m unittest' }, envs = [envOf(digest), envOf(null)];
  const h = harness(context({ defs: [LOCKED, PLAIN], gate: '', envs }));
  const exit = await runDispatchCli(['--project', project, '--task', TASK, '--commit', TREE], {
    open: async () => ({ call: h.call, close() {} }), exportSnapshot: async () => snapshot,
    loadRunCheck: dir => landedRunCheck(dir, steps), write: text => lines.push(text),
  });
  assert.deepEqual([exit, JSON.parse(lines[0]).results.map(r => r.outcome)], [0, ['passed', 'passed']], lines[0]);
  assert.deepEqual(h.of('moe.record_check_observation').map(o => o.outcome), ['passed', 'passed']);
  assert.deepEqual([inputs, installed], [[{ lockfiles: pairs, cpu: 'arm64' }], [digest]]);
  assert.deepEqual(h.of('moe.record_check_dispatch').map(d => d.environment), envs);
  let provisions = 0;
  const runCheck = await landedRunCheck(project, { provision: async () => { provisions += 1; throw fail('PROVISION_SENTINEL'); } });
  const input = { snapshot, check: { id: 'unit', command: 'npm test', protected: [] },
    owner: { taskId: TASK, attemptId: 'attempt-1', generation: 3 }, onReady: async () => {} };
  await assert.rejects(runCheck(input), { code: 'CHECK_JOB_INPUT_INVALID' });
  assert.equal(provisions, 0);
  assert.deepEqual([(await runCheck({ ...input, dependencies: [] })).failure, provisions], ['PROVISION_SENTINEL', 1]);
});

// task-12e89395 cleanup visibility: the real runCheckJob over injected, logged steps (remove settles as told), then dispatch.
const OWNER = { taskId: TASK, attemptId: 'attempt-1', generation: 3 };
const PASS = { outcome: 'passed', exitCode: 0, signal: null, outputTail: 'ok' };
const [IMG, PROV, SUP, TOOL] = ['1', '2', '3', '4'].map(c => c.repeat(64));
const JOB_ENV = checkEnvironment({ sourceImageSha256: IMG, providerImageHash: PROV, supervisorSha256: SUP, resources: GUEST_RESOURCES, toolchainSha256: TOOL,
  dependencyDigest: null });
const RESOLVES = Symbol('resolves');
const REMOVALS = [['deleted', 'deleted'], ['gone', 'delete-failed'], [fail('LIFECYCLE_STATE_UNKNOWN'), 'delete-failed']];
const reportOf = vm => ({ vm, failure: vm === 'delete-failed' ? 'CHECK_VM_DELETE_FAILED' : null });
function jobSteps(log, { remove = 'deleted', session = PASS, verify = 'intact', materialize = async () => {} } = {}) {
  return { provision: async ({ ledger, owner }) => { log.push('create'); return { provisioned: true, instance: (await ledger.reserve(owner)).instance,
    bootstrapReady: true, failures: [], supervisorSha256: SUP, image: { source: { arch: 'x64', sha256: IMG }, provider: { imageHash: PROV } } }; },
  toolchain: async () => ({ file: '/t', sha256: TOOL, size: 1, version: '24.22.2' }), materialize, installToolchain: async () => {},
  session: async input => { log.push('session'); return typeof session === 'function' ? session(input) : session; }, verify: async () => verify,
  remove: async () => {
    log.push('remove');
    await new Promise(setImmediate);
    try { if (remove instanceof Error) throw remove; return typeof remove === 'function' ? await remove() : remove; } finally { log.push('removed'); }
  } };
}
const jobInput = (log, changes = {}) => ({ platform: {}, owner: OWNER, cacheDir: '/c', supervisor: Buffer.from('s'), credential: Buffer.alloc(32, 7),
  ledger: { read: async () => null, reserve: async () => ({ instance: 'moe-check-1' }), update: async () => null, recordImage: async () => null },
  snapshot: { version: 1, tree: TREE, overlay: validateImport([]), base: validateImport([]) }, check: { id: 'unit', command: 'npm test', protected: [] },
  dependencies: [], budgetMs: 1_000, timeoutMs: 20, onReady: async () => { log.push('onReady'); }, onCleanup: report => { log.push(report); }, ...changes });
const settled = promise => promise.then(value => ({ value }), error => ({ error }));

test('CL1 runCheckJob tells onCleanup its settled delete once, after remove, and still rejects with onReady\'s own error', async () => {
  const [boom, frozen] = [new Error(SECRET), Object.freeze(new Error(SECRET))];
  const hooks = [[async () => {}], [async () => { throw boom; }, boom], [() => Promise.reject(null), null], [() => { throw SECRET; }, SECRET],
    [async () => { throw frozen; }, frozen], [() => new Promise(() => {}), 'timeout']];
  for (const [hook, thrown = RESOLVES] of hooks) {
    for (const [remove, vm] of REMOVALS) {
      const log = [];
      const end = await settled(runCheckJob(jobInput(log, { onReady: env => { log.push('onReady'); return hook(env); } }), jobSteps(log, { remove })));
      const reports = log.filter(entry => typeof entry !== 'string');
      assert.deepEqual([reports, log.slice(-3), Object.isFrozen(reports[0]), log.includes('session')],
        [[reportOf(vm)], ['remove', 'removed', reports[0]], true, thrown === RESOLVES], `${String(thrown)} ${vm}`);
      assert.deepEqual(Object.keys(end), [thrown === RESOLVES ? 'value' : 'error']);
      if (thrown === RESOLVES) assert.deepEqual([end.value.vm, end.value.outcome], [vm, vm === 'deleted' ? 'passed' : 'inconclusive']);
      else if (thrown === 'timeout') assert.deepEqual([end.error.code, end.error.message], ['CHECK_READY_TIMEOUT', 'Check job failed: CHECK_READY_TIMEOUT.']);
      else assert.equal(end.error, thrown);
    }
  }
});

test('CL2 a throwing, rejecting or never-settling onCleanup changes nothing; an invalid one, or an abort, refuses before any step', async () => {
  const [unhandled, boom] = [[], new Error('hook')];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const onCleanup of [() => { throw new Error(SECRET); }, async () => { throw new Error(SECRET); }, () => new Promise(() => {}),
      () => ({ then() { throw new Error(SECRET); } }), () => Object.defineProperty({}, 'then', { get() { throw new Error(SECRET); } })]) {
      for (const [onReady, thrown = RESOLVES] of [[async () => {}], [async () => { throw boom; }, boom]]) {
        const log = [];
        const end = await settled(runCheckJob(jobInput(log, { onCleanup, onReady }), jobSteps(log, { remove: 'gone' })));
        assert.deepEqual([end.error ?? RESOLVES, end.value?.vm, log.filter(entry => entry === 'removed').length], [thrown, thrown === RESOLVES ? 'delete-failed' : undefined, 1]);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  } finally { process.off('unhandledRejection', onUnhandled); }
  assert.deepEqual(unhandled, []);
  for (const changes of [{ onCleanup: null }, { onCleanup: 'x' }, { onCleanup: {} }, { signal: AbortSignal.abort() }]) {
    const log = [];
    await assert.rejects(runCheckJob(jobInput(log, changes), jobSteps(log)), { code: changes.signal ? 'CHECK_ABORTED' : 'CHECK_JOB_INPUT_INVALID' });
    assert.deepEqual(log, []);
  }
});

const JOB_SNAP = { version: 1, tree: TREE, overlay: validateImport([]), base: validateImport([]) };
const DIAG = 'RUNNER_VM_DELETE_FAILED: VM cleanup was not confirmed; no further checks will be launched.';
const [FAILED, DELETED] = [reportOf('delete-failed'), reportOf('deleted')];
// The real landedRunCheck over jobSteps, its ledger in a temp state dir outside the project.
async function landedSeam(t, log, steps) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'moe-cleanup-')), previous = process.env.MOE_RUNNER_STATE_DIR;
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'project'));
  process.env.MOE_RUNNER_STATE_DIR = path.join(root, 'state');
  try { return await landedRunCheck(path.join(root, 'project'), jobSteps(log, steps)); } finally {
    if (previous === undefined) delete process.env.MOE_RUNNER_STATE_DIR; else process.env.MOE_RUNNER_STATE_DIR = previous;
  }
}
// runDispatchCli over the scripted daemon, its calls logged among the VM steps; one JSON line with no secret or escape byte.
async function dispatchCli(runCheck, log, { ctx = context({ envs: [JOB_ENV] }), tools, stopFile, signal } = {}) {
  const [h, lines] = [harness(ctx, { tools }), []];
  const call = async (tool, args) => { log.push(tool.slice(4)); return h.call(tool, args); };
  const argv = ['--project', '/srv/project', '--task', TASK, '--commit', TREE, ...(stopFile ? ['--stop-file', stopFile] : [])];
  const exit = await runDispatchCli(argv, { open: async () => ({ call, close() {} }), signal, pollMs: 20,
    exportSnapshot: async () => JOB_SNAP, loadRunCheck: async () => runCheck, write: text => lines.push(text) });
  assert.deepEqual([lines.length, /SENTINEL|\x1b/.test(lines[0])], [1, false]);
  return { exit, report: JSON.parse(lines[0]), h };
}
const RAN = ['get_context', 'create', 'record_check_dispatch', 'session', 'remove', 'removed', 'record_check_observation'];
const UNREADY = ['get_context', 'create', 'remove', 'removed'];
const retryInfra = () => ({ success: true, repair: { action: 'retry-infra' } });
const lost = n => times(n, () => fail('RUNNER_DISCONNECTED'));

test('CD1 a known failed delete stops the whole dispatch: observed once, never passed, with the fixed diagnostic, and in the CLI report', async t => {
  const infra = { outcome: 'infra-failure', exitCode: null, signal: null, outputTail: 'boom' };
  const red = { outcome: 'code-failure', exitCode: 1, signal: null, outputTail: 'red\n' };
  const timedOut = { outcome: 'timeout', exitCode: null, signal: null, outputTail: '' };
  for (const [label, steps, tools, trace, observed, stop] of [
    ['infra + retry-infra', { session: infra }, { 'moe.record_check_observation': [retryInfra] }, RAN, ['infra-failure', -1, `boom\n${DIAG}`], {}],
    ['passed + intact', {}, {}, RAN, ['inconclusive', 0, `ok\n${DIAG}`], {}],
    ['code-failure', { session: red, remove: fail('LIFECYCLE_STATE_UNKNOWN') }, {}, RAN, ['code-failure', 1, `red\n${DIAG}`], {}],
    ['timeout', { session: timedOut }, {}, RAN, ['timeout', -1, DIAG], {}],
    ['observation lost', {}, { 'moe.record_check_observation': lost(3) }, [...RAN, 'record_check_observation', 'record_check_observation'],
      ['inconclusive', 0, `ok\n${DIAG}`], { causeCode: 'RUNNER_OBSERVATION_UNRECORDED' }],
    ['observation refused', {}, { 'moe.record_check_observation': [fail('RUNNER_TOOL_ERROR', 'CHECK_DISPATCH_ALREADY_OBSERVED')] }, RAN,
      ['inconclusive', 0, `ok\n${DIAG}`], { causeCode: 'RUNNER_TOOL_ERROR', codeName: 'CHECK_DISPATCH_ALREADY_OBSERVED' }],
  ]) {
    const log = [];
    const { exit, report, h } = await dispatchCli(await landedSeam(t, log, { remove: 'gone', ...steps }), log, { tools });
    const [[d], observations] = [h.of('moe.record_check_dispatch'), h.of('moe.record_check_observation')];
    assert.deepEqual([exit, log, observations.map(o => [o.outcome, o.exitCode, o.outputTail])], [2, trace, times(observations.length, () => observed)], label);
    assert.equal(new Set(observations.map(o => o.id)).size, 1, label);
    const recorded = stop.causeCode ? [] : [{ checkId: 'unit', command: 'npm test', dispatchId: d.id, outcome: observed[0], ...FAILED }];
    assert.deepEqual(report.results, recorded, label);
    assert.deepEqual(report.stopped, { ...stop, code: 'RUNNER_VM_DELETE_FAILED', dispatchId: d.id, ...FAILED }, label);
  }
});

test('CD2 a deleted VM with an unverified workspace is ordinary inconclusive: its own tail, no stop, later checks still run', async t => {
  const log = [];
  const { exit, report, h } = await dispatchCli(await landedSeam(t, log, { verify: 'unverified' }), log);
  const [[d1, d2], observations] = [h.of('moe.record_check_dispatch'), h.of('moe.record_check_observation')];
  assert.deepEqual([exit, log, observations.map(o => [o.outcome, o.outputTail])], [2, [...RAN, ...RAN.slice(1)], [['inconclusive', 'ok'], ['inconclusive', 'ok']]]);
  assert.deepEqual(report, { taskId: TASK, candidateId: 'cand-1', results: [{ checkId: 'unit', command: 'npm test', dispatchId: d1.id, outcome: 'inconclusive', ...DELETED },
    { checkId: 'gate', command: 'npm run gate', dispatchId: d2.id, outcome: 'inconclusive', ...DELETED }] });
});

test('CD3 a run rejected before its dispatch is accepted reports the failed delete with its cause, and never an observation', async t => {
  for (const [label, ctx, tools, trace, cause] of [
    ['unlisted environment', context({ envs: [ENV] }), () => ({}), UNREADY, { causeCode: 'RUNNER_ENVIRONMENT_NOT_APPROVED', environment: JOB_ENV }],
    ['dispatch refused', undefined, () => ({ 'moe.record_check_dispatch': [fail('RUNNER_TOOL_ERROR', 'CHECK_DEFINITION_NOT_APPROVED')] }),
      ['get_context', 'create', 'record_check_dispatch', 'remove', 'removed'], { causeCode: 'RUNNER_TOOL_ERROR', codeName: 'CHECK_DEFINITION_NOT_APPROVED' }],
  ]) {
    for (const [remove, cleanup] of [['gone', FAILED], ['deleted', DELETED]]) {
      const log = [];
      const { exit, report } = await dispatchCli(await landedSeam(t, log, { remove }), log, { ctx, tools: tools() });
      const { causeCode, ...rest } = cause;
      const stopped = cleanup === FAILED ? { ...cause, code: 'RUNNER_VM_DELETE_FAILED', ...FAILED } : { ...rest, code: causeCode, ...DELETED };
      assert.deepEqual([exit, log, report.results, report.stopped], [2, trace, [], stopped], `${label} ${remove}`);
    }
  }
});

test('CD4 deleted infra failures still follow the daemon\'s retries with fresh ids and the cap; a failed delete before any dispatch keeps the job\'s code', async t => {
  const log = [], infra = { outcome: 'infra-failure', exitCode: null, signal: null, outputTail: 'boom' };
  const { report, h } = await dispatchCli(await landedSeam(t, log, { session: infra }), log, { tools: { 'moe.record_check_observation': times(20, () => retryInfra) } });
  const dispatches = h.of('moe.record_check_dispatch');
  assert.deepEqual([log.filter(entry => entry === 'create').length, new Set(dispatches.map(d => d.id)).size, report.stopped],
    [11, 11, { code: 'RUNNER_RETRY_LIMIT', dispatchId: dispatches[10].id }]);
  assert.deepEqual(report.results.map(r => [r.outcome, r.vm, r.failure]), times(11, () => ['infra-failure', 'deleted', null]));
  for (const [remove, stopped] of [['gone', { code: 'RUNNER_VM_DELETE_FAILED', causeCode: 'CHECK_MATERIALIZE_FAILED', ...FAILED }],
    ['deleted', { code: 'RUNNER_CHECK_FAILED', vm: 'deleted', failure: 'CHECK_MATERIALIZE_FAILED' }]]) {
    const unready = [];
    const { exit, report: summary } = await dispatchCli(await landedSeam(t, unready, { remove, materialize: async () => { throw new Error(SECRET); } }), unready);
    assert.deepEqual([exit, unready, summary.results, summary.stopped], [2, UNREADY, [], stopped], remove);
  }
});

test('CD5 a dispatch answered after the readiness timeout resumes nothing, and two simultaneous dispatches keep their own cleanup', async t => {
  let release;
  const [log, late] = [[], new Promise(resolve => { release = resolve; })];
  const short = ({ onOutput: _, ...input }) => runCheckJob({ ...jobInput(log), ...input, timeoutMs: 30 }, jobSteps(log, { remove: 'gone' }));
  const { exit, report } = await dispatchCli(short, log, { tools: { 'moe.record_check_dispatch': [() => late] } });
  release({ success: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([exit, report.results, report.stopped], [2, [], { code: 'RUNNER_VM_DELETE_FAILED', causeCode: 'RUNNER_CHECK_FAILED', ...FAILED }]);
  assert.deepEqual(log, ['get_context', 'create', 'record_check_dispatch', 'remove', 'removed']);
  const [failing, clean] = [[], []];
  const seams = [await landedSeam(t, failing, { remove: 'gone' }), await landedSeam(t, clean)];
  const [a, b] = await Promise.all([dispatchCli(seams[0], failing), dispatchCli(seams[1], clean)]);
  assert.deepEqual([a.exit, a.report.stopped.code, failing.filter(e => e === 'create').length], [2, 'RUNNER_VM_DELETE_FAILED', 1]);
  assert.deepEqual([b.exit, b.report.stopped, clean, b.report.results.map(r => [r.outcome, r.vm])],
    [0, undefined, [...RAN, ...RAN.slice(1)], [['passed', 'deleted'], ['passed', 'deleted']]]);
});

test('CD7 a dispatch answered after the CLI closed its /runner channel opens no other one: every channel opened is closed', async () => {
  let release;
  const [log, late, channels, lines] = [[], new Promise(resolve => { release = resolve; }), [], []];
  const open = async () => { // a real channel's shape: once closed, its calls reject RUNNER_DISCONNECTED
    const channel = { closed: false, close() { channel.closed = true; }, async call(tool) {
      if (tool === 'moe.record_check_dispatch' && channels.length === 1) await late;
      if (channel.closed) throw fail('RUNNER_DISCONNECTED');
      return tool === 'moe.get_context' ? context({ envs: [JOB_ENV] }) : { success: true };
    } };
    channels.push(channel);
    return channel;
  };
  const short = ({ onOutput: _, ...input }) => runCheckJob({ ...jobInput(log), ...input, timeoutMs: 30 }, jobSteps(log));
  const exit = await runDispatchCli(['--project', '/srv/project', '--task', TASK, '--commit', TREE],
    { open, exportSnapshot: async () => JOB_SNAP, loadRunCheck: async () => short, write: text => lines.push(text) });
  release();
  await new Promise(resolve => setTimeout(resolve, 50)); // the late answer's same-id retries run now
  assert.deepEqual([exit, JSON.parse(lines[0]).stopped?.code], [2, 'RUNNER_CHECK_FAILED']);
  assert.deepEqual(channels.map(channel => channel.closed), [true]);
});

test('CD6 hostile or conflicting cleanup metadata fails closed with fixed codes; a huge multibyte tail keeps the diagnostic within the cap', async t => {
  const [intact, throwing] = [{ ...PASS, workspace: 'intact' }, new Proxy({}, { get: (_, key) => { if (key !== 'then') throw new Error(SECRET); } })];
  const seam = (cleanup, result) => async ({ onReady, onCleanup }) => {
    await onReady(JOB_ENV);
    onCleanup(cleanup);
    if (result instanceof Error) throw result;
    return result;
  };
  const stop = { code: 'RUNNER_VM_DELETE_FAILED', ...FAILED }, after = { ...stop, causeCode: 'RUNNER_CHECK_FAILED' }, diagnosed = [['inconclusive', `ok\n${DIAG}`]];
  for (const [label, cleanup, result, observed, stopped] of [['result says failed', DELETED, { ...intact, ...FAILED }, diagnosed, stop],
    ['report says failed', FAILED, { ...intact, ...DELETED }, diagnosed, stop], ['unreadable report', throwing, intact, diagnosed, stop],
    ['unreadable result', DELETED, throwing, [], after], ['rejects with a secret', FAILED, Object.assign(new Error(`${SECRET}\x1b[31m`), { code: '\x1b[31mX' }), [], after],
    ['unreadable outcome', DELETED, Object.defineProperty({ ...DELETED }, 'outcome', { get() { throw new Error(SECRET); } }), [], { code: 'RUNNER_CHECK_FAILED', ...DELETED }],
    ['unknown values', { vm: 'evil', failure: `${SECRET} x` }, { ...intact, vm: 'gone', failure: 'lower' }, [['passed', 'ok'], ['passed', 'ok']], undefined]]) {
    const { report, h } = await dispatchCli(seam(cleanup, result), []);
    const ids = h.of('moe.record_check_dispatch').map(d => d.id);
    assert.deepEqual([ids.length, h.of('moe.record_check_observation').map(o => [o.outcome, o.outputTail]), report.stopped],
      [stopped ? 1 : 2, observed, stopped && { ...stopped, dispatchId: ids[0] }], label);
  }
  const [log, big] = [[], `${'€'.repeat(8_000)}z`]; // the cut lands inside a '€'
  const { h } = await dispatchCli(await landedSeam(t, log, { remove: 'gone', session: { ...PASS, outputTail: big } }), log);
  const [{ outputTail }] = h.of('moe.record_check_observation'), kept = outputTail.slice(0, -DIAG.length - 1), size = Buffer.byteLength(outputTail);
  assert.deepEqual([outputTail.endsWith(`z\n${DIAG}`), big.endsWith(kept), kept[0], size <= MAX_CHECK_TAIL_BYTES, size > MAX_CHECK_TAIL_BYTES - 3],
    [true, true, '€', true, true]);
});

// EX-04b: the runner forwards a report's bytes and believes only the outcome the daemon recorded.
const ONE_CHECK = () => context({ defs: [UNIT], gate: '', envs: [JOB_ENV] });
test('DR1 a check whose stdout is a report sends it with its observation, whatever the outcome; any other output sends no new key', async t => {
  const text = ' {\n"moeReport" : 1, "tool": "é€😀"}\n', bytes = Buffer.from(text), SENT = 262_145; // the daemon's MAX_REPORT_BYTES plus one
  const [red, timedOut] = [{ ...PASS, outcome: 'code-failure', exitCode: 1 }, { ...PASS, outcome: 'timeout', exitCode: null }];
  const split = [['stdout', bytes.subarray(0, 5)], ['stderr', Buffer.from('warn')], ['stdout', bytes.subarray(5, -5)], ['stdout', bytes.subarray(-5)]];
  const indented = Buffer.from('{\u2003"moeReport":1}');
  const big = Buffer.from(`{"moeReport":1,"tool":"${'x'.repeat(2 * SENT)}`);
  const padding = times(3, () => ['stdout', Buffer.alloc(100_000, ' ')]);
  for (const [label, ended, frames, report] of [['passed', PASS, split, text], ['code-failure', red, split, text], ['timeout', timedOut, split, text],
    ['split UTF-8 whitespace', PASS, [['stdout', indented.subarray(0, 2)], ['stdout', indented.subarray(2)]], indented.toString()],
    ['over the cap', PASS, times(6, (_, at) => ['stdout', big.subarray(at * 100_000, (at + 1) * 100_000)]), big.toString('utf8', 0, SENT)],
    ['prefix past the cap', PASS, [...padding, ...split], ' '.repeat(SENT)],
    ['different key past the cap', PASS, [...padding, ['stdout', Buffer.from('{"moe Report":1}')]]],
    ['stderr only', PASS, [['stderr', bytes]]], ['after an npm banner', PASS, [['stdout', Buffer.from('\n> x@1.0.0 lint\n> node lint.mjs\n\n')], ['stdout', bytes]]],
    ['plain text', PASS, [['stdout', Buffer.from('ok "moeReport": 1\n')]]], ['no output', PASS, []]]) {
    const log = [], session = ({ onOutput }) => { for (const frame of frames) onOutput(...frame); return ended; };
    const { h } = await dispatchCli(await landedSeam(t, log, { session }), log, { ctx: ONE_CHECK() });
    const [[{ id: dispatchId }], [o, ...more]] = [h.of('moe.record_check_dispatch'), h.of('moe.record_check_observation')];
    assert.deepEqual([o, more], [{ id: o.id, dispatchId, exitCode: ended.exitCode ?? -1, outcome: ended.outcome, outputTail: 'ok', environment: JOB_ENV,
      ...(report === undefined ? {} : { report }) }, []], label);
  }
});

test('DR2 the CLI prints and exits on the recorded outcome: a pass recorded inconclusive, or answered without a run, exits 2', async t => {
  for (const checkRun of [{ outcome: 'inconclusive' }, undefined]) {
    const { exit, report, h } = await dispatchCli(await landedSeam(t, [], {}), [], { ctx: ONE_CHECK(), tools: { 'moe.record_check_observation': [{ checkRun }] } });
    assert.deepEqual([exit, h.of('moe.record_check_observation').map(o => o.outcome), report.results.map(r => r.outcome), report.stopped],
      [2, ['passed'], ['inconclusive'], undefined]);
  }
});

test('DR3 without onOutput the landed runCheck gives its session no such key', async t => {
  const seen = [], runCheck = await landedSeam(t, [], { session: input => { seen.push('onOutput' in input); return PASS; } });
  await runCheck({ snapshot: JOB_SNAP, check: UNIT_FRAME, dependencies: [], owner: OWNER, onReady: async () => {} });
  assert.deepEqual(seen, [false]);
});

// task-e444f6ae: `--stop-file <absolute path>`, moe-agent.ps1's Windows stop. The file appearing aborts like SIGINT/SIGTERM.
const stopDir = async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moe-stop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const abortOf = signal => new Promise((resolve, reject) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(() => reject(new Error('no abort within 3 s')), 3_000);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});
const INFRA = { outcome: 'infra-failure', exitCode: null, signal: null, outputTail: '' };

test('S1: --stop-file <absolute path> is an optional last pair; every other shape is refused before anything opens', async t => {
  const ARGS = ['--project', '/srv/project', '--task', TASK, '--commit', TREE], absent = path.join(await stopDir(t), 'never.stop');
  const cli = async argv => {
    const [lines, state] = [[], { opened: 0, loaded: 0 }];
    const exit = await runDispatchCli(argv, { write: text => lines.push(text), exportSnapshot: async () => SNAP, pollMs: 20,
      loadRunCheck: async () => { state.loaded += 1; return harness(null).runCheck; },
      open: async () => { state.opened += 1; return { call: harness(context()).call, close() {} }; } });
    assert.equal(lines.length, 1);
    return [exit, JSON.parse(lines[0]), state];
  };
  const shape = ([exit, report, state]) => [exit, state, { ...report, results: report.results.map(r => ({ ...r, dispatchId: typeof r.dispatchId })) }];
  const plain = shape(await cli(ARGS));
  assert.deepEqual([plain[0], plain[1], plain[2].results.map(r => r.outcome)], [0, { opened: 1, loaded: 1 }, ['passed', 'passed']]);
  assert.deepEqual(shape(await cli([...ARGS, '--stop-file', absent])), plain);
  for (const argv of [[...ARGS, '--stop-file'], [...ARGS, '--stop-file', 'relative.stop'], [...ARGS, '--stop-file', ''],
    [...ARGS, '--stop-file', `${absent}\n`], [...ARGS, '--stop-file', `${absent}\x7f`], [...ARGS, '--stopfile', absent],
    [...ARGS, '--stop-file', absent, 'x'], [...ARGS, '--stop-file', absent, '--stop-file', absent], ['--stop-file', absent, ...ARGS]]) {
    assert.deepEqual(await cli(argv), [2, { code: 'RUNNER_CLI_INPUT_INVALID' }, { opened: 0, loaded: 0 }], JSON.stringify(argv));
  }
});

test('S2: a stop mid-run, by the file or the entry\'s signal, deletes the VM before the CLI resolves and launches no later check', async t => {
  const dir = await stopDir(t);
  for (const [label, injected, byFile] of [['file, with the entry signal', true, true], ['file alone', false, true], ['entry signal', true, false]]) {
    const [log, stopFile, controller] = [[], path.join(dir, `${label.replace(/\W+/g, '-')}.stop`), new AbortController()];
    const session = async ({ signal }) => {
      await new Promise(resolve => setTimeout(resolve, 120)); // six 20 ms polls with the file still absent
      log.push(`aborted:${signal.aborted}`);
      if (byFile) await writeFile(stopFile, ''); else controller.abort();
      await abortOf(signal);
      return INFRA;
    };
    const { exit, report, h } = await dispatchCli(await landedSeam(t, log, { session }), log, { stopFile, ...(injected ? { signal: controller.signal } : {}) });
    assert.deepEqual([exit, log, report.stopped], [2, [...RAN.slice(0, 4), 'aborted:false', ...RAN.slice(4)], { code: 'RUNNER_ABORTED' }], label);
    assert.deepEqual(report.results, [{ checkId: 'unit', command: 'npm test', dispatchId: h.of('moe.record_check_dispatch')[0].id,
      outcome: 'infra-failure', ...DELETED }], label);
  }
});

test('S3: a stop file that already exists at start launches no VM', async t => {
  const [log, stopFile] = [[], path.join(await stopDir(t), 'early.stop')];
  await writeFile(stopFile, '');
  const { exit, report } = await dispatchCli(await landedSeam(t, log, {}), log, { stopFile });
  assert.deepEqual([exit, log, report], [2, ['get_context'], { taskId: TASK, candidateId: 'cand-1', results: [], stopped: { code: 'RUNNER_ABORTED' } }]);
});

test('S4: the real entry, its stop file never created, exits by itself with one fixed-code line: the watch never holds the process', async t => {
  const root = await stopDir(t);
  await mkdir(path.join(root, 'project'));
  const env = { PATH: process.env.PATH, MOE_RUNNER_STATE_DIR: path.join(root, 'state'), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const entry = spawnSync(process.execPath, [fileURLToPath(new URL('../local-runner/check-dispatch.mjs', import.meta.url)), '--project', path.join(root, 'project'),
    '--task', TASK, '--commit', TREE, '--stop-file', path.join(root, 'never.stop')], { encoding: 'utf8', timeout: 20_000, env });
  assert.deepEqual([entry.error, entry.signal, entry.status, entry.stderr], [undefined, null, 2, '']);
  assert.match(entry.stdout, /^\{"code":"[A-Z][A-Z0-9_]*"\}\n$/);
});

// task-2acbdbdd: the entry keeps both signal listeners, so a later SIGINT or SIGTERM during the VM delete is ignored, never Node's
// default exit. The child runs the exported entry over fakes. Its VM holds the process from create to removed (signal listeners
// never do), and its delete lasts until the test closes the child's stdin, which happens only after the later signals are sent.
const ENTRY_DRIVER = `import { runDispatchEntry } from ${JSON.stringify(new URL('../local-runner/check-dispatch.mjs', import.meta.url).href)};
const say = line => process.stderr.write(line + '\\n');
const call = async (tool, args) => (tool === 'moe.get_context' ? ${JSON.stringify(context())} : { success: true, checkRun: { outcome: args.outcome } });
const runCheck = async ({ onReady, onCleanup, signal }) => {
  say('create');
  const vm = setInterval(() => {}, 1_000);
  try {
    await onReady(${JSON.stringify(ENV)});
    say('session');
    await new Promise(resolve => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })));
    return { outcome: 'infra-failure', exitCode: null, outputTail: '', workspace: 'unverified' };
  } finally {
    say('remove');
    await new Promise(resolve => process.stdin.on('end', resolve).resume());
    clearInterval(vm);
    onCleanup({ vm: 'deleted', failure: null });
    say('removed');
  }
};
runDispatchEntry(${JSON.stringify(['--project', '/srv/project', '--task', TASK, '--commit', TREE])},
  { open: async () => ({ call, close() {} }), exportSnapshot: async () => ({ tree: ${JSON.stringify(TREE)} }), loadRunCheck: async () => runCheck });`;
// signals[0] once the session runs, the rest once the delete started; then stdin closes, which ends the delete.
function interruptedEntry(t, signals) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', ENTRY_DRIVER], { env: { PATH: process.env.PATH } });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  child.stdin.on('error', () => {}); // a child the repeated signal killed never reads it
  const end = { stdout: '', stderr: '', sent: [] };
  child.stdout.on('data', chunk => { end.stdout += chunk; });
  child.stderr.on('data', chunk => {
    const before = end.stderr;
    end.stderr += chunk;
    const reached = line => !before.includes(`${line}\n`) && end.stderr.includes(`${line}\n`);
    if (reached('session')) end.sent.push(child.kill(signals[0]));
    if (reached('remove')) { for (const name of signals.slice(1)) end.sent.push(child.kill(name)); child.stdin.end(); }
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`no exit within 15 s: ${JSON.stringify(end)}`)); }, 15_000);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ ...end, code, signal }); });
  });
}

test('S5: a second SIGINT or SIGTERM during the VM delete is ignored: the delete completes and the entry exits 2 with its one report line',
  { skip: process.platform === 'win32' && 'POSIX signals: on Windows child.kill() terminates the child, and node cannot send one console Ctrl+C' }, async t => {
  for (const signals of [['SIGINT', 'SIGINT'], ['SIGTERM', 'SIGTERM'], ['SIGTERM', 'SIGINT', 'SIGTERM']]) {
    const end = await interruptedEntry(t, signals);
    assert.deepEqual([end.code, end.signal, end.stderr, end.sent, end.stdout.split('\n').length],
      [2, null, 'create\nsession\nremove\nremoved\n', signals.map(() => true), 2], signals.join());
    const report = JSON.parse(end.stdout);
    assert.deepEqual({ ...report, results: report.results.map(({ dispatchId, ...rest }) => ({ dispatchId: typeof dispatchId, ...rest })) },
      { taskId: TASK, candidateId: 'cand-1', stopped: { code: 'RUNNER_ABORTED' },
        results: [{ dispatchId: 'string', checkId: 'unit', command: 'npm test', outcome: 'infra-failure', vm: 'deleted', failure: null }] }, signals.join());
  }
});

// EX-12b: real plumbing in a sparse linked checkout. Hash both indexes, refs, hook markers, checkout and private temp.
const RECIPE = '.moe/recipes.json', SCRIPT = 'scripts/check.sh', GUIDE = 'guide.md';
const sha = data => createHash('sha256').update(data).digest('hex');
const patchState = root => readdirSync(root, { recursive: true, withFileTypes: true }).map(e => [path.join(e.parentPath, e.name), e.isFile()])
  .filter(([file]) => !file.includes(path.join('.git', 'objects'))).sort().map(([file, regular]) => [file, regular ? sha(readFileSync(file)) : null]);

function patchRepo(t, kind) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'patch-'))), key = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const prior = process.env[key], projectPath = path.join(root, 'project'), w = path.join(projectPath, '.worktrees', TASK);
  t.after(() => {
    if (prior === undefined) delete process.env[key]; else process.env[key] = prior;
    return rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  process.env[key] = root;
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@test',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd: projectPath, env, stdio: 'pipe' }).toString();
  const oid = spec => git('rev-parse', spec).trim(), wt = (...args) => git('-C', w, ...args);
  const workspace = { mode: 'worktree', path: w, branch: `moe/task/${TASK}`, target: 'main' };
  for (const [name, data] of [[GUIDE, 'old'], [SCRIPT, 'exit 0\n'], [RECIPE, '{}']]) {
    mkdirSync(path.dirname(path.join(projectPath, name)), { recursive: true });
    writeFileSync(path.join(projectPath, name), data);
  }
  git('init', '-b', 'main');
  git('config', 'core.symlinks', 'false');
  git('config', 'core.filemode', 'false');
  git('add', GUIDE, RECIPE, SCRIPT);
  if (kind === '100755' || kind === '120000') git('update-index', '--cacheinfo', kind, oid(`:${GUIDE}`), GUIDE);
  git('commit', '-m', 'base');
  const other = path.join(root, 'other');
  if (kind === 'foreign') git('clone', '--local', '.', other);
  if (kind === 'redirect') symlinkSync(mkdirSync(other, { recursive: true }), path.dirname(w), 'junction');
  git('-C', kind === 'foreign' ? other : projectPath, 'worktree', 'add', '-b', workspace.branch, w);
  if (kind?.startsWith('--')) {
    wt('update-index', kind, GUIDE);
    writeFileSync(path.join(w, GUIDE), 'dirty');
  } else wt('sparse-checkout', 'set', '--no-cone', '/*', '!/.moe/');
  if (kind === 'borrowed gitdir') {
    git('worktree', 'add', '--force', other, workspace.branch);
    git('-C', other, 'sparse-checkout', 'set', '--no-cone', '/*', '!/.moe/');
    unlinkSync(path.join(w, '.git'));
    writeFileSync(path.join(w, '.git'), readFileSync(path.join(other, '.git')));
  }
  for (const hook of ['post-index-change', 'pre-commit']) {
    writeFileSync(path.join(projectPath, '.git/hooks', hook), '#!/bin/sh\n: > hook-ran\n', { mode: 0o755 });
  }
  const bytes = Buffer.from('new π\r\n'), edit = { path: GUIDE, bytes, originalSha256: sha('old'), expectedSha256: sha(bytes) };
  const job = { projectPath, workspace, owner: { ...OWNER }, workerId: 'worker-1', planRevision: 2, baseCommit: oid('HEAD'), baseTree: oid('HEAD^{tree}'), edit };
  return { root, git, wt, oid, job, w };
}

test('AP1 concurrent stages detach inputs, leaving only the approved objects and unsigned child commit', async t => {
  const { root, job, git } = patchRepo(t);
  git('config', 'commit.gpgSign', 'true');
  const before = patchState(root), bytes = Buffer.from(job.edit.bytes);
  const projectPath = process.platform === 'win32' ? job.projectPath.replaceAll('\\', '/') : job.projectPath + '/';
  const pending = [stageApprovedPatch(job), stageApprovedPatch(structuredClone({ ...job, projectPath }))];
  job.edit.bytes.fill(0);
  job.owner.taskId = 'task-other';
  const [first, second] = await Promise.all(pending);
  for (const { ok, postCommit, tree } of [first, second]) {
    assert.equal(ok, true);
    assert.equal(git('show', '-s', '--format=%P %T', postCommit).trim(), `${job.baseCommit} ${tree}`);
    assert.match(git('diff-tree', '--no-commit-id', '-r', job.baseCommit, postCommit), /^:100644 100644 [a-f0-9]+ [a-f0-9]+ M\tguide\.md\n$/);
    assert.deepEqual(Buffer.from(git('cat-file', 'blob', `${postCommit}:${GUIDE}`)), bytes);
  }
  assert.equal(first.tree, second.tree);
  assert.deepEqual(patchState(root), before);
});

async function stageRefused({ root, job }, changes, deps) {
  const before = patchState(root);
  assert.deepEqual(await stageApprovedPatch({ ...job, ...changes }, deps), { ok: false, code: 'PATCH_STAGE_REFUSED' });
  assert.deepEqual(patchState(root), before);
}

test('AP2 one fresh replacement on an exact host job; cleanup even on admission failure', async t => {
  const f = patchRepo(t), { workspace, edit, baseTree } = f.job, stale = f.git('commit-tree', baseTree, '-m', 'same tree').trim();
  for (const change of [{ mode: 'shared' }, { path: f.job.projectPath }, { branch: 'wrong' }, { target: 'bad..branch' }])
    await stageRefused(f, { workspace: { ...workspace, ...change } });
  for (const change of [{ planRevision: 0 }, { workerId: '' }, { owner: { ...OWNER, generation: 0 } }, { signal: null }, { edits: [edit] },
    { projectPath: `${f.job.projectPath}/../project` }, { baseCommit: stale }, { baseTree: TREE }]) await stageRefused(f, change);
  for (const change of [{ path: 'missing' }, { path: RECIPE, originalSha256: sha('{}') }, { executable: true }, { bytes: Buffer.from('tampered') },
    { originalSha256: sha('stale') }, { expectedSha256: sha('wrong') }, { bytes: Buffer.from('old'), expectedSha256: sha('old') }])
    await stageRefused(f, { edit: { ...edit, ...change } });
  await stageRefused(f, {}, { signal: AbortSignal.abort() });
  const admit = t.mock.fn(options => admitCandidate({ ...options, baseTree: '0'.repeat(40) }));
  await stageRefused(f, {}, { admit });
  assert.equal(admit.mock.callCount(), 1);
});

test('AP3 merge metadata, all three kinds of dirt, a detached HEAD or another branch refuse', async t => {
  const f = patchRepo(t), { w, wt, job } = f, merge = wt('rev-parse', '--git-path', 'MERGE_HEAD').trim();
  for (const file of [path.resolve(w, merge), path.join(w, 'untracked'), path.join(w, GUIDE)]) {
    writeFileSync(file, `${job.baseCommit}\n`);
    await stageRefused(f);
    unlinkSync(file);
  }
  writeFileSync(path.join(w, GUIDE), 'old'); // Only staged dirt: overlay cannot see it.
  wt('update-index', '--cacheinfo', '100644', f.oid(`HEAD:${SCRIPT}`), GUIDE);
  await stageRefused(f);
  wt('restore', '--staged', GUIDE);
  const admit = async options => { const admitted = await admitCandidate(options); wt('switch', '--detach'); return admitted; };
  const moved = await stageApprovedPatch(job, { admit });
  assert.deepEqual([moved.ok, readdirSync(f.root)], [false, ['project']]);
  await stageRefused(f);
  wt('switch', '-c', 'other');
  await stageRefused(f);
});

const invalidCheckouts = ['100755', '120000', 'foreign', 'redirect', 'borrowed gitdir', '--assume-unchanged', '--skip-worktree'];
for (const kind of invalidCheckouts) test(`AP4 refuses ${kind} despite clean porcelain`, async t => {
  const f = patchRepo(t, kind);
  assert.equal(f.wt('status', '--porcelain'), '');
  await stageRefused(f);
});

async function recordedPatch(t) {
  const f = patchRepo(t), { edit, ...common } = f.job, { ok, tree, postCommit } = await stageApprovedPatch(f.job);
  assert.equal(ok, true);
  const job = { ...common, tree, postCommit, candidateId: 'cand-1' };
  const entries = [RECIPE, SCRIPT].map(name => ({ path: name, oid: f.oid(`HEAD:${name}`) }));
  const defs = [UNIT, LINT].map(({ id, command }) => ({ id, command, scripts: [SCRIPT], configs: [RECIPE] }));
  const ctx = context({ defs, envs: [JOB_ENV], gate: '', candidate: { id: job.candidateId, taskId: TASK, attemptId: OWNER.attemptId,
    deliveryTarget: 'refs/heads/main', baseRevision: job.baseCommit, treeSha: tree, protectedEntries: structuredClone(entries) } });
  ctx.workspace = { ...job.workspace };
  ctx.worker = { id: job.workerId, currentTaskId: TASK, status: 'CODING' };
  Object.assign(ctx.task, { status: 'WORKING', assignedWorkerId: job.workerId });
  Object.assign(ctx.task.requiredCheckSnapshot, { revision: job.baseTree, entries });
  return { ...f, job, ctx, edit };
}

const REFUSED = { ok: false, code: 'PATCH_CHECK_REFUSED' };
async function checkPatch(t, { job, ctx }, { steps, tools, signal, runCheck, onRead } = {}) {
  const log = [], count = name => log.filter(x => x === name).length;
  const h = harness(() => { onRead?.(count('removed'), h.of('moe.record_check_observation').length); return ctx; }, { tools });
  const open = t.mock.fn(() => ({ call: h.call, close: () => log.push('close') }));
  const result = await checkApprovedPatch(job, { open, loadRunCheck: () => runCheck ?? landedSeam(t, log, steps), signal });
  assert.deepEqual([count('close'), count('removed')], [open.mock.callCount(), count('create')]);
  if (log.length) assert.equal(log.at(-1), 'close');
  return { result, count, h, observed: h.of('moe.record_check_observation') };
}

test('AP5 two isolated checks get only postCommit and ordinary pins; evidence and general dispatch retain all pins', async t => {
  const f = await recordedPatch(t), { job, ctx, edit } = f, evidence = structuredClone(ctx), before = patchState(job.projectPath);
  const report = '{"moeReport":1}', frames = [], snapshots = [];
  const { result, count, h, observed } = await checkPatch(t, f, { steps: {
    materialize: async ({ snapshot }) => snapshots.push(snapshot),
    session: async ({ check, onOutput }) => { frames.push(check); onOutput('stdout', Buffer.from(report)); return PASS; },
  } });
  assert.deepEqual([result, count('close'), snapshots.length], [{ ok: true }, 1, 2]);
  for (const { commit, tree, base, overlay } of snapshots) {
    assert.deepEqual([commit, tree, overlay], [job.postCommit, job.tree, validateImport([])]);
    assert.deepEqual(base.entries.map(entry => entry.path), [GUIDE, SCRIPT]);
    assert.deepEqual(Buffer.from(base.entries[0].data), edit.bytes);
  }
  assert.deepEqual(h.of('moe.record_check_dispatch').map(d => d.candidateId), [job.candidateId, job.candidateId]);
  assert.deepEqual(observed.map(o => [o.outcome, o.report]), times(2, () => ['passed', report]));
  const general = harness(ctx, { environment: JOB_ENV });
  await run(general, { snapshot: snapshots[0] });
  for (const [i, paths] of [general.frames(), frames].entries())
    assert.deepEqual(paths.map(c => [c.id, c.protected]), ['unit', 'lint'].map(id => [id, evidence.currentCandidate.protectedEntries.slice(i)]));
  assert.deepEqual(ctx, evidence);
  assert.deepEqual(patchState(job.projectPath), before);
});

test('AP6 no VM without a fresh binding, approved revision, full matching pins and exact child', async t => {
  const f = await recordedPatch(t), { ctx, job, git } = f, orphan = git('commit-tree', job.tree, '-m', 'orphan').trim();
  const merge = git('commit-tree', job.tree, '-p', job.baseCommit, '-p', orphan, '-m', 'merge').trim();
  for (const change of [
    c => delete c.currentCandidate, c => c.currentCandidate.id = 'other', c => c.currentCandidate.taskId = 'other',
    c => c.currentCandidate.attemptId = 'old', c => c.currentCandidate.baseRevision = TREE, c => c.currentCandidate.deliveryTarget = 'other',
    c => c.currentCandidate.treeSha = TREE, c => c.task.status = 'REVIEW', c => c.task.assignedWorkerId = 'other', c => c.worker.currentTaskId = null,
    c => c.servedContext.attemptId = 'old', c => c.servedContext.generation++, c => c.workspace.path += 'x',
    c => c.servedContext.planRevision++, c => c.servedContext.approvedPlanRevision = null, c => c.task.requiredCheckSnapshot.revision = TREE,
    c => c.currentCandidate.protectedEntries.pop(), c => c.task.executionContract.requiredChecks[1].configs.pop(),
    c => { for (const pins of [c.task.requiredCheckSnapshot.entries, c.currentCandidate.protectedEntries]) pins.shift(); },
    c => { for (const pins of [c.task.requiredCheckSnapshot.entries, c.currentCandidate.protectedEntries]) pins.unshift(pins[0]); },
    (_, j) => j.postCommit = orphan, (_, j) => j.postCommit = merge, (c, j) => c.currentCandidate.treeSha = j.tree = TREE, (_, j) => j.edit = f.edit,
  ]) {
    const copy = structuredClone({ ctx, job });
    change(copy.ctx, copy.job);
    const { result, count, h } = await checkPatch(t, copy);
    assert.deepEqual([result, count('create'), h.of('moe.record_check_dispatch')], [REFUSED, 0, []], String(change));
  }
  for (const mode of ['missing', '100644', '120000']) {
    git('read-tree', job.tree); // Only the fixture's main index, never the linked checkout.
    if (mode === 'missing') git('update-index', '--force-remove', RECIPE);
    else git('update-index', '--add', '--cacheinfo', mode, f.oid(mode === '120000' ? `HEAD:${RECIPE}` : `HEAD:${GUIDE}`), RECIPE);
    ctx.currentCandidate.treeSha = job.tree = git('write-tree').trim();
    job.postCommit = git('commit-tree', job.tree, '-p', job.baseCommit, '-m', mode).trim();
    const { result, count } = await checkPatch(t, f);
    assert.deepEqual([result, count('create')], [REFUSED, 0], mode);
  }
});

test('AP7 drift during a session or a late context read prevents a passed observation or final success', async t => {
  const f = await recordedPatch(t), oid = f.oid(`${f.job.tree}:.moe`), detach = () => f.wt('switch', '--detach');
  for (const [change, after] of [[c => c.currentCandidate.id = 'cand-new'], [c => c.servedContext.planRevision++], [detach], [detach, 2],
    [detach, 0], [() => unlinkSync(path.join(f.job.projectPath, '.git/objects', oid.slice(0, 2), oid.slice(2)))]]) {
    const ctx = structuredClone(f.ctx);
    const options = after === undefined ? { steps: { session: () => { change(ctx); return PASS; } } }
      : { onRead: (removed, recorded) => { if (removed && recorded === after) change(ctx); } };
    const { result, count, observed } = await checkPatch(t, { ...f, ctx }, options);
    assert.deepEqual([result, count('session'), observed.map(o => o.outcome)], [REFUSED, after || 1, Array(after ?? 0).fill('passed')], String(change));
    f.wt('symbolic-ref', 'HEAD', `refs/heads/${f.job.workspace.branch}`);
  }
});

test('AP8 no success on stop, failure, downgraded pass, lost ownership, cancellation or unconfirmed cleanup', async t => {
  const f = await recordedPatch(t), abort = new AbortController(), firstAnswer = answer => ({ tools: { 'moe.record_check_observation': [answer] } });
  let deletes = 0;
  for (const [name, options, sessions] of [
    ['dispatch refused', { tools: { 'moe.record_check_dispatch': [fail('RUNNER_TOOL_ERROR')] } }, 0],
    ['code failure', { steps: { session: { ...PASS, outcome: 'code-failure', exitCode: 1 } } }],
    ['downgrade', firstAnswer({ checkRun: { outcome: 'inconclusive' } })],
    ['no cleanup report', { runCheck: harness(f.ctx, { environment: JOB_ENV }).runCheck }],
    ['failed delete', { steps: { remove: 'gone' } }, 1],
    ['cancel last delete', { signal: abort.signal, steps: { remove: () => { if (++deletes === 2) abort.abort(); return 'deleted'; } } }, 2],
    ['ownership between checks', firstAnswer(() => { f.ctx.task.assignedWorkerId = 'other'; }), 1],
  ]) {
    const { result, count, observed } = await checkPatch(t, f, options);
    assert.deepEqual([result, count('close')], [REFUSED, 1], name);
    if (sessions !== undefined) assert.equal(count('session'), sessions, name);
    if (name === 'no cleanup report') assert.deepEqual(observed, []);
    if (name === 'cancel last delete') assert.deepEqual(observed.map(o => o.outcome), ['passed']);
  }
});
