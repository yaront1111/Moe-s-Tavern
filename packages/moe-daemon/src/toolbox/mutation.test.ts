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
describe('SECRET', () => { it('one', () => expect(positive(1)).toBe(true));\n});\n`;
const falsy = weak.replace('positive(1)).toBe(true)', 'positive(-1)).toBeFalsy()');
const strong = weak.replace('\n});', "\n  it('zero', () => expect(positive(0)).toBe(false));\n});");
const owner = { taskId: 'task-1', attemptId: 'attempt-1', generation: 1 }, revision = { planRevision: 1, approvedPlanRevision: 1 };
const seat = { ...owner, workerId: 'worker-1', sessionId: 'seat', scope: 'task', invocationId: 'inv-' + 'a'.repeat(32) };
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
    limits: { timeoutMs: 60000, maxOutputBytes: MAX_REPORT_BYTES, maxCpuSeconds: 60 } }] }));
  const project = state.project!, approvals = [{ project: project.id, tool, identity: manifest.tools[0].identity }];
  Object.assign(project.settings, { toolbox: { approvals }, checkEnvironments: ['vm'] });
  const pin = await pinTool({ project, projectRoot: workspace, manifest, toolId: tool });
  const git = (...args: string[]) => execFileSync(gitExecutable(), ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd: workspace, env: readOnlyGitEnv(), encoding: 'utf8' });
  function save(...fixtures: [string, string, string?][]) {
    for (const [stem, code, suite = weak] of fixtures)
      for (const [ext, data] of [['.ts', code], ['.test.ts', suite]]) fs.writeFileSync(path.join(workspace, 'src', stem + ext), data);
    git('add', 'src'); git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD', 'HEAD^{tree}').trim().split('\n');
  }
  git('init', '-q'); fs.mkdirSync(path.join(workspace, 'src'));
  const [baseRevision] = save(['positive', source.replace('n >', 'n <') + '// deleted\n']);
  return async (suite: string) => {
    const [commit, candidateTree] = save(['positive', source, suite], ['split', '// comment\u2028' + source],
      ['513', 'x'.repeat(513)], ['65537', source + 'x'.repeat(65537)]);
    const { candidate } = await recordCandidate(state, { ...owner, treeSha: candidateTree, baseRevision, deliveryTarget: 'main' });
    const job: ToolExecution = { owner, workspace, projectPath: workspace, pin, args: { target, line: 1 }, candidateTree, commit, environments: ['vm'] };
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
  for (const suite of [weak, falsy, strong]) {
    const { job, candidateId, git } = await freeze(suite);
    const { report } = await runMutation(h.state, candidateId, job, async input => {
      expect(input).toEqual(job);
      for (const file of [target, test]) fs.writeFileSync(path.join(cwd, file), git('show', input.commit + ':' + file));
      const { status, stdout } = guest(cwd, input);
      return { outcome: 'completed', exitCode: status, stdout, environment: 'vm', source: { commit: input.commit, tree: input.candidateTree! } };
    });
    expect(report).toMatchObject({ status: 'complete', candidateId, coverage: { checked: 5, skipped: 0 } });
    expect(report!.findings.find(f => f.rule === rule)).toMatchObject({ path: target,
      range: { startLine: 1, startColumn: 40, endLine: 1, endColumn: 45 },
      ...(suite !== strong ? { severity: 'warning', message: expect.stringMatching(/survived.*equivalent/i), actual: 'coveredBy: ' + test + ':2:28' }
        : { severity: 'info', message: 'Killed', actual: `coveredBy: ${test}:2:28, ${test}:3:3; killedBy: ${test}:3:3` }) });
    if (suite === falsy) expect(report!.findings.find(f => f.rule.startsWith('ArrowFunction:')))
      .toMatchObject({ severity: 'warning', actual: 'static; testsCompleted: 1' });
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('');
    for (const [file, data] of [[target, source], [test, suite]]) expect(fs.readFileSync(path.join(cwd, file), 'utf8')).toBe(data);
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

const tests = Array.from({ length: 12 }, (_, i) => ({ id: String(i + 7), name: 'SECRET' + i, location: { start: { line: 2, column: 28 + i } } }));
const [t] = tests, framework = { name: 'StrykerJS', version: '10.2.0' }, emptyKill = { status: 'Killed', coveredBy: [], killedBy: ['7'] };
const m = { id: '0', mutatorName: 'EqualityOperator', replacement: 'n >= 0', status: 'Survived', statusReason: 'SECRET',
  testsCompleted: 1, coveredBy: ['7'], location: { start: { line: 1, column: 40 }, end: { line: 1, column: 45 } } };
const config = { testRunner: 'vitest', plugins: ['@stryker-mutator/vitest-runner'], reporters: ['json'], jsonReporter: { fileName: 'out.json' },
  configFile: 'job.json', checkers: [], appendPlugins: [], dryRunOnly: false, ignoreStatic: false, coverageAnalysis: 'perTest',
  mutate: [target + ':1-1'], concurrency: 1, inPlace: false, incremental: false, symlinkNodeModules: false };
const native = (mutants: unknown[] = [m], tests = [t], overrides = {}) => JSON.stringify({ schemaVersion: '1.0', framework,
  thresholds: { high: 80, low: 60 }, config, files: { [target]: { language: 'typescript', source, mutants } },
  testFiles: { [test]: { source: weak, tests } }, ...overrides }), raw = native();
type Reply = Partial<ToolExecutionResult> & { commit?: string; tree?: string };
const reply = ({ commit = job.commit, tree = job.candidateTree!, ...over }: Reply = {}): ToolExecutor => async () => ({
  outcome: 'completed', environment: 'vm', source: { commit, tree }, exitCode: 0, stdout: Buffer.from(raw), ...over });

it.each<[Reply | null, string, string?]>([
  [null, 'failed'], [{ commit: 'a'.repeat(40) }, 'failed'], [{ tree: 'b'.repeat(40) }, 'failed'],
  [{ outcome: 'timeout' }, 'timeout'], [{ stdout: Buffer.from(native([{ ...m, status: 'Timeout' }])) }, 'timeout'],
  [{ stdout: Buffer.from(native([{ id: '1', status: 'NoCoverage' }, { id: '2', status: 'Timeout' }])) }, 'timeout'],
  [{ exitCode: 2 }, 'unavailable', 'unsupported-runner'], [{ exitCode: 3 }, 'failed'], [{ environment: 'other' }, 'failed'],
])('discards output on execution failure %#', async (over, outcome, failure) => {
  const execute = over ? vi.fn(reply(over)) : vi.fn<ToolExecutor>().mockRejectedValue(new Error('SECRET'));
  const run = await runMutation(h.state, candidateId, job, execute);
  expect(execute.mock.calls).toEqual([[job]]);
  expect(run).toMatchObject({ result: { outcome, stdout: null, exitCode: over?.exitCode ?? null, ...(failure && { failure }) }, report: null });
});

it.each([
  ...Object.entries(config).map(([k, v]) => native([m], [t], { config: { ...config, [k]: Array.isArray(v) ? [...v, 'SECRET'] : true } })),
  ...[undefined, { high: 101, low: 0 }, { high: 100, low: -1 }, { high: 80, low: 1.5 }].map(thresholds => native([m], [t], { thresholds })),
  raw.replace('"language":"typescript",', ''), native([m], [t], { projectRoot: 1 }),
  ...[{ branding: {} }, { branding: { homepageUrl: 'https://stryker-mutator.io/a b' } }, { branding: { homepageUrl: 'https://other.test' } },
    { dependencies: { x: 1 } }].map(extra => native([m], [t], { framework: { ...framework, ...extra } })),
  ...[{ static: 'no' }, { statusReason: null }, { description: 1 }, { duration: '1' }, { coveredBy: ['8'] }, { coveredBy: [] },
    { status: 'Killed' }, { status: 'Killed', killedBy: ['8'] }, { ...emptyKill, static: false }, { testsCompleted: 0 }, { status: 'NoCoverage' },
    { static: true, coveredBy: [], testsCompleted: 0 }, { static: true, coveredBy: [], status: 'NoCoverage' }].map(extra => native([{ ...m, ...extra }])),
  native([]), native([m], []), native([m, { ...m, replacement: 'false' }]), native([m, { ...m, id: '1' }]), native([m], [t, t]),
  native([{ ...m, coveredBy: ['7', '8'] }], [t, { ...t, id: '8' }]),
  native([m, { ...m, id: '1', replacement: 'false', status: 'Ignored', testsCompleted: undefined, coveredBy: ['8'] }]),
  native(Array.from({ length: 65 }, (_, i) => ({ ...m, id: String(i), replacement: String(i) }))),
  raw.replace('"column":45', '"column":99'), raw.replace('"line":1', '"line":2'), raw.replace('"column":28', '"column":0'),
  raw.replace('EqualityOperator', 'SECRET'), raw.replace('"files":{', '"files":{"other":{},'), raw.replace('n > 0', 'n < 0'),
  raw.replace('positive(1)', 'positive(2)'), raw.replace('10.2.0', '10.2.1'), raw.replace('{', '{"candidateId":"forged",'),
  raw.replace('{', '{"schemaVersion":"9",'), raw.slice(0, -1), raw.padEnd(MAX_REPORT_BYTES + 1), Buffer.from(raw.replace('SECRET', 'ÿ'), 'latin1'),
])('refuses invalid native report %#', async data => {
  expect(await runMutation(h.state, candidateId, job, reply({ stdout: Buffer.from(data) })))
    .toEqual({ report: null, result: { outcome: 'failed', stdout: null, environment: null, source: null, exitCode: null } });
});

it('persists only candidate-bound advisory references, not native output or checks', async () => {
  const { state } = h, { pin, args } = job, writes = vi.spyOn(state, 'writeEntity');
  const mutants = [{ static: true, coveredBy: [] }, { testsCompleted: 3 }, { status: 'Killed', testsCompleted: 13, killedBy: ['7', '7'] },
    { ...emptyKill, static: true }, { testsCompleted: 12, coveredBy: tests.map(t => t.id) },
    ...['NoCoverage', 'RuntimeError', 'Ignored'].map(status => ({ status, testsCompleted: undefined, coveredBy: status === 'Ignored' ? undefined : [] })),
  ].map((extra, i) => ({ ...m, ...extra, id: String(i + 1), replacement: String(i) }));
  const ref = test + ':2:28', ten = tests.slice(0, 10).map(t => test + ':2:' + t.location.start.column).join(', ');
  await runToolInvocation(state, { ...seat, tool, identity: pin.tool.identity, args, candidateId }, pin, async input => {
    const { result, report } = await runMutation(state, candidateId, input, reply({ stdout: Buffer.from(native([m, ...mutants], tests)) }));
    expect(report).toMatchObject({ candidateId, coverage: { total: 9, checked: 6, skipped: 3 }, findings: [{ rule, actual: 'coveredBy: ' + ref },
      { actual: 'static; testsCompleted: 1' }, { actual: `coveredBy: ${ref}; testsCompleted: 3` },
      { actual: `coveredBy: ${ref}; killedBy: ${ref}` }, { actual: `killedBy: ${ref}` }, { actual: `coveredBy: ${ten}, ...; testsCompleted: 12` }] });
    expect(JSON.stringify(report) + result.stdout).not.toMatch(/SECRET|export const|n >= 0/);
    return result;
  });
  await vi.waitFor(async () => expect(await readToolInvocation(state, seat)).toMatchObject({ advisory: true, outcome: 'completed',
    report: { status: 'complete', findings: ['warning', 'warning', 'warning', 'info', 'info', 'warning'].map(severity => ({ severity })) } }), { timeout: 5000 });
  expect(writes.mock.calls.map(([dir]) => dir)).toEqual(['receipts/toolbox', 'receipts/toolbox']);
  const saved = fs.readFileSync(path.join(h.moePath, 'receipts/toolbox', seat.invocationId + '.json'), 'utf8');
  expect(saved).toContain(candidateId);
  expect(saved).not.toMatch(/SECRET|export const|n >= 0/);
});
