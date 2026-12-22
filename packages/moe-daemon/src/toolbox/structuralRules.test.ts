import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { readOnlyGitEnv } from '../util/cachedPlanPaths.js';
import { gitExecutable } from '../util/gitExecutable.js';
import { parseDiagnosticReport } from './diagnostics.js';
import { readToolInvocation, runToolInvocation, type ToolExecution, type ToolExecutionResult, type ToolExecutor } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';
import { runStructuralRule } from './structuralRules.js';
import { pinTool } from './trust.js';

const h = new ToolTestHarness(), sha = (s: string) => createHash('sha256').update(s).digest('hex');
const file = (p: string) => path.join(h.testDir, p), ts = 'file.ts', py = 'file.py', config = 'local.yaml';
const before = "old('π')", after = "fresh('π')", prefix = '// 🧭 ' + before + '\r\n', original = prefix + before + '\r\n';
const start = Buffer.byteLength(prefix), byteOffset = { start, end: start + Buffer.byteLength(before) };
const id = 'local.old-call', tool = 'calls', language = 'TypeScript';
const ast = { id, language, severity: 'warning', rule: { pattern: before }, fix: after };
const python = { ...ast, language: 'Python', fix: undefined };
const local = { id, languages: ['python'], pattern: 'old($X)', message: 'review', severity: 'WARNING' };
const semgrep = { rules: [local] };
const astArgs = ['scan', '--rule=../tool/local.yaml', '--json=compact', '--custom-languages=ignore', '--'];
const semArgs = ['scan', '--config=../tool/local.yaml', '--json', '--metrics=off', '--disable-version-check', '--no-rewrite-rule-ids', '--'];
const range = { byteOffset, start: { line: 1, column: 0 }, end: { line: 1, column: 8 } };
const hit = { text: before, file: ts, language, ruleId: id, range, severity: 'warning', message: 'SECRET' };
const fixed = { ...hit, replacement: after, replacementOffsets: byteOffset };
const semHit = { check_id: id, path: py, start: { line: 2, col: 1, offset: start }, end: { line: 2, col: 10, offset: byteOffset.end } };
const scan = { results: [semHit], errors: [], paths: { scanned: [py] } };
const limits = { timeoutMs: 1000, maxOutputBytes: 262144, maxCpuSeconds: 1 };
let commit: string, tree: string;

beforeAll(async () => {
  h.init(); h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION }); await h.state.load();
  const git = (...args: string[]) => execFileSync(gitExecutable(), ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd: h.testDir, env: readOnlyGitEnv(), encoding: 'utf8' }).trim();
  fs.writeFileSync(file('scanner'), 'native');
  fs.writeFileSync(file(ts), original);
  fs.writeFileSync(file(py), original.replace('//', '##'));
  fs.writeFileSync(file('big.ts'), 'x'.repeat(65537));
  fs.writeFileSync(file('binary.ts'), Buffer.from([255]));
  git('init', '-q'); git('add', ts, py, 'big.ts', 'binary.ts'); git('commit', '-qm', 'source');
  commit = git('rev-parse', 'HEAD'); tree = git('rev-parse', 'HEAD^{tree}');
});
afterAll(() => h.cleanup());

async function job(rule: unknown = ast, target = ts, over = {}): Promise<ToolExecution> {
  const data = typeof rule === 'string' ? rule : JSON.stringify(rule);
  const flags = rule && typeof rule === 'object' && 'rules' in rule ? semArgs : astArgs;
  fs.writeFileSync(file(config), data);
  const manifest = parseToolboxManifest(JSON.stringify({ protocol: 1, tools: [{
    id: tool, version: '1', entry: { path: 'scanner', sha256: sha('native') }, configs: [{ path: config, sha256: sha(data) }],
    args: [...flags, target], environments: ['linux-x64'], outcomes: ['diagnostics'],
    triggers: ['on-demand'], scope: { read: [target], write: [] }, limits, ...over,
  }] }));
  const project = h.state.project!, approvals = [{ project: project.id, tool, identity: manifest.tools[0].identity }];
  Object.assign(project.settings, { checkEnvironments: ['vm'], toolbox: { approvals } });
  const pin = await pinTool({ project, projectRoot: h.testDir, manifest, toolId: tool });
  return { pin, args: {}, projectPath: h.testDir, workspace: h.testDir, owner: null, commit, candidateTree: tree, environments: ['vm'] };
}

const execute = vi.fn<ToolExecutor>();
function run(input: ToolExecution, output: unknown, over: Partial<ToolExecutionResult> = {}) {
  execute.mockReset().mockResolvedValue({ outcome: 'completed', exitCode: 0, environment: 'vm', source: { commit, tree },
    stdout: Buffer.from(JSON.stringify(output)), ...over });
  return runStructuralRule(input, execute);
}
const report = (result: ToolExecutionResult) => parseDiagnosticReport(result.stdout?.toString() ?? '', result.outcome === 'completed');

it.each([
  [ts, ast, [fixed], astArgs, 9], [py, python, [{ ...hit, file: py, language: 'Python' }], astArgs, 9],
  [py, semgrep, scan, semArgs, 10],
] as const)('maps %s hits from %j to structural warnings', async (target, rule, output, args, endColumn) => {
  const input = await job(rule, target), { result, preview } = await run(input, output);
  expect(execute.mock.calls).toEqual([[input]]);
  expect(input.pin.tool.args).toEqual([...args, target]);
  expect(report(result)).toMatchObject({ status: 'complete', tool, coverage: { checked: 1, total: 1, skipped: 0 },
    findings: [{ rule: id, path: target, severity: 'warning', message: expect.stringMatching(/structural.*not semantic proof/i),
      range: { startLine: 2, startColumn: 1, endLine: 2, endColumn } }] });
  expect(result.stdout!.toString()).not.toMatch(/SECRET|old\('|fresh\('/);
  if (target === py) expect(preview).toBeNull();
});

it('previews only the matched bytes, not the identical comment; preserves UTF-8 and CRLF', async () => {
  const input = await job(), { preview } = await run(input, [fixed]);
  expect(preview).toEqual({ path: ts, commit, byteOffset, before, after, originalSha256: sha(original),
    expectedSha256: sha(prefix + after + '\r\n'), rule: { id, version: '1', identity: input.pin.tool.identity, configSha256: sha(JSON.stringify(ast)) } });
  expect(fs.readFileSync(file(ts), 'utf8')).toBe(original);
});

it('counts a scanned target with no hits', async () => {
  const { result, preview } = await run(await job(semgrep, py), { ...scan, results: [] });
  expect(report(result)).toMatchObject({ status: 'complete', coverage: { checked: 1 }, findings: [] });
  expect(preview).toBeNull();
});

async function refused(input: ToolExecution) {
  const { result, preview } = await run(input, []);
  expect(execute).not.toHaveBeenCalled();
  expect({ outcome: result.outcome, stdout: result.stdout, preview }).toEqual({ outcome: 'failed', stdout: null, preview: null });
}
it('refuses drifted bytes and dynamic input before execution', async () => {
  const input = await job();
  await refused({ ...input, args: { config: 'auto' } });
  const data = input.pin.configs[0].data;
  data.write('Fresh', data.indexOf('fresh'));
  await refused(input);
});
it.each(['config', 'args', 'commit', 'workspace', 'candidateTree', 'environments'] as const)('does not delegate mutated %s during the Git read', async changed => {
  const input = await job(), pending = run(input, [fixed]);
  if (changed === 'config') input.pin.configs[0].data.fill(0);
  else if (changed === 'args') input.args.config = 'auto';
  else if (changed === 'environments') input.environments = ['other'];
  else input[changed] = 'other';
  expect((await pending).result.outcome).toBe('failed');
  expect(execute).not.toHaveBeenCalled();
});
it('does not delegate drifted native entry bytes', async () => {
  const input = await job();
  input.pin.entry.data[0] ^= 1;
  await refused(input);
});
it.each([
  [ast, ts, { entry: { path: 'scanner', sha256: sha('native'), runtime: 'node' } }],
  [ast, ts, { arguments: [{ name: 'x', type: 'path' }] }], [ast, ts, { outcomes: ['diagnostics', 'summary'] }],
  [ast, ts, { configs: [] }], [ast, ts, { scope: { read: [ts, py], write: [] } }], [ast, 'other.js', {}],
  ['not JSON', ts, {}], ['{"id":"shadow",' + JSON.stringify(ast).slice(1), ts, {}], [python, ts, {}],
  [{ ...ast, rule: { pattern: before, regex: '.' } }, ts, {}], [{ ...ast, severity: 'error' }, ts, {}],
  [semgrep, ts, {}], [{ rules: [local, local] }, py, {}], [{ rules: [{ ...local, fix: after }] }, py, {}],
  [{ rules: [{ ...local, severity: 'INFO' }] }, py, {}], [{ rules: [{ ...local, message: '' }] }, py, {}],
  [{ ...ast, id: '' }, ts, {}], [{ ...ast, fix: 'x'.repeat(1024) }, ts, { limits: { ...limits, maxOutputBytes: 1024 } }],
] as const)('refuses incompatible pins or rules #%#', async (rule, target, over) => refused(await job(rule, target, over)));

it('delegates only the requested rule version', async () => {
  const v1 = await job(), v2 = await job(ast, ts, { version: '2' });
  expect(v2.pin.tool.identity).not.toBe(v1.pin.tool.identity);
  const { preview } = await run(v2, [hit]);
  expect(execute.mock.calls[0][0].pin).toBe(v2.pin);
  expect(preview?.rule).toMatchObject({ id, version: '2', identity: v2.pin.tool.identity });
});

it.each(['auto', 'p/python', 'https://example.org/r.yaml', '../tool/../local.yaml'])('never launches Semgrep config %s', async p =>
  refused(await job(semgrep, py, { args: ['scan', '--config=' + p, ...semArgs.slice(2), py] })));
it.each([[...astArgs, py], ['scan', '--update-all', ...astArgs.slice(1), ts], [...astArgs, ts, '--extra']])(
  'refuses altered ast-grep argv #%#', async (...args) => refused(await job(ast, ts, { args })));
it.each(['missing.ts', 'big.ts', 'binary.ts'])('does not scan unavailable source: %s', async p => refused(await job(ast, p)));

it('never falls back when the engine is unavailable', async () => {
  const { result, preview } = await run(await job(), [], { outcome: 'unavailable', exitCode: null, stdout: null });
  expect([result.outcome, result.stdout, preview, execute.mock.calls.length]).toEqual(['unavailable', null, null, 1]);
});
it('ignores dirty worktree bytes', async () => {
  fs.writeFileSync(file(ts), 'different');
  try {
    expect((await run(await job(), [fixed])).preview?.originalSha256).toBe(sha(original));
    expect(fs.readFileSync(file(ts), 'utf8')).toBe('different');
  } finally { fs.writeFileSync(file(ts), original); }
});

async function invalid(input: ToolExecution, data: unknown, over: Partial<ToolExecutionResult> = {}) {
  const { result, preview } = await run(input, data, over);
  expect([result.outcome, result.stdout, preview]).toEqual(['failed', null, null]);
}
it.each([
  { file: py }, { ruleId: 'other' }, { language: 'Python' }, { severity: 'error' }, { range: { ...range, start: { line: -1, column: 0 } } },
])('rejects inconsistent AST metadata %j', async change => invalid(await job(), [{ ...fixed, ...change }]));
it.each([
  { errors: [{}] }, { paths: { scanned: [] } }, { skipped_rules: [id] }, { results: [{ ...semHit, check_id: 'other' }] },
  { results: [{ ...semHit, path: ts }] }, { results: [{ ...semHit, end: semHit.start }] },
])('refuses misbound or incomplete Semgrep scans #%#', async change => invalid(await job(semgrep, py), { ...scan, ...change }));

it.each([
  { environment: 'other' }, { exitCode: 1 }, { source: null }, { stdout: Buffer.from('[') }, { stdout: Buffer.from([255]) },
  { stdout: Buffer.from('[{"ruleId":"other",' + JSON.stringify(fixed).slice(1) + ']') },
])('rejects bad execution or malformed JSON #%#', async over => invalid(await job(), [fixed], over));
it('checks both source identities', async () => {
  const input = await job();
  for (const source of [{ commit: tree, tree }, { commit, tree: commit }]) await invalid(input, [fixed], { source });
});
it('retains timeout, not partial stdout', async () => {
  const { result, preview } = await run(await job(), [fixed], { outcome: 'timeout', exitCode: null });
  expect([result.outcome, result.stdout, preview]).toEqual(['timeout', null, null]);
});
it('drops executor tails before returning a result', async () => {
  const extra = { exitCode: 0, outputTail: 'SECRET' };
  const { result } = await run(await job(), [fixed], extra);
  expect(result.outcome).toBe('completed');
  expect(JSON.stringify(result)).not.toContain('SECRET');
});
it('bounds native JSON and expanded reports separately', async () => {
  const limited = (maxOutputBytes: number) => job(semgrep, py, { limits: { ...limits, maxOutputBytes } });
  const data = { ...scan, results: Array(6).fill(semHit) };
  expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(1024);
  await invalid(await limited(1024), data);
  await invalid(await limited(1024), { ...scan, padding: ' '.repeat(1024) });
  await invalid(await limited(524288), { ...scan, padding: ' '.repeat(262144) });
});

it('passes only advisory diagnostics through EX-06', async () => {
  const { pin } = await job(), request = { scope: 'project', invocationId: 'inv-' + 'a'.repeat(32) };
  await runToolInvocation(h.state, { ...request, tool, identity: pin.tool.identity, args: {} }, pin, async input => (await run(input, [fixed])).result);
  await vi.waitFor(async () => expect(await readToolInvocation(h.state, request)).toMatchObject({ advisory: true,
    outcome: 'completed', report: { status: 'complete', findingCount: 1, findings: [{ severity: 'warning' }] } }), { timeout: 5000 });
  const receipt = fs.readFileSync(path.join(h.moePath, 'receipts/toolbox', request.invocationId + '.json'), 'utf8');
  expect(receipt).not.toMatch(/SECRET|old\('|fresh\('|preview|originalSha256|stdout/);
  expect(h.state.receipts.size + h.state.checkRuns.size).toBe(0);
});

const comment = { start: 8, end: 17 };
const second = { ...hit, range: { byteOffset: comment, start: { line: 0, column: 5 }, end: { line: 0, column: 13 } } };
it.each([
  ['zero hits', []], ['disjoint', [fixed, second]], ['overlap', [fixed, fixed]], ['stale text', [{ ...hit, text: 'other' }]],
  ['wrong occurrence', [{ ...hit, range: { ...range, byteOffset: comment } }]],
  ['split byte', [{ ...hit, range: { ...range, byteOffset: { start, end: start + 6 } } }]],
  ['injected fix', [{ ...fixed, replacement: 'other()' }]], ['shifted fix', [{ ...fixed, replacementOffsets: comment }]],
])('refuses %s rather than guessing a patch', async (_, hits) => invalid(await job(), hits));
it.each([{ rule: { pattern: 'old($X)' } }, { fix: 'fresh($X)' }, { fix: before }])(
  'refuses templates or no-op before scanning: %j', async change => refused(await job({ ...ast, ...change })));
it('requires a literal config match, even with correct offsets', async () => {
  await invalid(await job({ ...ast, rule: { pattern: 'other()' } }), [fixed]);
  const pattern = "red('π')";
  await invalid(await job({ ...ast, rule: { pattern } }), [{ ...fixed, text: pattern }]);
});
it('preserves a pinned multiline literal exactly', async () => {
  const fix = "fresh(\r\n\t'π'\r\n)";
  const { preview } = await run(await job({ ...ast, fix }), [hit]);
  expect(preview).toMatchObject({ after: fix, expectedSha256: sha(prefix + fix + '\r\n') });
});
it('refuses a postimage too large to reverify', async () => invalid(await job({ ...ast, fix: 'x'.repeat(65536) }), [hit]));
it('cannot upgrade match-only rules to edits', async () => {
  await invalid(await job({ ...ast, fix: undefined }), [fixed]);
  await invalid(await job(semgrep, py), { ...scan, results: [{ ...semHit, extra: { fix: after } }] });
});
