import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { once } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { createInterface } from 'readline';

type Json = Record<string, unknown>;
type Reply = { id: number; result?: Json & { content?: Array<{ text: string }> }; error?: { message: string; data?: { codeName?: string } } };

const children: ChildProcess[] = [];
let scratch = '';
const bundle = (...parts: string[]) => path.join(scratch, 'moe', ...parts);
const release = () => fs.writeFileSync(bundle('release'), '');
const repoRoot = path.resolve(__dirname, '../../..');
const examples = path.join(repoRoot, 'examples/toolbox');

function prepareBundle() {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'moe-toolbox-')));
  buildBundle();
}

// The host checks the canonical path of the compiled module. Neither tsx nor the project's scripts qualify.
function buildBundle() {
  const cwd = path.resolve(__dirname, '../../moe-daemon'), out = bundle('daemon');
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noCheck', '--outDir', out,
    '--declaration', 'false', '--declarationMap', 'false'], { cwd });
  fs.copyFileSync(path.join(cwd, 'package.json'), path.join(out, 'package.json'));
  fs.symlinkSync(path.join(cwd, 'node_modules'), path.join(out, 'node_modules'), 'junction');
}

afterEach(async () => {
  if (!scratch) return;
  if (fs.existsSync(bundle())) release();
  for (const child of children.splice(0).reverse()) {
    if (child.exitCode === null && child.signalCode === null && child.kill('SIGKILL')) await once(child, 'exit');
  }
  await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  scratch = '';
}, 30_000);

const readJson = (...file: string[]): Json => JSON.parse(fs.readFileSync(path.join(...file), 'utf8')) as Json;
/** Polls until check passes: a reload has no fixed duration. */
const eventually = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: 30_000, interval: 50 });

function start(args: string[], env: NodeJS.ProcessEnv): { child: ChildProcess; tail: () => string } {
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  children.push(child);
  let tail = '';
  for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => { tail = (tail + chunk).slice(-2000); });
  return { child, tail: () => `exit ${child.exitCode}; output: ${tail}` };
}

async function startDaemon(dir: string): Promise<Json> {
  fs.mkdirSync(path.join(dir, '.moe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.moe/project.json'), JSON.stringify({ id: `proj-${path.basename(dir)}`, name: 'p', rootPath: dir }));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  await once(probe.close(), 'close');
  // Scrubbed: no seat identity, and a scratch HOME, so nothing reads or writes the developer's ~/.moe.
  const { PATH, SystemRoot, TEMP, TMP } = process.env;
  const { child, tail } = start([bundle('daemon/index.js'), '_run', '--project', dir, '--port', String(port)],
    { PATH, SystemRoot, TEMP, TMP, HOME: scratch, USERPROFILE: scratch, NODE_ENV: 'production' });
  return eventually(() => {
    if (!fs.existsSync(path.join(dir, '.moe/daemon.json'))) throw new Error(`no daemon.json; ${tail()}`);
    const info = readJson(dir, '.moe/daemon.json');
    expect(info).toMatchObject({ pid: child.pid, port });
    return info;
  });
}

async function openProject(tool: string, prefix: string, env: NodeJS.ProcessEnv) {
  const dir = path.join(scratch, tool);
  return { tool, dir, daemon: await startDaemon(dir), ...await openProxy(dir, prefix, env) };
}

/** One open session over the built proxy. call answers a tool's result, or its refusal. */
async function openProxy(dir: string, prefix: string, env: NodeJS.ProcessEnv) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('MOE_')));
  const { child, tail } = start([path.join(__dirname, '../dist/index.js')], { ...base, MOE_PROJECT_PATH: dir, ...env });
  const replies = new Map<number, Reply>();
  createInterface({ input: child.stdout! }).on('line', (line) => { const reply = JSON.parse(line) as Reply; replies.set(reply.id, reply); });
  let sent = 0;
  const request = async (method: string, params: Json = {}): Promise<Reply> => {
    const id = ++sent;
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return eventually(() => replies.get(id) ?? Promise.reject(new Error(`no reply to ${method}; proxy ${tail()}`)));
  };
  await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const call = async (tool: string, args: Json): Promise<Json> => {
    const { result, error } = await request('tools/call', { name: `${prefix}${tool}`, arguments: args });
    return error ? { refused: error.data?.codeName, message: error.message } : JSON.parse(result!.content![0].text) as Json;
  };
  const list = async () => (await request('tools/list')).result!.tools as Json[];
  const listed = await list();
  expect(listed.map((tool) => tool.name)).toContain(`${prefix}toolbox`);
  return { child, call, toolbox: (action: string, tool?: string) => call('toolbox', { action, tool }), list, listed };
}

/** What the project commits: one tool's source, and the manifest that pins it. */
function commitTool(dir: string, id: string, version: string) {
  const source = `export const version = '${version}';\n`;
  fs.writeFileSync(path.join(dir, 'tool.mjs'), source);
  fs.writeFileSync(path.join(dir, 'moe-toolbox.json'), JSON.stringify({ protocol: 1, tools: [{
    id, version, entry: { path: 'tool.mjs', sha256: createHash('sha256').update(source).digest('hex'), runtime: 'node' },
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'],
    scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 },
  }] }));
  return { version, source, commit: commitFiles(dir, version, 'tool.mjs', 'moe-toolbox.json') };
}

function commitFiles(dir: string, message: string, ...files: string[]) {
  const { PATH, SystemRoot } = process.env;
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args],
    { encoding: 'utf8', env: { PATH, SystemRoot, HOME: scratch, USERPROFILE: scratch, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  if (!fs.existsSync(path.join(dir, '.git'))) git('init', '-q');
  git('add', '--', ...files);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

/** What the project owner does: edit settings.toolbox. Only the daemon's file watcher tells the daemon. */
function ownerSets(dir: string, toolbox: Json): void {
  const project = readJson(dir, '.moe/project.json') as { settings: Json };
  const settings = { ...project.settings, checkEnvironments: ['vm'], toolbox };
  fs.writeFileSync(path.join(dir, '.moe/project.json'), JSON.stringify({ ...project, settings }));
}

function installChild(root: string, source: string) {
  const dir = path.join(root, 'scripts/local-runner');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tool-host.mjs'), source);
}

// EX-06b forks in the install root with advanced IPC. A failed test must not strand a polling grandchild.
const childSource = `
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
process.once('disconnect', () => process.exit(1));
process.once('message', async ({ pin, commit, environments }) => {
  fs.writeFileSync(pin.tool.version, pin.entry.data, { flag: 'wx' });
  while (!fs.existsSync('release')) await wait(25);
  process.send({ outcome: 'completed', source: { commit, tree: 'c'.repeat(40) },
    environment: environments[0], exitCode: 0, stdout: Buffer.alloc(0) }, () => process.exit(0));
});`;

type Project = Awaited<ReturnType<typeof openProject>>;
const empty = { total: 0, tools: [] };

function refusedApproval({ refused, message }: Json): Json {
  expect(refused).toBe('TOOL_NOT_APPROVED');
  return JSON.parse(/\{.*\}/.exec(message as string)![0]) as Json;
}

async function upgrade({ dir, tool, toolbox }: Project, approvals: Json[], major: number, standalone?: Project) {
  const snapshot = commitTool(dir, tool, `${major}.0.0`);
  expect(await toolbox('search')).toEqual(empty);
  const approval = refusedApproval(await toolbox('run', tool));
  const { version } = snapshot, { identity } = approval;
  const invocationId = 'inv-' + String(major).repeat(32);
  const run = { action: 'run', tool, identity, args: {}, scope: 'project', invocationId };
  if (standalone) expect(await standalone.call('toolbox', run)).toMatchObject({ refused: 'TOOL_NOT_APPROVED' });
  approvals.push(approval);
  ownerSets(dir, { approvals });
  await eventually(async () => expect(await toolbox('describe', tool)).toMatchObject({ version, identity }));
  expect(await toolbox('search')).toEqual({ total: 1, tools: [{ id: tool, version, outcomes: ['diagnostics'] }] });
  return { ...snapshot, run, read: { action: 'result', scope: 'project', invocationId } };
}

async function invoke({ call }: Project, { run, read, version, source }: Awaited<ReturnType<typeof upgrade>>) {
  expect(await call('toolbox', run)).toEqual({ invocationId: run.invocationId });
  await eventually(() => expect(fs.readFileSync(bundle(version), 'utf8')).toBe(source));
  expect(await call('toolbox', read)).toMatchObject({ outcome: 'pending' });
}

async function exercise(project: Project, other: string, standalone?: Project) {
  const { dir, tool, call, toolbox } = project, approvals: Json[] = [];
  expect(await toolbox('search')).toEqual(empty);
  expect(await call('list_tasks', {})).toMatchObject({ tasks: [] });
  const v1 = await upgrade(project, approvals, 1, standalone);
  expect(await toolbox('run', other)).toMatchObject({ refused: 'TOOL_UNKNOWN' });
  if (standalone) installChild(dir, "import fs from 'node:fs'; fs.writeFileSync(new URL('./marker', import.meta.url), '');");
  expect(await toolbox('run', tool)).toMatchObject({ refused: 'TOOL_RUNNER_UNAVAILABLE' });

  if (standalone) {
    expect(await standalone.call('toolbox', v1.run)).toMatchObject({ refused: 'TOOL_RUNNER_UNAVAILABLE' });
    expect(fs.existsSync(path.join(dir, '.moe/receipts/toolbox'))).toBe(false);
    installChild(bundle(), childSource);
    expect(await call('toolbox', { ...v1.run, workerId: 'other' })).toMatchObject({ refused: 'EXECUTION_IDENTITY_SUBSTITUTED' });
    expect(await call('toolbox', v1.run)).toMatchObject({ refused: 'INVALID_INPUT' });
    await invoke(standalone, v1);
  }
  const v2 = await upgrade(project, approvals, 2, standalone);
  if (standalone) await invoke(standalone, v2);

  ownerSets(dir, { approvals, disabled: [tool] });
  await eventually(async () => expect(await toolbox('search')).toEqual(empty));
  expect(await toolbox('run', tool)).toMatchObject({ refused: 'TOOL_DISABLED' });
  if (standalone) {
    release();
    for (const { read, run, commit } of [v1, v2]) {
      await eventually(async () => expect(await standalone.call('toolbox', read)).toMatchObject({
        invocationId: run.invocationId, identity: run.identity, outcome: 'completed', source: { commit }, advisory: true,
      }));
      expect(await call('toolbox', read)).toMatchObject({ refused: 'INVALID_INPUT' });
    }
    expect(fs.existsSync(path.join(dir, 'scripts/local-runner/marker'))).toBe(false);
  }
}

it('open sessions in two projects reach approved, upgraded and disabled tools with the same daemons and proxies', async () => {
  prepareBundle();
  const a = await openProject('lint-a', 'moe.', { MOE_WORKER_ID: 'worker-a' });
  const b = await openProject('lint-b', 'moe_', { MOE_WORKER_ID: 'qa-b', MOE_TOOL_NAME_STYLE: 'underscore' });
  const c = { ...a, ...await openProxy(a.dir, 'moe.', {}) };
  await exercise(b, a.tool);
  await exercise(a, b.tool, c);

  for (const { dir, daemon, child, list, listed } of [a, b, c]) {
    // The same daemon pid and startedAt, a live proxy, and the first native listing: only the dispatcher reaches a new tool.
    expect([readJson(dir, '.moe/daemon.json'), child.exitCode, await list()]).toEqual([daemon, null, listed]);
  }
}, 120_000);

// Test-only VM boundary for trusted Node fixtures. The host exports Git and runTool verifies the pin,
// filters source, builds argv and captures output before/after this stand-in. No isolation is tested here.
const vmStandIn = `
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { runTool as real } from './tool-run-real.mjs';

const session = ({ job, onOutput }) => {
  const [, ...argv] = JSON.parse(readFileSync(join(job, 'request.json'), 'utf8')).argv;
  const { status, signal, stdout, stderr, error } = spawnSync(process.execPath, argv, {
    cwd: join(job, 'source'), env: {}, timeout: 5000, windowsHide: true,
  });
  if (error) throw error;
  onOutput('stderr', stderr);
  onOutput('stdout', stdout);
  return { outcome: status === 0 ? 'passed' : 'code-failure', exitCode: status, signal };
};

export const runTool = input => real(input, {
  session,
  load: async (_project, { session }) => async ({ snapshot, onReady, onCleanup, signal }) => {
    onReady('vm');
    if (input.pin.tool.id === 'tap-summary' && existsSync('hold')) {
      writeFileSync('waiting-' + input.pin.tool.version, '');
      while (existsSync('hold')) await wait(25, undefined, { signal });
    }
    signal.throwIfAborted();
    const job = mkdtempSync(join(import.meta.dirname, 'job-'));
    try {
      for (const { path, data } of snapshot.base.entries) {
        const dest = join(job, path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, data);
      }
      return await session({ job });
    } finally {
      rmSync(job, { recursive: true, force: true });
      onCleanup({ vm: 'deleted', failure: null });
    }
  },
});`;

const log = 'logs/run.tap', data = 'data/orders.json';
const tapArgs = { log }, ordersArgs = { data };
const manifestName = 'moe-toolbox.json';
const tapId = 'tap-summary', ordersId = 'orders-schema';
type ToolSpec = Json & { id: string; version: string; entry: { path: string; sha256: string } };
const sha256 = (source: string) => createHash('sha256').update(source).digest('hex');

function setupExamples() {
  prepareBundle();
  const runner = bundle('scripts/local-runner');
  fs.cpSync(path.join(repoRoot, 'scripts/local-runner'), runner, { recursive: true });
  fs.renameSync(path.join(runner, 'tool-run.mjs'), path.join(runner, 'tool-run-real.mjs'));
  fs.writeFileSync(path.join(runner, 'tool-run.mjs'), vmStandIn);
  const dir = path.join(scratch, 'examples');
  fs.cpSync(examples, dir, { recursive: true });
  for (const file of [log, data]) fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitattributes'), '* text=auto eol=lf\n');
  fs.writeFileSync(path.join(dir, log), 'not ok 1 - broken\n1..1\n');
  fs.writeFileSync(path.join(dir, data), '[{"id":"a","total":"invalid"}]\n');
  const commit = commitFiles(dir, 'install examples', '.');
  return { dir, commit };
}

async function approve(project: Project, approvals: Json[], tool: string) {
  const approval = refusedApproval(await project.toolbox('describe', tool));
  approvals.push(approval);
  ownerSets(project.dir, { approvals });
  await eventually(async () => expect(await project.toolbox('describe', tool)).toMatchObject({ identity: approval.identity }));
  return approval;
}

async function requestRun(project: Project, approval: Json, args: Json) {
  const { tool, identity } = approval;
  const invocationId = 'inv-' + randomUUID().replaceAll('-', '');
  const scope = 'project';
  expect(await project.call('toolbox', { action: 'run', invocationId, scope, tool, identity, args })).toEqual({ invocationId });
  return () => project.call('toolbox', { action: 'result', scope, invocationId });
}

async function finishRun(read: () => Promise<Json>, approval: Json, commit: string) {
  const result = await eventually(async () => {
    const result = await read();
    expect(result.outcome).not.toBe('pending');
    return result;
  });
  expect(result).toMatchObject({ outcome: 'completed', advisory: true,
    tool: approval.tool, identity: approval.identity, source: { commit } });
  return result;
}

function expectFinding(result: Json, total: number) {
  expect(result).toMatchObject({ exitCode: 1, report: { status: 'complete', coverage: { total, checked: total, skipped: 0 },
    findingCount: 1, findings: [{ severity: 'error', fingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }] } });
  return (result.report as { findings: [{ fingerprint: string }] }).findings[0].fingerprint;
}

function commitVersion(dir: string, spec: ToolSpec, source: string, ...files: string[]) {
  const { tools } = readJson(dir, manifestName) as { tools: ToolSpec[] };
  const { path: entry } = spec.entry;
  fs.writeFileSync(path.join(dir, entry), source);
  const next = { ...spec, entry: { ...spec.entry, sha256: sha256(source) } };
  fs.writeFileSync(path.join(dir, manifestName), JSON.stringify({ protocol: 1, tools: [...tools.filter(t => t.id !== spec.id), next] }));
  return commitFiles(dir, `${spec.id} ${spec.version}`, entry, manifestName, ...files);
}

async function verifyUpgrade(project: Project, approvals: Json[], tap: ToolSpec, v1: Json, orders: Json, baseline: string, commit: string) {
  const hold = bundle('hold');
  fs.writeFileSync(hold, '');
  const waitForRun = async (version: string, read: () => Promise<Json>) => {
    await eventually(() => expect(fs.existsSync(bundle(`waiting-${version}`))).toBe(true));
    expect(await read()).toMatchObject({ outcome: 'pending' });
  };
  try {
    const old = await requestRun(project, v1, tapArgs);
    await waitForRun(tap.version, old);
    const { dir } = project, version = '2.0.0';
    const source = fs.readFileSync(path.join(dir, tap.entry.path), 'utf8').replace('Test failed', 'Test failed in V2');
    fs.writeFileSync(path.join(dir, log), 'not ok 1 - broken\nok 2 - passes\n1..2\n');
    const next = commitVersion(dir, { ...tap, version }, source, log);
    const v2 = await approve(project, approvals, tapId);
    expect(v2.identity).not.toBe(v1.identity);
    const current = await requestRun(project, v2, tapArgs);
    await waitForRun(version, current);
    expectFinding(await finishRun(await requestRun(project, orders, ordersArgs), orders, next), 1);
    fs.unlinkSync(hold);
    expect(expectFinding(await finishRun(old, v1, commit), 1)).toBe(baseline);
    expect(expectFinding(await finishRun(current, v2, next), 2)).not.toBe(baseline);
  } finally {
    fs.rmSync(hold, { force: true });
  }
}

async function verifyGuide(project: Project, approvals: Json[]) {
  const doc = fs.readFileSync(path.join(repoRoot, 'docs/TOOLBOX.md'), 'utf8');
  const snippets = [...doc.matchAll(/^```js\r?\n([\s\S]*?)^```$/gm)];
  expect(snippets).toHaveLength(1);
  const { tools: [spec] } = JSON.parse(/^```json\r?\n([\s\S]*?)^```$/m.exec(doc)![1]) as { tools: ToolSpec[] };
  const commit = commitVersion(project.dir, spec, snippets[0][1].replaceAll('\r\n', '\n'));
  const approval = await approve(project, approvals, spec.id);
  expect(await finishRun(await requestRun(project, approval, ordersArgs), approval, commit)).toMatchObject({
    exitCode: 0, report: { status: 'complete', coverage: { total: 1, checked: 1, skipped: 0 }, findingCount: 0, findings: [] },
  });
}

it('runs project-authored tools through approved reloads in one open MCP session', async () => {
  const { dir, commit } = setupExamples();
  const project = await openProject(path.basename(dir), 'moe.', {});
  const approvals: Json[] = [];
  const v1 = await approve(project, approvals, tapId);
  const orders = await approve(project, approvals, ordersId);
  const baseline = expectFinding(await finishRun(await requestRun(project, v1, tapArgs), v1, commit), 1);
  expectFinding(await finishRun(await requestRun(project, orders, ordersArgs), orders, commit), 1);

  const { tools: [tap] } = readJson(dir, manifestName) as { tools: ToolSpec[] };
  await verifyUpgrade(project, approvals, tap, v1, orders, baseline, commit);
  const guestText = 'not a report; private guest text';
  const broken = commitVersion(dir, { ...tap, version: '3.0.0' }, `console.log(${JSON.stringify(guestText)});\n`);
  const v3 = await approve(project, approvals, tapId);
  const malformed = await finishRun(await requestRun(project, v3, tapArgs), v3, broken);
  expect(malformed).toMatchObject({ exitCode: 0,
    report: { status: 'malformed', coverage: null, findingCount: 0, findings: [] } });
  expect(JSON.stringify(malformed)).not.toContain(guestText);

  await verifyGuide(project, approvals);
  expect(await project.list()).toEqual(project.listed);
  expect(readJson(dir, '.moe/daemon.json')).toEqual(project.daemon);
  expect([project.child.exitCode, project.child.signalCode]).toEqual([null, null]);
}, 120_000);

it('passes the example project’s local author tests', () => {
  const result = spawnSync(process.execPath, ['--test', path.join(examples, 'tools.test.mjs')], {
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 35_000);
