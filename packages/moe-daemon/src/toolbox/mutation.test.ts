import { execFileSync, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { openAttempt, recordContextReceipt } from '../state/attemptStore.js';
import { recordCandidate } from '../state/candidateStore.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { readOnlyGitEnv } from '../util/cachedPlanPaths.js';
import { gitExecutable } from '../util/gitExecutable.js';
import { MAX_REPORT_BYTES } from './diagnostics.js';
import { readToolInvocation, runToolInvocation, type ToolExecution, type ToolExecutionResult, type ToolExecutor } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';
import { runMutation } from './mutation.js';
import { pinTool } from './trust.js';

const target = 'src/positive.ts', test = 'src/positive.test.ts', tool = 'stryker';
const source = 'export const positive = (n: number) => n > 0;\nexport const negative = (n: number) => n < 0;\n';
const weak = `import { describe, it, expect } from 'vitest'; import { positive } from './positive.js';
describe('SECRET', () => { it('one', () => expect(positive(1)).toBe(true));
});
`;
const strong = weak.replace('\n});', "\n  it('zero', () => expect(positive(0)).toBe(false));\n});");
const owner = { taskId: 'task-1', attemptId: 'attempt-1', generation: 1 };
const seat = { ...owner, workerId: 'worker-1', sessionId: 'seat', scope: 'task', invocationId: 'inv-' + 'a'.repeat(32) };
const revision = { planRevision: 1, approvedPlanRevision: 1 };
const rule = 'EqualityOperator:sha256:' + hash('sha256', 'n >= 0');

async function fixture(h: ToolTestHarness) {
  h.init(); h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
  h.createTask({ ...revision, status: 'WORKING', assignedWorkerId: seat.workerId });
  const { state, testDir: workspace } = h; await state.load();
  await openAttempt(state, { ...seat, id: owner.attemptId, runnerId: 'runner', workspace });
  await recordContextReceipt(state, { ...seat, ...revision, packetId: 'sha256:' + '1'.repeat(64), view: 'default' });
  const script = process.env.EX16_REAL === '1' ? fs.readFileSync('../../scripts/toolbox/stryker.mjs') : 'fixture', entry = 'stryker.mjs';
  fs.writeFileSync(path.join(workspace, entry), script);
  const manifest = parseToolboxManifest(JSON.stringify({ protocol: 1, tools: [{
    id: tool, version: '1', entry: { path: entry, runtime: 'node', sha256: hash('sha256', script) },
    arguments: [{ name: 'target', type: 'path', required: true }, { name: 'line', type: 'integer', required: true }],
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'], scope: { read: ['src'], write: [] },
    limits: { timeoutMs: 60000, maxOutputBytes: 262144, maxCpuSeconds: 60 },
  }] }));
  const project = state.project!, approvals = [{ project: project.id, tool, identity: manifest.tools[0].identity }];
  Object.assign(project.settings, { toolbox: { approvals }, checkEnvironments: ['vm'] });
  const pin = await pinTool({ project, projectRoot: workspace, manifest, toolId: tool });
  const git = (...args: string[]) => execFileSync(gitExecutable(), ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd: workspace, env: readOnlyGitEnv(), encoding: 'utf8' });
  function commit(code: string, suite: string) {
    fs.writeFileSync(path.join(workspace, target), code);
    fs.writeFileSync(path.join(workspace, test), suite);
    git('add', 'src'); git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD').trim();
  }
  git('init', '-q'); fs.mkdirSync(path.join(workspace, 'src'));
  const baseRevision = commit(source.replace('n >', 'n <') + '// deleted\n', weak);
  fs.writeFileSync(path.join(workspace, 'src/split.ts'), '// comment\u2028' + source);
  fs.writeFileSync(path.join(workspace, 'src/split.test.ts'), weak);
  for (const size of [513, 65537]) {
    fs.writeFileSync(path.join(workspace, 'src', size + '.ts'), (size > 513 ? source : '') + 'x'.repeat(size));
    fs.writeFileSync(path.join(workspace, 'src', size + '.test.ts'), weak);
  }
  return async (suite: string) => {
    const head = commit(source, suite), tree = git('rev-parse', 'HEAD^{tree}').trim();
    const { candidate } = await recordCandidate(state, { ...owner, treeSha: tree, baseRevision, deliveryTarget: 'main' });
    const job: ToolExecution = { owner, workspace, projectPath: workspace, pin, args: { target, line: 1 },
      candidateTree: tree, commit: head, environments: ['vm'] };
    return { job, candidateId: candidate.id, git };
  };
}

it.runIf(process.env.EX16_REAL === '1')('a new boundary assertion kills the surviving >= mutant only in its own candidate', async ({ onTestFinished }) => {
  const h = new ToolTestHarness(), cwd = path.resolve('pair'), src = path.join(cwd, 'src');
  onTestFinished(() => h.cleanup());
  const freeze = await fixture(h); fs.mkdirSync(src);
  onTestFinished(() => fs.rmSync(src, { recursive: true }));
  const initial = fs.readdirSync(cwd).sort();
  const guest = (dir: string, { pin, workspace, args }: ToolExecution) => spawnSync(process.execPath,
    [path.join(workspace, pin.entry.path), '--line=' + args.line, '--target=' + args.target], { cwd: dir, timeout: 50000 });
  for (const suite of [weak, strong]) {
    const { job, candidateId, git } = await freeze(suite);
    const { report } = await runMutation(h.state, candidateId, job, async input => {
      expect(input).toEqual(job);
      for (const file of [target, test]) fs.writeFileSync(path.join(cwd, file), git('show', input.commit + ':' + file));
      const { status, stdout } = guest(cwd, input);
      return { outcome: 'completed', exitCode: status, stdout, environment: 'vm', source: { commit: input.commit, tree: input.candidateTree! } };
    });
    expect(report).toMatchObject({ status: 'complete', candidateId, coverage: { checked: 5, skipped: 0 } });
    expect(report!.findings.map(f => f.range?.startLine)).toEqual([1, 1, 1, 1, 1]);
    expect(report!.findings.find(f => f.rule === rule)).toMatchObject({ path: target,
      range: { startLine: 1, startColumn: 40, endLine: 1, endColumn: 45 },
      ...(suite === weak ? { severity: 'warning', message: expect.stringMatching(/survived.*equivalent/i), actual: 'coveredBy: ' + test + ':2:28' }
        : { severity: 'info', message: 'Killed', actual: `coveredBy: ${test}:2:28, ${test}:3:3; killedBy: ${test}:3:3` }) });
    expect(git('diff', 'HEAD')).toBe('');
    expect(git('diff', '--cached')).toBe('');
    expect(fs.readFileSync(path.join(cwd, target), 'utf8')).toBe(source);
    expect(fs.readFileSync(path.join(cwd, test), 'utf8')).toBe(suite);
    if (suite === strong) {
      expect(guest(src, job).status).toBe(2); // No local pair: never fall back to the parent's.
      fs.unlinkSync(path.join(cwd, test));
      expect(guest(cwd, job).status).toBe(3);
    }
    expect(fs.readdirSync(cwd).sort()).toEqual(initial);
  }
}, 120000);

const h = new ToolTestHarness();
let job: ToolExecution, candidateId: string;
beforeAll(async () => { ({ job, candidateId } = await (await fixture(h))(weak)); });
afterAll(() => h.cleanup());

it.each<Partial<ToolExecution>>([
  { owner: null }, { owner: { ...owner, attemptId: 'foreign' } }, { candidateTree: null }, { candidateTree: 'a'.repeat(40) },
  { args: { target: 'src/split.ts', line: 2 } }, { environments: [] },
  { args: { target, line: 2 } }, { args: { target, line: 3 } }, { args: { target, line: 1, extra: true } },
  ...['src/../x.ts', 'src/*.ts', 'src/CON.ts', test, 'src/513.ts', 'src/65537.ts'].map(target => ({ args: { target, line: 1 } })),
])('never launches for %j', async over => {
  const execute = vi.fn<ToolExecutor>();
  expect((await runMutation(h.state, candidateId, { ...job, ...over }, execute)).report).toBeNull();
  expect(execute).not.toHaveBeenCalled();
});

it('delegates the admitted job unchanged, once', async () => {
  const execute = vi.fn<ToolExecutor>().mockRejectedValue(new Error('SECRET'));
  expect((await runMutation(h.state, candidateId, job, execute)).result.outcome).toBe('failed');
  expect(execute.mock.calls).toEqual([[job]]);
});

const t = { id: '7', name: 'SECRET', location: { start: { line: 2, column: 28 } } };
const m = { id: '0', mutatorName: 'EqualityOperator', replacement: 'n >= 0', status: 'Survived', statusReason: 'SECRET',
  testsCompleted: 1, coveredBy: ['7'], location: { start: { line: 1, column: 40 }, end: { line: 1, column: 45 } } };
const native = (mutants: unknown[] = [m], tests = [t]) => JSON.stringify({
  schemaVersion: '1.0', framework: { name: 'StrykerJS', version: '10.2.0' }, config: { testRunner: 'vitest', mutate: [target + ':1-1'] },
  files: { [target]: { source, mutants } }, testFiles: { [test]: { source: weak, tests } },
});
const raw = native();
const reply = (over: Partial<ToolExecutionResult> = {}): ToolExecutor => async () => ({
  outcome: 'completed', environment: 'vm', source: { commit: job.commit, tree: job.candidateTree! }, exitCode: 0, stdout: Buffer.from(raw), ...over,
});

it.each<[Partial<ToolExecutionResult>, string]>([
  [{ outcome: 'timeout' }, 'timeout'], [{ stdout: Buffer.from(native([{ ...m, status: 'Timeout' }])) }, 'timeout'],
  [{ stdout: Buffer.from(native([{ id: '1', status: 'NoCoverage' }, { id: '2', status: 'Timeout' }])) }, 'timeout'],
  [{ exitCode: 2 }, 'unavailable'], [{ exitCode: 3 }, 'failed'], [{ environment: 'other' }, 'failed'],
])('discards output on execution failure %#', async (over, outcome) => {
  const run = await runMutation(h.state, candidateId, job, reply(over));
  expect(run).toMatchObject({ result: { outcome, stdout: null, exitCode: over.exitCode ?? null }, report: null });
  if (over.exitCode === 2) expect(run.result.failure).toBe('unsupported-runner');
});

it.each([
  native([]), native([m], []), native([m, { ...m, replacement: 'false' }]), native([m, { ...m, id: '1' }]), native([m], [t, t]),
  native([{ ...m, coveredBy: ['8'] }]), native([{ ...m, status: 'Killed' }]), native([{ ...m, coveredBy: [] }]),
  native([{ ...m, coveredBy: ['7', '8'] }], [t, { ...t, id: '8' }]),
  native(Array.from({ length: 65 }, (_, i) => ({ ...m, id: String(i), replacement: String(i) }))),
  raw.replace('"column":45', '"column":99'), raw.replace('"line":1', '"line":2'), raw.replace('"column":28', '"column":0'),
  raw.replace('EqualityOperator', 'SECRET'), raw.replace('"files":{', '"files":{"other":{},'),
  native([{ ...m, status: 'Killed', killedBy: ['8'] }]), native([{ ...m, testsCompleted: 0 }]), native([{ ...m, status: 'NoCoverage' }]),
  raw.replace('n > 0', 'n < 0'), raw.replace('positive(1)', 'positive(2)'), raw.replace('10.2.0', '10.2.1'),
  raw.replace('{', '{"candidateId":"forged",'), raw.replace('{', '{"schemaVersion":"9",'), raw.slice(0, -1),
  raw.padEnd(MAX_REPORT_BYTES + 1), Buffer.from(raw.replace('SECRET', 'ÿ'), 'latin1'),
])('refuses invalid native report %#', async data => {
  expect(await runMutation(h.state, candidateId, job, reply({ stdout: Buffer.from(data) })))
    .toMatchObject({ report: null, result: { outcome: 'failed', stdout: null } });
});

it('rejects the wrong measured commit or tree', async () => {
  for (const source of [{ commit: 'a'.repeat(40), tree: job.candidateTree! }, { commit: job.commit, tree: 'b'.repeat(40) }])
    expect((await runMutation(h.state, candidateId, job, reply({ source }))).report).toBeNull();
});

it('persists only candidate-bound advisory references, not native output or checks', async () => {
  const { state } = h, { pin, args } = job, writes = vi.spyOn(state, 'writeEntity');
  await runToolInvocation(state, { ...seat, tool, identity: pin.tool.identity, args, candidateId }, pin, async input => {
    const { result, report } = await runMutation(state, candidateId, input, reply());
    expect(report).toMatchObject({ candidateId, findings: [{ rule, actual: 'coveredBy: ' + test + ':2:28' }] });
    expect(JSON.stringify(report) + result.stdout).not.toMatch(/SECRET|export const|n >= 0/);
    return result;
  });
  await vi.waitFor(async () => expect(await readToolInvocation(state, seat)).toMatchObject({ advisory: true, outcome: 'completed',
    report: { status: 'complete', findings: [{ severity: 'warning' }] } }), { timeout: 5000 });
  expect(writes.mock.calls.map(([dir]) => dir)).toEqual(['receipts/toolbox', 'receipts/toolbox']);
  const saved = fs.readFileSync(path.join(h.moePath, 'receipts/toolbox', seat.invocationId + '.json'), 'utf8');
  expect(saved).toContain(candidateId);
  expect(saved).not.toMatch(/SECRET|export const|n >= 0/);
});
