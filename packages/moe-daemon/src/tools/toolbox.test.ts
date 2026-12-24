import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as basis from '../context/planReuseState.js';
import { captureExecutionPolicySnapshot, evaluateDeliveryEvidence } from '../delivery/policy.js';
import { definitionDigest } from '../delivery/requiredChecks.js';
import { McpAdapter } from '../server/McpAdapter.js';
import { openAttempt, recordContextReceipt, setAttemptPhase } from '../state/attemptStore.js';
import { recordCandidate } from '../state/candidateStore.js';
import { recordCheckDispatch, recordCheckObservation } from '../state/checkObservationStore.js';
import { recordReview } from '../state/reviewStore.js';
import { StateManager } from '../state/StateManager.js';
import * as host from '../toolbox/host.js';
import type { ToolExecutionResult, ToolExecutor } from '../toolbox/invocation.js';
import { MAX_MANIFEST_BYTES, parseToolboxManifest } from '../toolbox/manifest.js';
import * as trust from '../toolbox/trust.js';
import { CURRENT_SCHEMA_VERSION, type Candidate } from '../types/schema.js';
import { toolboxTool } from './toolbox.js';
import { ToolTestHarness } from './toolTestHarness.js';

const ENTRY = 'tools/run.mjs';
const SOURCE = 'export {};\n';
const spec = (id: string, over: object = {}) => ({
  id, version: '1.2.0', entry: { path: ENTRY, sha256: createHash('sha256').update(SOURCE).digest('hex'), runtime: 'node' },
  environments: ['linux-x64'], arguments: [{ name: 'target', type: 'path' }], outcomes: ['diagnostics'], triggers: ['on-demand'],
  scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 }, ...over,
});
const manifest = (...tools: object[]): string => JSON.stringify({ protocol: 1, tools });

const h = new ToolTestHarness();
const manifestFile = (): string => path.join(h.testDir, 'moe-toolbox.json');
const setToolbox = (toolbox: unknown): void => { Object.assign(h.state.project!.settings, { toolbox }); };

/** Writes the manifest and approves each of its tools except the ones named. */
function declare(tools: object[], { disabled = [], unapproved = [] }: { disabled?: string[]; unapproved?: string[] } = {}): void {
  fs.writeFileSync(manifestFile(), manifest(...tools));
  const approvals = parseToolboxManifest(manifest(...tools)).tools.filter(({ id }) => !unapproved.includes(id))
    .map(({ id, identity }) => ({ project: 'proj-test', tool: id, identity }));
  setToolbox({ approvals, disabled });
}

const call = (args: unknown): Promise<unknown> => toolboxTool(h.state).handler(args, h.state);
/** The refusal's message, which a MoeError starts with its [CODE], or 'accepted'. */
const refusal = (args: unknown): Promise<string> => call(args).then(() => 'accepted', (error: Error) => error.message);
const row = (id: string, outcomes = ['diagnostics']) => ({ id, version: '1.2.0', outcomes });

beforeEach(async () => {
  h.init();
  h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
  fs.mkdirSync(path.join(h.testDir, 'tools'));
  fs.writeFileSync(path.join(h.testDir, ENTRY), SOURCE);
  await h.state.load();
});
afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

describe('moe.toolbox', () => {
  it('a project without a manifest has an empty toolbox', async () => {
    expect(await call({ action: 'search' })).toEqual({ total: 0, tools: [] });
    expect(await refusal({ action: 'run', tool: 'lint' })).toMatch(/^\[TOOL_UNKNOWN\]/);
  });

  it('search counts every match, returns at most 20 and narrows by any-case id substring', async () => {
    declare(Array.from({ length: 25 }, (_, i) => spec(`lint-${i}`)));
    expect(await call({ action: 'search' })).toEqual({ total: 25, tools: Array.from({ length: 20 }, (_, i) => row(`lint-${i}`)) });
    expect(await call({ action: 'search', query: 'NT-24' })).toEqual({ total: 1, tools: [row('lint-24')] });
  });

  it('describe returns the call contract and nothing else', async () => {
    declare([spec('lint')]);
    expect(await call({ action: 'describe', tool: 'lint' })).toEqual({
      id: 'lint', version: '1.2.0', identity: parseToolboxManifest(manifest(spec('lint'))).tools[0].identity,
      outcomes: ['diagnostics'], arguments: [{ name: 'target', type: 'path', required: false }],
      scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 },
    });
  });

  it.each([
    ['TOOL_DISABLED', {}, { disabled: ['off'] }],
    ['TOOL_NOT_APPROVED', {}, { unapproved: ['off'] }],
    ['TOOL_NOT_CALLABLE', { triggers: ['after-step', 'before-review'] }, {}],
  ])('%s: search omits the tool, describe and run refuse it', async (code, over, owner) => {
    declare([spec('off', over), spec('on')], owner);
    expect(await call({ action: 'search' })).toEqual({ total: 1, tools: [row('on')] });
    for (const action of ['describe', 'run']) expect(await refusal({ action, tool: 'off' })).toContain(`[${code}]`);
  });

  it.each([
    [undefined, true], ['worker-1', true], ['architect-1', false], ['qa-1', false], ['governor-1', false], ['someone', false], ['', false],
  ])('a patch tool for workerId %j: callable %s', async (workerId, callable) => {
    declare([spec('fix', { outcomes: ['patch'], scope: { read: ['src'], write: ['src'] } })]);
    expect(await call({ action: 'search', workerId })).toEqual({ total: callable ? 1 : 0, tools: callable ? [row('fix', ['patch'])] : [] });
    expect(await refusal({ action: 'describe', tool: 'fix', workerId })).toMatch(callable ? /^accepted$/ : /^\[TOOL_NOT_CALLABLE\]/);
    expect(await refusal({ action: 'run', tool: 'fix', workerId })).toMatch(callable ? /^\[TOOL_RUNNER_UNAVAILABLE\]/ : /^\[TOOL_NOT_CALLABLE\]/);
  });

  it('run verifies the source before looking for an installed host', async () => {
    declare([spec('lint')]);
    await expect(rpc(new McpAdapter(h.state), run)).rejects.toThrow(/^\[TOOL_RUNNER_UNAVAILABLE\]/);
    expect(fs.existsSync(receipts())).toBe(false);
    fs.appendFileSync(path.join(h.testDir, ENTRY), '// edited\n');
    expect(await refusal({ action: 'run', tool: 'lint' })).toMatch(/^\[TOOL_SOURCE_DRIFT\]/);
    expect(toolboxTool(h.state).blocking).toBe(true); // that hashing must not hold the state mutex
  });

  it.each<[string, () => void, string]>([
    ['malformed', () => fs.writeFileSync(manifestFile(), '{'), 'manifest: not valid JSON'],
    ['not UTF-8', () => fs.writeFileSync(manifestFile(), manifest(spec('lint', { args: ['\xe9'] })), 'latin1'), 'moe-toolbox.json: must be UTF-8 text'],
    ['oversize', () => fs.writeFileSync(manifestFile(), manifest(spec('lint')).padEnd(MAX_MANIFEST_BYTES + 1)), 'manifest: larger than'],
    ['unreadable', () => { Object.assign(h.state, { projectPath: `${h.testDir}\0` }); }, 'moe-toolbox.json: cannot be read (ERR_INVALID_ARG_VALUE)'],
    ['directory', () => fs.mkdirSync(manifestFile()), 'moe-toolbox.json: must be a regular file, not a link'],
    // A junction needs no symlink right on Windows. Elsewhere the type is ignored and this links to a valid manifest.
    ['linked', () => fs.symlinkSync(manifestFile().replace('moe-toolbox', 'real'), manifestFile(), 'junction'), 'moe-toolbox.json: must be a regular file, not a link'],
  ])('%s manifest: refuses search instead of listing nothing', async (_kind, write, reason) => {
    fs.writeFileSync(path.join(h.testDir, 'real.json'), manifest(spec('lint')));
    write();
    expect(await refusal({ action: 'search' })).toContain(`[INVALID_INPUT] Invalid ${reason}`);
  });

  it('short reads neither pass an oversize manifest nor cut a valid one', async () => {
    declare([spec('lint', { args: ['\ufffd'] })]);
    const probe = await fs.promises.open(manifestFile());
    await probe.close();
    const handles = Object.getPrototypeOf(probe) as { read: (data: Buffer, offset: number, length: number, position?: number) => Promise<unknown> };
    const { read } = handles;
    const spy = vi.spyOn(handles, 'read').mockImplementation(function (this: unknown, data, offset, length, position) {
      return read.call(this, data, offset, Math.min(length, 1000), position);
    });
    // The last byte is not UTF-8, so reading past the first byte too many would give another reason.
    fs.writeFileSync(manifestFile(), `${manifest(spec('lint')).padEnd(MAX_MANIFEST_BYTES + 1)}\xff`, 'latin1');
    expect(await refusal({ action: 'search' })).toContain('[INVALID_INPUT] Invalid manifest: larger than');
    fs.writeFileSync(manifestFile(), manifest(spec('lint', { args: ['\ufffd'] })).padStart(MAX_MANIFEST_BYTES - 2)); // U+FFFD is 3 bytes
    expect(await call({ action: 'search' })).toEqual({ total: 1, tools: [row('lint')] });
    expect(new Set(spy.mock.contexts.map((handle) => (handle as fs.promises.FileHandle).fd))).toEqual(new Set([-1])); // both closed
  });

  it('a malformed settings.toolbox refuses search, even one that would match nothing or has no manifest', async () => {
    declare([spec('lint')]);
    setToolbox({ approvals: 'all' });
    expect(await refusal({ action: 'search', query: 'zzz' })).toContain('[INVALID_INPUT] Invalid toolbox.approvals');
    fs.rmSync(manifestFile());
    expect(await refusal({ action: 'search' })).toContain('[INVALID_INPUT] Invalid toolbox.approvals');
  });

  it.each([
    ['no arguments', undefined, 'action'],
    ['an unknown action', { action: 'approve' }, 'action'],
    ['a query over 64 characters', { action: 'search', query: 'q'.repeat(65) }, 'query'],
    ['no tool', { action: 'describe' }, 'tool'],
    ['a 500-character tool id', { action: 'run', tool: 'a'.repeat(500) }, 'tool'],
    ['a workerId that is not a string', { action: 'search', workerId: 7 }, 'workerId'],
  ])('refuses %s without echoing it', async (_what, args, field) => {
    declare([spec('lint')]);
    const message = await refusal(args);
    expect(message).toContain(`[INVALID_INPUT] Invalid ${field}: must `);
    expect(message.length).toBeLessThan(120);
  });
});

describe('moe.toolbox shared commands', () => {
  const roles = ['architect-1', 'worker-1', 'qa-1', 'governor-1', 'excellence-1'];
  const command = (id: string, purpose = 'Run the Daemon tests, print a short result') => ({ id, purpose, run: `node scripts/${id}.mjs <files>` });
  const tests = command('pytest-qa');
  /** Adds commands to the manifest that declare wrote, or writes one that holds only commands. */
  const share = (...commands: object[]): void => {
    const declared = fs.existsSync(manifestFile()) ? JSON.parse(fs.readFileSync(manifestFile(), 'utf8')) as object : { protocol: 1 };
    fs.writeFileSync(manifestFile(), JSON.stringify({ ...declared, commands }));
  };
  /** A command without a result, as search and describe show it. */
  const listed = ({ id, purpose, run }: ReturnType<typeof command>) => ({ id, purpose, run: `moe-tool ${id}`, command: run });
  const last = { startedAt: '2026-12-24T00:00:00.000Z', args: ['src'], commit: 'c'.repeat(40), localChanges: true, workerId: 'qa-2' };
  const more = { exitCode: 0, durationMs: 5, platform: 'linux', taskId: null, log: '/logs/x.log' };
  /** Saves the nth result of the command tests, as moe-tool does. */
  const save = (n: number, over: object): void => {
    const file = path.join(h.testDir, `logs/moe-tools/${tests.id}.k.${n}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id: tests.id, run: tests.run, source: 's', ...last, ...more, ...over }));
    fs.utimesSync(file, n, n);
  };

  it.each([
    ['', true], ['PYTEST', true], ['  short\tQA   daemon ', true], ['daemon cargo', false], ['scripts', false],
  ])('query %j matches by words in the id or purpose: %s', async (query, found) => {
    declare([spec('lint')]);
    share(tests);
    const tools = query === '' ? [row('lint')] : [];
    expect(await call({ action: 'search', query })).toEqual({ total: tools.length + (found ? 1 : 0), tools, commands: found ? [listed(tests)] : [] });
  });

  it('search counts both kinds and returns at most 20 together, commands first', async () => {
    const commands = Array.from({ length: 15 }, (_, i) => command(`job-${i}`));
    declare(Array.from({ length: 15 }, (_, i) => spec(`lint-${i}`)));
    share(...commands);
    expect(await call({ action: 'search' })).toEqual({ total: 30, commands: commands.map(listed), tools: Array.from({ length: 5 }, (_, i) => row(`lint-${i}`)) });
    const many = Array.from({ length: 21 }, (_, i) => command(`job-${i}`));
    share(...many);
    expect(await call({ action: 'search' })).toEqual({ total: 36, commands: many.slice(0, 20).map(listed), tools: [] });
  });

  it.each([undefined, ...roles])('workerId %j without a task finds and describes a command, which has no last before its first result', async workerId => {
    share({ ...tests, lines: 5 });
    expect(await call({ action: 'search', query: 'pytest', workerId })).toStrictEqual({ total: 1, tools: [], commands: [listed(tests)] });
    expect(await call({ action: 'describe', tool: tests.id, workerId })).toStrictEqual(listed(tests));
  });

  it.each([
    { saved: { exitCode: 0 }, shown: { outcome: 'passed' }, text: 'a'.repeat(3596) + 'b'.repeat(500), end: 'b'.repeat(500) },
    // The 500 characters start inside the emoji. Half of it would not be valid text.
    { saved: { exitCode: 1, sourceChanged: true }, shown: { outcome: 'failed', sourceChanged: true }, text: `a\u{1f600}${'b'.repeat(499)}`, end: 'b'.repeat(499) },
  ])('search and describe show the last result ($shown.outcome), and search only the end of its text', async ({ saved, shown, text, end }) => {
    share(tests, command('build'));
    save(1, { text: 'older' });
    save(2, { ...saved, text });
    fs.writeFileSync(path.join(h.testDir, `logs/moe-tools/${tests.id}.k.3.json`), '{"id":'); // damaged
    expect(await call({ action: 'search' })).toStrictEqual({
      total: 2, tools: [], commands: [{ ...listed(tests), last: { ...last, ...shown, text: end } }, listed(command('build'))],
    });
    expect(await call({ action: 'describe', tool: tests.id })).toStrictEqual({ ...listed(tests), last: { ...last, ...shown, text } });
  });

  it.each(roles.flatMap(workerId => [false, true].map(held => ({ workerId, held }))))(
    'result returns the last five results, newest first, to $workerId, also with the proxy fields (holds a task: $held)', async ({ workerId, held }) => {
      if (held) {
        h.createTask({ status: 'WORKING', assignedWorkerId: workerId });
        await h.state.load();
      }
      share(tests);
      const text = 'x'.repeat(4096);
      for (const n of [3, 1, 6, 2, 5, 4]) save(n, { exitCode: n, text });
      const proxy = { workerId, sessionId: `${workerId}@session`, attemptId: 'attempt-1', generation: 1 };
      expect(await rpc(new McpAdapter(h.state), { action: 'result', tool: tests.id, ...proxy })).toEqual({
        id: tests.id, results: [6, 5, 4, 3, 2].map(exitCode => ({ ...last, ...more, outcome: 'failed', exitCode, text })),
      });
    });

  it('result without a saved result is empty, and an id that is no command is refused', async () => {
    declare([spec('lint')]);
    share(tests);
    expect(await call({ action: 'result', tool: tests.id })).toEqual({ id: tests.id, results: [] });
    for (const tool of ['lint', 'none']) expect(await refusal({ action: 'result', tool })).toMatch(/^\[INVALID_INPUT\] Invalid tool: .*invocationId/);
    // With an invocationId, or without a tool, it is about a tool run, as before.
    expect(await refusal({ ...result, tool: tests.id })).toContain('[INVALID_INPUT] Invalid invocation: unknown key "tool"');
    expect(await refusal({ action: 'result' })).toContain('[INVALID_INPUT] Invalid invocationId');
  });

  it('run refuses a command and names moe-tool, and starts and records nothing', async () => {
    share(tests);
    const createToolExecutor = vi.spyOn(host, 'createToolExecutor');
    const request = { ...run, tool: tests.id };
    await expect(rpc(new McpAdapter(h.state), request)).rejects.toThrow(/^\[TOOL_NOT_CALLABLE\].* in your own shell: moe-tool pytest-qa$/);
    expect(createToolExecutor).not.toHaveBeenCalled();
    expect(fs.existsSync(receipts())).toBe(false);
  });

  it('settings.toolbox.disabled hides a command, and describe, run and result refuse it', async () => {
    share(tests, command('build'));
    setToolbox({ disabled: [tests.id] });
    expect(await call({ action: 'search' })).toEqual({ total: 1, tools: [], commands: [listed(command('build'))] });
    for (const action of ['describe', 'run', 'result']) expect(await refusal({ action, tool: tests.id })).toMatch(/^\[TOOL_DISABLED\]/);
  });

  it('the description holds the search-first rule, how to start a command and what its last result is', () => {
    const { description } = toolboxTool(h.state);
    expect(description).toContain('efore you run a big job (tests, a build, a benchmark) or write a script for one, '
      + 'search moe.toolbox and use a shared command that fits');
    for (const part of ['`moe-tool <id> [arguments]`', '`last`', 'information, not proof']) expect(description).toContain(part);
  });
});

const invocationId = 'inv-' + 'a'.repeat(32);
const identity = parseToolboxManifest(manifest(spec('lint'))).tools[0].identity;
const project = { scope: 'project', invocationId };
const run = { ...project, action: 'run', tool: 'lint', identity, args: { target: 'src' } };
const result = { ...project, action: 'result' };
const owner = { taskId: 'task-1', attemptId: 'attempt-1', generation: 1 };
const seat = { ...owner, scope: 'task', workerId: 'worker-1', sessionId: 'seat' };
const commit = 'b'.repeat(40), tree = 'c'.repeat(40);
const receipts = () => path.join(h.moePath, 'receipts/toolbox');

async function rpc(adapter: McpAdapter, args: object, name = 'moe.toolbox'): Promise<unknown> {
  const reply = await adapter.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  if (!reply || Array.isArray(reply)) throw Error('Expected one response');
  if (reply.error) throw Error(reply.error.message);
  return JSON.parse((reply.result as { content: [{ text: string }] }).content[0].text);
}

const proposal = 'exc-' + 'a'.repeat(60);
const precise = 'export default text => text.includes("problem") ? ["hit"] : [];';
const overbroad = 'export default () => ["hit"];';
const runNode = promisify(execFile);

function writeProposal(source: string) {
  const entry = { ...spec(proposal).entry, sha256: createHash('sha256').update(source).digest('hex') };
  const json = manifest(spec(proposal, { entry }));
  fs.writeFileSync(path.join(h.testDir, ENTRY), source);
  fs.writeFileSync(manifestFile(), json);
  return { ...run, tool: proposal, identity: parseToolboxManifest(json).tools[0].identity };
}

async function runQualificationFixture(script: string, source: string) {
  const check = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    assert.equal(readFileSync('${ENTRY}', 'utf8'), ${JSON.stringify(source)});
    const { default: scan } = await import('../../${ENTRY}');
    assert.deepEqual(scan('a problem'), ['hit']);
    if (scan('unrelated').length !== 0) process.exitCode = 2;
  `;
  const file = path.join(h.testDir, script);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, check);
  let exitCode = 0;
  try {
    await runNode(process.execPath, [script], { cwd: h.testDir, env: {}, timeout: 20_000 });
  } catch (error) {
    // Only the fixture's dedicated unrelated-input failure is expected.
    if (!(error instanceof Error) || !('code' in error) || error.code !== 2) throw error;
    exitCode = error.code;
  }
  expect(exitCode).toBe(source === overbroad ? 2 : 0);
  const oid = createHash('sha1').update(`blob ${Buffer.byteLength(check)}\0${check}`).digest('hex');
  return { exitCode, entries: [{ path: script, oid }] };
}

async function recordQualification(source: string, identity: string, reviewerId = 'qa-1', taskId = 'task-qualification') {
  const { state, testDir: workspace } = h;
  const checkId = identity.slice('sha256:'.length);
  const script = `tests/excellence/${checkId}.mjs`, command = `node ${script}`;
  const { exitCode, entries } = await runQualificationFixture(script, source);
  const requiredChecks = [{ id: checkId, command, scripts: [script] }];
  const planRevision = 1;
  h.createEpic();
  h.createTask({ id: taskId, status: 'DONE', planRevision, approvedPlanRevision: planRevision,
    executionContract: { requiredChecks },
    requiredCheckSnapshot: { version: 1, revision: commit, definitionDigest: definitionDigest(requiredChecks), entries } });
  await state.load();
  const environment = 'vm', runner = { runnerId: 'runner-0123456789abcdef' };
  const { settings } = state.project!;
  settings.checkEnvironments = [environment];
  const producer = await openAttempt(state, { ...runner, taskId, workspace, workerId: seat.workerId,
    executionPolicySnapshot: captureExecutionPolicySnapshot(settings, planRevision) });
  const { candidate } = await recordCandidate(state, { taskId, attemptId: producer.id, baseRevision: commit, treeSha: tree,
    deliveryTarget: 'refs/heads/main', protectedEntries: entries });
  const binding = { taskId, candidateId: candidate.id };
  const { dispatch } = await recordCheckDispatch(state, runner, { ...binding, planRevision, command, checkId, environment });
  await recordCheckObservation(state, runner, { id: `check-${taskId}`, dispatchId: dispatch.id, environment, exitCode,
    outcome: exitCode === 0 ? 'passed' : 'code-failure' });
  await setAttemptPhase(state, producer.id, 'closed');
  const review = await recordReview(state, { ...binding, reviewerId, decision: 'approve', summary: 'Reviewed fixture' });
  return { candidate, review, grant: { project: state.project!.id, tool: proposal, identity, reviewTaskId: taskId } };
}

// A lexically later id wins even when both records share the same clock tick.
const supersede = (candidate: Candidate) => recordCandidate(h.state, { ...candidate, id: candidate.id + '-next' });

// recordQualification launches a Node check with 20 s of its own; the changed-identity test launches two.
describe('moe.toolbox invocation over MCP', { timeout: 30_000 }, () => {
  let adapter: McpAdapter, finish: (result: ToolExecutionResult) => void;
  const execute = vi.fn<ToolExecutor>(() => new Promise(resolve => { finish = resolve; }));
  beforeEach(async () => {
    const revision = { planRevision: 1, approvedPlanRevision: 1 };
    h.createTask({ ...revision, status: 'WORKING', assignedWorkerId: seat.workerId });
    await h.state.load();
    await openAttempt(h.state, { ...seat, id: seat.attemptId, runnerId: 'runner', workspace: h.testDir });
    await recordContextReceipt(h.state, { ...seat, ...revision, packetId: 'sha256:' + 'a'.repeat(64), view: 'default' });
    declare([spec('lint')]);
    h.state.project!.settings.checkEnvironments = ['vm'];
    adapter = new McpAdapter(h.state);
    vi.spyOn(basis, 'capturePlanSourceBasis').mockResolvedValue({ commit });
    vi.spyOn(host, 'createToolExecutor').mockReturnValue(execute.mockClear());
  });

  async function completeProposal(identity: string) {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const stdout = Buffer.from(JSON.stringify({ moeReport: 1, tool: proposal, complete: true,
      coverage: { total: 1, checked: 1, skipped: 0 }, findings: [] }));
    finish({ outcome: 'completed', exitCode: 0, environment: 'vm', source: { commit, tree }, stdout });
    await vi.waitFor(async () => expect(await rpc(adapter, result)).toMatchObject({
      invocationId, tool: proposal, identity, outcome: 'completed', report: { status: 'complete' },
    }));
  }

  it('discovers and runs an independently qualified proposal with exact owner approval', async () => {
    const request = writeProposal(precise);
    const { grant } = await recordQualification(precise, request.identity);
    setToolbox({ approvals: [grant] });

    expect(await rpc(adapter, { action: 'search' })).toEqual({ total: 1, tools: [row(proposal)] });
    expect(await rpc(adapter, { action: 'describe', tool: proposal })).toMatchObject({ id: proposal, identity: request.identity });
    expect(await rpc(adapter, request)).toEqual({ invocationId });
    await completeProposal(request.identity);
  });

  it.each([
    { label: 'owner approval alone', source: precise, reviewerId: 'qa-1', bindReview: false },
    { label: 'self-review', source: precise, reviewerId: seat.workerId, bindReview: true },
    { label: 'a check that fails on unrelated input', source: overbroad, reviewerId: 'qa-1', bindReview: true },
  ])('refuses discovery and execution with $label, even with caller-supplied authority', async ({ source, reviewerId, bindReview }) => {
    const request = writeProposal(source);
    const { grant: { reviewTaskId, ...approval }, review } = await recordQualification(source, request.identity, reviewerId);
    setToolbox({ approvals: [bindReview ? { ...approval, reviewTaskId } : approval] });
    const forged = { reviewTaskId, review: { ...review, reviewerId: 'qa-other' }, passed: true, approval: { ...approval, reviewTaskId } };
    for (const supplied of [{}, forged]) {
      expect(await rpc(adapter, { action: 'search', ...supplied })).toEqual({ total: 0, tools: [] });
      await expect(rpc(adapter, { action: 'describe', tool: proposal, ...supplied })).rejects.toThrow(/^\[TOOL_NOT_APPROVED\]/);
      await expect(rpc(adapter, { ...request, ...supplied })).rejects.toThrow(/^\[TOOL_NOT_APPROVED\]/);
    }
    expect(execute).not.toHaveBeenCalled();
    expect(fs.existsSync(receipts())).toBe(false);
  });

  it.each([
    { label: 'owner revocation', change: () => setToolbox({ approvals: [] }) },
    { label: 'candidate supersession', change: supersede },
  ])('rechecks $label at admission after a successful pin', async ({ change }) => {
    const request = writeProposal(precise);
    const { candidate, grant } = await recordQualification(precise, request.identity);
    setToolbox({ approvals: [grant] });
    const { pinTool } = trust;
    let pinnedIdentity: string | undefined;
    vi.spyOn(trust, 'pinTool').mockImplementationOnce(async input => {
      const pin = await pinTool(input);
      await change(candidate);
      pinnedIdentity = pin.tool.identity;
      return pin;
    });

    await expect(rpc(adapter, request)).rejects.toThrow(/^\[TOOL_NOT_APPROVED\]/);
    expect(pinnedIdentity).toBe(request.identity);
    expect(fs.existsSync(receipts())).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it('retains the bound pin and readable result after in-flight revocation and supersession', async () => {
    const request = writeProposal(precise);
    const { candidate, grant } = await recordQualification(precise, request.identity);
    setToolbox({ approvals: [grant] });
    expect(await rpc(adapter, request)).toEqual({ invocationId });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(await rpc(adapter, result)).toMatchObject({ identity: request.identity, outcome: 'pending' });

    await supersede(candidate);
    setToolbox({ approvals: [] });
    fs.writeFileSync(path.join(h.testDir, ENTRY), overbroad);
    expect(execute.mock.calls[0][0].pin.entry.data).toEqual(Buffer.from(precise));
    await completeProposal(request.identity);

    await expect(rpc(adapter, { ...request, invocationId: 'inv-' + 'b'.repeat(32) })).rejects.toThrow(/^\[TOOL_NOT_APPROVED\]/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(receipts())).toEqual([`${invocationId}.json`]);
  });

  it('requires separate qualification when the owner approves a changed identity', { timeout: 60_000 }, async () => {
    const original = writeProposal(precise);
    const { grant } = await recordQualification(precise, original.identity);
    setToolbox({ approvals: [grant] });
    expect(await rpc(adapter, { action: 'describe', tool: proposal })).toMatchObject({ identity: original.identity });

    const changed = precise + '\n// revised adapter\n';
    const request = writeProposal(changed);
    expect(request.identity).not.toBe(original.identity);
    setToolbox({ approvals: [{ ...grant, identity: request.identity }] });
    expect(await rpc(adapter, { action: 'search' })).toEqual({ total: 0, tools: [] });
    await expect(rpc(adapter, request)).rejects.toThrow(/^\[TOOL_NOT_APPROVED\]/);
    expect(fs.existsSync(receipts())).toBe(false);
    expect(execute).not.toHaveBeenCalled();

    const { grant: qualified } = await recordQualification(changed, request.identity, 'qa-1', 'task-qualification-v2');
    setToolbox({ approvals: [qualified] });
    expect(await rpc(adapter, request)).toEqual({ invocationId });
    await completeProposal(request.identity);
  });

  it('advertises both actions and all the caller inputs but no result submission', () => {
    expect(toolboxTool(h.state).inputSchema).toMatchObject({
      properties: { action: { enum: ['search', 'describe', 'run', 'result'] } }, additionalProperties: false,
    });
    expect(Object.keys(toolboxTool(h.state).inputSchema.properties as object).sort())
      .toEqual(Object.keys({ ...run, ...seat, candidateId: '', query: '' }).sort());
  });

  it.each([
    ['TASK_NOT_FOUND', { ...seat, taskId: 'task-2' }],
    ['NOT_ALLOWED', { ...seat, workerId: 'worker-2' }],
    ['ATTEMPT_SUPERSEDED', { ...seat, attemptId: 'attempt-2' }],
    ['ATTEMPT_SUPERSEDED', { ...seat, generation: 2 }],
    ['NOT_ALLOWED', { ...seat, attemptId: undefined }],
    ['NOT_ALLOWED', { ...seat, sessionId: 'other' }],
    ['NOT_ALLOWED', { ...seat, candidateId: 'cand-2' }],
    ['INVALID_INPUT', { identity: parseToolboxManifest(manifest(spec('lint', { version: '2' }))).tools[0].identity }],
    ['INVALID_INPUT', { scope: undefined }],
    ['INVALID_INPUT', { workerId: seat.workerId }],
    ['INVALID_INPUT', { attemptId: seat.attemptId }],
    ['INVALID_INPUT', { outcome: 'completed' }],
    ['INVALID_INPUT', { approved: true }],
    ['INVALID_INPUT', { query: '' }],
  ] as const)('refuses %s for %j before reserving', async (code, change) => {
    await expect(rpc(adapter, { ...run, ...change })).rejects.toThrow(`[${code}]`);
    expect(fs.existsSync(receipts())).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it('never restarts a project invocation, even after losing the in-flight executor', async () => {
    expect(await rpc(adapter, run)).toEqual({ invocationId });
    expect(await rpc(adapter, run)).toEqual({ invocationId });
    expect(await rpc(adapter, result)).toMatchObject({ outcome: 'pending' });
    const fresh = new StateManager({ projectPath: h.testDir });
    await fresh.load();
    fresh.project!.settings = h.state.project!.settings;
    const restarted = new McpAdapter(fresh);
    expect(await rpc(restarted, run)).toEqual({ invocationId });
    expect(await rpc(restarted, result)).toMatchObject({ outcome: 'interrupted' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each(['governor-1', 'excellence-1'])('shares project receipts for taskless seat %s after it takes a task', async workerId => {
    const caller = { workerId, sessionId: `${workerId}@session` };
    expect(await rpc(adapter, { ...run, ...caller })).toEqual({ invocationId });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      owner: null, workspace: h.testDir,
    })));
    finish({ outcome: 'completed', exitCode: 0, environment: 'vm', source: { commit, tree }, stdout: Buffer.alloc(0) });
    const receipt = { invocationId, outcome: 'completed', exitCode: 0 };
    await vi.waitFor(async () => expect(await rpc(adapter, { ...result, ...caller })).toMatchObject(receipt));

    h.createTask({ id: 'task-held', status: 'WORKING', assignedWorkerId: workerId });
    await h.state.load();
    declare([spec('lint')]);
    h.state.project!.settings.checkEnvironments = ['vm'];
    await expect(rpc(adapter, { ...run, ...caller, invocationId: 'inv-' + 'b'.repeat(32) }))
      .rejects.toThrow(/^\[INVALID_INPUT\].*task scope/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(receipts())).toEqual([`${invocationId}.json`]);
    expect(await rpc(adapter, { ...result, ...caller })).toMatchObject(receipt);
    expect(await rpc(adapter, result)).toMatchObject(receipt);
  });

  it.each([
    { taskId: owner.taskId }, { attemptId: owner.attemptId }, { generation: owner.generation }, { candidateId: 'cand-1' },
    { sessionId: 'seat' }, { workerId: 'invalid seat', sessionId: 'seat' },
  ])('refuses invalid project scope fields %j on run and result', async change => {
    for (const request of [run, result])
      await expect(rpc(adapter, { ...request, ...change })).rejects.toThrow('[INVALID_INPUT]');
    expect(fs.existsSync(receipts())).toBe(false);
  });

  it('keeps the board responsive and the task receipt private and advisory even for clean diagnostics', async () => {
    const task = h.state.getTask(seat.taskId)!, requiredChecks = [{ id: 'lint', command: 'lint' }];
    task.executionContract = { requiredChecks };
    task.requiredCheckSnapshot = { version: 1, revision: commit, definitionDigest: definitionDigest(requiredChecks), entries: [] };
    h.state.project!.settings.deliveryPolicy = 'local-branch';
    const candidateId = 'cand-1';
    await recordCandidate(h.state, { ...owner, id: candidateId, treeSha: tree, baseRevision: commit, deliveryTarget: 'main', protectedEntries: [] });
    const checks = path.join(h.moePath, 'checks');
    const files = () => fs.existsSync(checks) ? fs.readdirSync(checks) : [];
    const before = files();
    expect(evaluateDeliveryEvidence(h.state, task).missingEvidence).toContain('required-check:lint');
    expect(await rpc(adapter, { ...run, ...seat, candidateId })).toEqual({ invocationId });
    expect(host.createToolExecutor).toHaveBeenCalledWith(h.testDir);
    expect(execute.mock.calls[0][0]).toMatchObject({ owner, args: run.args, candidateTree: tree });
    const read = { ...result, ...seat };
    expect(await rpc(adapter, read)).toMatchObject({ outcome: 'pending' });
    expect(await rpc(adapter, { taskId: seat.taskId, content: 'still running' }, 'moe.add_comment')).toMatchObject({ success: true });

    fs.rmSync(manifestFile());
    setToolbox({ disabled: ['lint'] });
    vi.mocked(host.createToolExecutor).mockRestore();
    const coverage = { total: 1, checked: 1, skipped: 0 };
    const stdout = Buffer.from(JSON.stringify({ moeReport: 1, tool: 'lint', complete: true, coverage, findings: [] }));
    finish({ outcome: 'completed', exitCode: 0, environment: 'vm', source: { commit, tree }, stdout });
    await vi.waitFor(async () => expect(await rpc(adapter, read)).toMatchObject({
      invocationId, identity, advisory: true, outcome: 'completed', exitCode: 0, report: { status: 'complete', coverage, findings: [] },
    }));
    for (const other of [result, { ...read, workerId: 'worker-2' }, { ...read, sessionId: 'other' }])
      await expect(rpc(adapter, other)).rejects.toThrow('[NOT_ALLOWED]');
    await expect(rpc(adapter, { ...read, result: {} })).rejects.toThrow('[INVALID_INPUT]');
    expect(files()).toEqual(before);
    expect(evaluateDeliveryEvidence(h.state, h.state.getTask(seat.taskId)!).missingEvidence).toContain('required-check:lint');
  });
});
