import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { once } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { createInterface } from 'readline';
import { pathToFileURL } from 'url';
import WebSocket from 'ws';

type Json = Record<string, unknown>;
type Reply = { id: number; result?: Json & { content?: Array<{ text: string }> }; error?: { message: string; data?: { codeName?: string } } };

const children: ChildProcess[] = [], sockets: WebSocket[] = [];
let scratch = '';
const bundle = (...parts: string[]) => path.join(scratch, 'moe', ...parts);
/** Ends every wait: childSource's until a file appears, the shared stand-in's while one exists. */
function release() {
  fs.writeFileSync(bundle('release'), '');
  for (const name of fs.readdirSync(bundle())) if (name.startsWith('hold-')) fs.rmSync(bundle(name));
}
const repoRoot = path.resolve(__dirname, '../../..');
const examples = path.join(repoRoot, 'examples/toolbox');
const { buildDaemon, installRunner } = await import(pathToFileURL(path.join(repoRoot, 'scripts/tests/toolbox-install.mjs')).href) as
  Record<'buildDaemon' | 'installRunner', (root: string) => void>;

function prepareBundle() {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'moe-toolbox-')));
  buildDaemon(bundle());
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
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

/** The same daemon pid and startedAt, a live proxy, and the first native listing: only the dispatcher reaches a new tool. */
async function expectSameSessions(...projects: Project[]) {
  for (const { dir, daemon, child, list, listed } of projects) {
    expect([readJson(dir, '.moe/daemon.json'), child.exitCode, child.signalCode, await list()]).toEqual([daemon, null, null, listed]);
  }
}

it('open sessions in two projects reach approved, upgraded and disabled tools with the same daemons and proxies', async () => {
  prepareBundle();
  const a = await openProject('lint-a', 'moe.', { MOE_WORKER_ID: 'worker-a' });
  const b = await openProject('lint-b', 'moe_', { MOE_WORKER_ID: 'qa-b', MOE_TOOL_NAME_STYLE: 'underscore' });
  const c = { ...a, ...await openProxy(a.dir, 'moe.', {}) };
  await exercise(b, a.tool);
  await exercise(a, b.tool, c);
  await expectSameSessions(a, b, c);
}, 120_000);

const manifestName = 'moe-toolbox.json';
type ToolSpec = Json & { id: string; version: string; entry: { path: string; sha256: string } };
const sha256 = (source: string) => createHash('sha256').update(source).digest('hex');
const randomHex = () => randomUUID().replaceAll('-', '');

/** One example tool in use: input has one fault, and V2 changes the message and adds a clean item to the input. */
interface Example { id: string; file: string; args: Json; message: string; input: string; nextInput: string }
const tap: Example = { id: 'tap-summary', file: 'logs/run.tap', args: { log: 'logs/run.tap' }, message: 'Test failed',
  input: 'not ok 1 - broken\n1..1\n', nextInput: 'not ok 1 - broken\nok 2 - passes\n1..2\n' };
const orders: Example = { id: 'orders-schema', file: 'data/orders.json', args: { data: 'data/orders.json' }, message: 'Unexpected field type',
  input: '[{"id":"a","total":"invalid"}]\n', nextInput: '[{"id":"a","total":"invalid"},{"id":"b","total":1}]\n' };

/** A project holding both example tools, open in one session before its owner approves the first of them. */
async function openExample(example: Example) {
  const dir = path.join(scratch, example.id);
  fs.cpSync(examples, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitattributes'), '* text=auto eol=lf\n');
  for (const { file, input } of [tap, orders]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)));
    fs.writeFileSync(path.join(dir, file), input);
  }
  const commit = commitFiles(dir, 'install examples', '.');
  const project = await openProject(example.id, 'moe.', {}), approvals: Json[] = [];
  return { example, project, approvals, commit, v1: await approve(project, approvals, example.id) };
}

async function approve(project: Project, approvals: Json[], tool: string) {
  const approval = refusedApproval(await project.toolbox('run', tool));
  approvals.push(approval);
  ownerSets(project.dir, { approvals });
  await eventually(async () => expect(await project.toolbox('describe', tool)).toMatchObject({ identity: approval.identity }));
  return approval;
}

/** Returns a reader of the result. Another project's session can use it too, and must be refused. */
async function requestRun(project: Project, approval: Json, args: Json) {
  const { tool, identity } = approval;
  const invocationId = 'inv-' + randomHex();
  const scope = 'project';
  expect(await project.call('toolbox', { action: 'run', invocationId, scope, tool, identity, args })).toEqual({ invocationId });
  return ({ call } = project) => call('toolbox', { action: 'result', scope, invocationId });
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

const specOf = (dir: string, id: string) => (readJson(dir, manifestName) as { tools: ToolSpec[] }).tools.find((tool) => tool.id === id)!;

/** Reloads the example to V2 while a V1 run is held, then awaits meanwhile with a run of each version still in flight. */
async function verifyUpgrade({ example, project, approvals, commit, v1 }: Awaited<ReturnType<typeof openExample>>, meanwhile: (next: string) => Promise<unknown>) {
  const { id, file, args, message, nextInput } = example, { dir, toolbox } = project;
  const waitForRun = async (version: string, read: () => Promise<Json>) => {
    await eventually(() => expect(fs.existsSync(bundle(`waiting-${id}-${version}`))).toBe(true));
    expect(await read()).toMatchObject({ outcome: 'pending' });
  };
  const receipt = await finishRun(await requestRun(project, v1, args), v1, commit), fingerprint = expectFinding(receipt, 1);
  fs.writeFileSync(bundle(`hold-${id}`), '');
  const old = await requestRun(project, v1, args);
  await waitForRun('1.0.0', old);

  const spec = specOf(dir, id), entry = path.join(dir, spec.entry.path);
  const source = fs.readFileSync(entry, 'utf8').replace(message, `${message} in V2`);
  fs.writeFileSync(entry, source);
  expect(await toolbox('run', id)).toMatchObject({ refused: 'TOOL_SOURCE_DRIFT' });
  fs.writeFileSync(path.join(dir, file), nextInput);
  const next = commitVersion(dir, { ...spec, version: '2.0.0' }, source, file);
  const v2 = await approve(project, approvals, id);
  expect(v2.identity).not.toBe(v1.identity);
  const current = await requestRun(project, v2, args);
  await waitForRun('2.0.0', current);
  await meanwhile(next);
  fs.unlinkSync(bundle(`hold-${id}`));
  expect(expectFinding(await finishRun(old, v1, commit), 1)).toBe(fingerprint);
  expect(expectFinding(await finishRun(current, v2, next), 2)).not.toBe(fingerprint);
  return { example, project, approvals, v1, v2, next, old, receipt, fingerprint };
}
type Upgraded = Awaited<ReturnType<typeof verifyUpgrade>>;

/** What the dashboard sees on /ws: the V1 receipt with the pin it ran under, beside what the owner grants today. */
async function verifyExcellence({ example, project, v1, v2, receipt, fingerprint }: Upgraded, other: Upgraded, trust: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${project.daemon.port}/ws`), replies: Json[] = [];
  sockets.push(socket);
  socket.on('message', (raw) => {
    const { type, payload } = JSON.parse(String(raw)) as { type: string; payload: Json };
    if (type === 'EXCELLENCE_STATUS') replies.push(payload);
  });
  await once(socket, 'open');
  const ask = (action: string, options: Json = {}) => {
    const requestId = randomHex();
    socket.send(JSON.stringify({ type: 'EXCELLENCE', payload: { action, requestId, ...options } }));
    return eventually(() => replies.find((reply) => reply.requestId === requestId) ?? Promise.reject(new Error(`no reply to ${action}`)));
  };
  await ask('start', { ifRevision: (await ask('status')).revision, invocationIds: [receipt.invocationId] });
  const status = await eventually(async () => {
    const reply = await ask('status');
    expect(reply.report).not.toBeNull();
    return reply;
  });
  expect(status).toMatchObject({ status: 'running',
    report: { coverage: { selected: 1, complete: 1, unavailable: 0 }, runtimes: [{ identity: v1.identity }],
      groups: [{ identity: v1.identity, fingerprint, invocationCount: 1 }], proposals: [] },
    inventory: [{ id: other.example.id, version: '1.0.0', identity: other.v1.identity, trust: 'not-approved' },
      { id: example.id, version: '2.0.0', identity: v2.identity, trust }] });
  expect(await ask('stop', { ifRevision: status.revision })).toMatchObject({ status: 'stopped', report: null });
}

async function verifyGuide(project: Project, approvals: Json[]) {
  const doc = fs.readFileSync(path.join(repoRoot, 'docs/TOOLBOX.md'), 'utf8');
  const snippets = [...doc.matchAll(/^```js\r?\n([\s\S]*?)^```$/gm)];
  expect(snippets).toHaveLength(1);
  const { tools: [spec] } = JSON.parse(/^```json\r?\n([\s\S]*?)^```$/m.exec(doc)![1]) as { tools: ToolSpec[] };
  const commit = commitVersion(project.dir, spec, snippets[0][1].replaceAll('\r\n', '\n'));
  const approval = await approve(project, approvals, spec.id);
  expect(await finishRun(await requestRun(project, approval, orders.args), approval, commit)).toMatchObject({
    exitCode: 0, report: { status: 'complete', coverage: { total: 1, checked: 1, skipped: 0 }, findingCount: 0, findings: [] },
  });
}

it('runs project-authored tools through approved reloads in one open MCP session', async () => {
  prepareBundle();
  installRunner(bundle());
  const main = await openExample(tap), { project, approvals, commit } = main, { dir } = project;
  const ordersV1 = await approve(project, approvals, orders.id);
  const runOrders = async (at: string) => expectFinding(await finishRun(await requestRun(project, ordersV1, orders.args), ordersV1, at), 1);
  await runOrders(commit);
  await verifyUpgrade(main, runOrders);
  const guestText = 'not a report; private guest text';
  const broken = commitVersion(dir, { ...specOf(dir, tap.id), version: '3.0.0' }, `console.log(${JSON.stringify(guestText)});\n`);
  const v3 = await approve(project, approvals, tap.id);
  const malformed = await finishRun(await requestRun(project, v3, tap.args), v3, broken);
  expect(malformed).toMatchObject({ exitCode: 0,
    report: { status: 'malformed', coverage: null, findingCount: 0, findings: [] } });
  expect(JSON.stringify(malformed)).not.toContain(guestText);

  await verifyGuide(project, approvals);
  await expectSameSessions(project);
}, 120_000);

it('reloads one tool in each of two projects from one install, and neither project reaches the other', async () => {
  prepareBundle();
  installRunner(bundle());
  const first = await openExample(tap), second = await openExample(orders);
  let b!: Upgraded;
  // B reloads from start to finish while A's V1 and V2 are both still running.
  const a = await verifyUpgrade(first, async () => { b = await verifyUpgrade(second, async () => {}); });
  expect(await a.old(b.project)).toMatchObject({ refused: 'NOT_FOUND' });
  expect(await b.old(a.project)).toMatchObject({ refused: 'NOT_FOUND' });

  ownerSets(a.project.dir, { approvals: a.approvals, disabled: [tap.id] });
  await eventually(async () => expect(await a.project.toolbox('run', tap.id)).toMatchObject({ refused: 'TOOL_DISABLED' }));
  expectFinding(await finishRun(await requestRun(b.project, b.v2, orders.args), b.v2, b.next), 2);
  await verifyExcellence(a, b, 'disabled');
  await verifyExcellence(b, a, 'approved');
  await expectSameSessions(a.project, b.project);
}, 120_000);

it('passes the example project’s local author tests', () => {
  const result = spawnSync(process.execPath, ['--test', path.join(examples, 'tools.test.mjs')], {
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 35_000);
