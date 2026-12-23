import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { instantiateRecipe, RECIPE_DEFINITIONS_PATH as defs } from '../context/recipes/recipe.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { readOnlyGitEnv } from '../util/cachedPlanPaths.js';
import { gitExecutable } from '../util/gitExecutable.js';
import { formatFile, importReplace } from './formatImportPatch.js';
import * as host from './host.js';
import type { ToolExecutionResult, ToolExecutor } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';

const h = new ToolTestHarness(), path = 'file.ts', sha = (s: string) => hash('sha256', s);
const format = 'format-file', replace = 'import-replace', before = "import 'old';", after = "import 'new';";
const prefix = '\ufeff// 💡 ' + before + '\r\n', original = prefix + before + '\r\nconst x=1;\r\n';
const formatted = original.replace('x=1', 'x = 1'), fixed = prefix + after + '\r\nconst x=1;\r\n';
const run = (inputs = {}) => instantiateRecipe(h.state, { taskId: 'task-1', recipeId: 'fix', inputs });
const task = () => h.state.getTask('task-1')!;
const git = (...args: string[]) => execFileSync(gitExecutable(), ['-c', 'user.name=T', '-c', 'user.email=t@x.test', ...args],
  { cwd: h.testDir, env: readOnlyGitEnv(), encoding: 'utf8' }).trim();
const write = (file: string, data: string) => fs.writeFileSync(join(h.testDir, file), data);
beforeEach(async () => {
  h.init(); h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION }); h.createEpic(); h.createTask({ status: 'PLANNING' });
  await h.state.load(); h.state.project!.settings.approvalMode = 'TURBO';
  git('init', '-q');
  vi.spyOn(host, 'createToolExecutor');
});
afterEach(() => { vi.restoreAllMocks(); h.state.clearEmitter(); h.cleanup(); });

const manifest = 'moe-toolbox.json', rule = 'local.yaml', tool = 'fixer', language = 'TypeScript';
const config = JSON.stringify({ id: 'rename', language, severity: 'warning', rule: { pattern: before }, fix: after });
const scan = ['scan', '--rule=../tool/local.yaml', '--json=compact', '--custom-languages=ignore', '--'];
function fixture(kind: string, over = {}, source = original, spec = {}) {
  const json = JSON.stringify({ protocol: 1, tools: [{
    id: tool, version: '1', entry: { path: tool, sha256: sha('binary') }, configs: [{ path: rule, sha256: sha(config) }],
    args: [...scan, path],
    environments: ['linux-x64'], outcomes: [kind === format ? 'patch' : 'diagnostics'], triggers: ['on-demand'],
    scope: { read: [path], write: kind === format ? [path] : [] }, limits: { timeoutMs: 1000, maxCpuSeconds: 1, maxOutputBytes: 4096 },
    ...spec,
  }] });
  const { identity } = parseToolboxManifest(json).tools[0], project = h.state.project!;
  const approval = { project: project.id, tool, identity };
  Object.assign(project.settings, { toolbox: { approvals: [approval] }, checkEnvironments: ['vm'] });
  const expected = kind === format ? formatted : fixed;
  const params = { path, originalSha256: sha(source), expectedSha256: sha(expected), tool, identity,
    ...(kind === replace ? { before, after } : {}), ...over };
  const recipe = { id: 'fix', version: 1, kind, params, requiredChecks: [{ id: 'lint', command: 'lint' }] };
  write(path, source); write('other.ts', source); write(rule, config); write(tool, 'binary'); write(manifest, json);
  write(defs, JSON.stringify({ version: 1, recipes: [recipe] }));
  git('add', path, defs, 'other.ts', rule, tool, manifest); git('commit', '-qm', 'base');
  return { params, expected, approval };
}

it.each([format, replace])('plans %s without executing a tool and refuses a repeat', async kind => {
  const { params, expected } = fixture(kind);
  expect(await run()).toMatchObject({ instantiated: true });
  expect(task().implementationPlan).toEqual([expect.objectContaining({ affectedFiles: [path] })]);
  const contract = task().executionContract!;
  expect(contract).toMatchObject({ approvedScope: [path], checkRefs: ['lint'], requiredChecks: [{ configs: [defs] }] });
  for (const pin of [params.identity, params.expectedSha256]) expect(JSON.stringify(contract)).toContain(pin);
  write(path, expected); git('commit', '-qam', 'fixed');
  expect(await run()).toMatchObject({ instantiated: false, fallback: 'ordinary-planning', reason: 'patch-source-mismatch' });
  expect(host.createToolExecutor).not.toHaveBeenCalled();
});

it.each([
  [format, { extra: true }], [format, { before, after }], [format, { expectedSha256: sha(original) }],
  [format, { path: './file.ts' }], [format, { path: '.MOE/x' }], [format, { tool: 'bad/id' }],
  [format, { identity: sha('tool') }], [format, { expectedSha256: 'bad' }], [replace, { after: undefined }],
  [replace, { before: 'important' }], [replace, { after: after + '\nrun()' }], [replace, { after: before }],
] as const)('refuses %s params %j', async (kind, over) => {
  fixture(kind, over);
  expect(await run()).toEqual({ instantiated: false, fallback: 'ordinary-planning', reason: 'patch-definition-invalid' });
});

it.each(['inputs', 'changed', 'executable', 'binary'])('requires empty inputs and exact regular text: %s', async fault => {
  const source = fault === 'binary' ? 'bad\0text' : original;
  fixture(replace, { originalSha256: sha(source) }, fault === 'changed' ? 'other' : source);
  if (fault === 'executable') { git('update-index', '--chmod=+x', path); git('commit', '-qm', 'mode'); }
  expect(await run(fault === 'inputs' ? { after } : {})).toEqual({ instantiated: false, fallback: 'ordinary-planning',
    reason: fault === 'inputs' ? 'patch-inputs-invalid' : 'patch-source-mismatch' });
});

const owner = { taskId: 'task-1', attemptId: 'attempt-1', generation: 1 };
function hit(file = path, line = 1, start = Buffer.byteLength(prefix)) {
  const byteOffset = { start, end: start + Buffer.byteLength(before) };
  return { file, language, text: before, ruleId: 'rename', range: { byteOffset, start: { line, column: 0 }, end: { line, column: before.length } } };
}
async function bound(kind: string, over = {}, source = original, spec = {}) {
  const data = fixture(kind, over, source, spec);
  expect(await run()).toMatchObject({ instantiated: true });
  const project = h.state.project!, commit = task().recipeInstance!.commit, tree = task().requiredCheckSnapshot!.revision;
  const job = { owner, workspace: { path: h.testDir }, baseTree: tree };
  const stdout = Buffer.from(kind === format ? formatted : JSON.stringify([hit()]));
  const reply: ToolExecutionResult = { outcome: 'completed', exitCode: 0, environment: 'vm', source: { commit, tree }, stdout };
  const execute = vi.fn<ToolExecutor>().mockResolvedValue(reply);
  vi.mocked(host.createToolExecutor).mockReturnValue(execute);
  const { prepare } = kind === format ? formatFile : importReplace;
  const patch = () => prepare(h.testDir, task(), { project, job, environments: ['vm'] });
  return { ...data, patch, execute, reply, commit, tree, settings: project.settings };
}

it.each([format, replace])('prepares exact %s bytes from the committed manifest and pinned tool', async kind => {
  const { patch, params, expected, execute, commit, tree } = await bound(kind);
  write(manifest, '{}'); write(path, 'dirty');
  expect(await patch()).toStrictEqual({ ok: true, baseCommit: commit, verify: expect.any(Function),
    producer: { tool, identity: params.identity },
    edit: { path, originalSha256: sha(original), expectedSha256: sha(expected), bytes: Buffer.from(expected) } });
  expect(execute.mock.calls).toEqual([[{ pin: expect.objectContaining({ tool: expect.objectContaining({ identity: params.identity }) }),
    args: {}, commit, candidateTree: tree, owner, workspace: h.testDir, projectPath: h.testDir, environments: ['vm'] }]]);
});
const refused = { ok: false, reason: 'patch-preparation-refused' };
it.each(['unapproved', 'disabled', 'missing', 'config', 'entry', 'identity', 'scope', 'advisory'])('never runs a bad pin: %s', async fault => {
  const spec = fault === 'scope' ? { scope: { read: [], write: [path, 'other.ts'] } }
    : fault === 'advisory' ? { outcomes: ['diagnostics'], scope: { read: [path], write: [] } } : {};
  const { patch, execute, settings, approval } = await bound(format, fault === 'identity' ? { identity: 'sha256:' + sha('old') } : {}, original, spec);
  if (fault === 'unapproved') Object.assign(settings, { toolbox: null });
  if (fault === 'disabled') Object.assign(settings, { toolbox: { approvals: [approval], disabled: [tool] } });
  if (fault === 'missing') fs.unlinkSync(join(h.testDir, tool));
  if (fault === 'entry' || fault === 'config') write(fault === 'entry' ? tool : rule, 'drift');
  expect(await patch()).toStrictEqual(refused);
  expect(execute).not.toHaveBeenCalled();
});

it.each([{ stdout: Buffer.from('SECRET') }, { exitCode: 1 }, { outcome: 'timeout' }, { environment: 'other' },
  { source: { commit: 'b'.repeat(40) } }, { source: { tree: 'a'.repeat(40) } }])('refuses an untrusted formatter result %j', async change => {
  const { patch, reply, execute } = await bound(format);
  if (change.source) Object.assign(reply.source!, change.source);
  else Object.assign(reply, change);
  expect(await patch()).toStrictEqual(refused);
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['two matches', 'wrong path', 'other literal', 'other hash'])('refuses a preview with %s', async fault => {
  const other = 'other.ts', double = original + before + '\r\n';
  const spec = { scope: { read: [other], write: [] }, args: [...scan, other] };
  const over = fault === 'other literal' ? { after: "export * from 'new';" } : fault === 'other hash' ? { expectedSha256: sha('other') }
    : fault === 'two matches' ? { expectedSha256: sha(fixed + before + '\r\n') } : {};
  const { patch, reply, execute } = await bound(replace, over, fault === 'two matches' ? double : original, fault === 'wrong path' ? spec : {});
  if (fault === 'two matches') reply.stdout = Buffer.from(JSON.stringify([hit(), hit(path, 3, Buffer.byteLength(original))]));
  if (fault === 'wrong path') reply.stdout = Buffer.from(JSON.stringify([hit(other)]));
  expect(await patch()).toStrictEqual(refused);
  expect(execute).toHaveBeenCalledOnce();
});
