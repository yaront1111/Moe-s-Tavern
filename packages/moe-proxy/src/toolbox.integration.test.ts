import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { createInterface } from 'readline';

// Two real daemons, two seat sessions and a standalone proxy. Only the installed host child is a stand-in.
type Json = Record<string, unknown>;
type Reply = { id: number; result?: Json & { content?: Array<{ text: string }> }; error?: { message: string; data?: { codeName?: string } } };

const children: ChildProcess[] = [];
let scratch = '';
const bundle = (...parts: string[]) => path.join(scratch, 'moe', ...parts);
const release = () => fs.writeFileSync(bundle('release'), '');

// The host checks the canonical path of the compiled module. Neither tsx nor the project's scripts qualify.
function buildBundle() {
  const cwd = path.resolve(__dirname, '../../moe-daemon'), out = bundle('daemon');
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noCheck', '--outDir', out,
    '--declaration', 'false', '--declarationMap', 'false'], { cwd });
  fs.copyFileSync(path.join(cwd, 'package.json'), path.join(out, 'package.json'));
  fs.symlinkSync(path.join(cwd, 'node_modules'), path.join(out, 'node_modules'), 'junction');
}

afterEach(async () => {
  if (fs.existsSync(bundle())) release();
  for (const child of children.splice(0).reverse()) {
    if (child.exitCode === null && child.signalCode === null && child.kill('SIGKILL')) await once(child, 'exit');
  }
  await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
  const { child, tail } = start([path.join(__dirname, '../dist/index.js')], { ...process.env, MOE_PROJECT_PATH: dir, ...env });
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
  const { PATH, SystemRoot } = process.env;
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args],
    { encoding: 'utf8', env: { PATH, SystemRoot, HOME: scratch, USERPROFILE: scratch, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  if (!fs.existsSync(path.join(dir, '.git'))) git('init', '-q');
  git('add', 'tool.mjs', 'moe-toolbox.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', version);
  return { version, source, commit: git('rev-parse', 'HEAD') };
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

async function upgrade({ dir, tool, toolbox }: Project, approvals: Json[], major: number, standalone?: Project) {
  const snapshot = commitTool(dir, tool, `${major}.0.0`);
  expect(await toolbox('search')).toEqual(empty);
  const { refused, message } = await toolbox('run', tool);
  expect(refused).toBe('TOOL_NOT_APPROVED');
  const approval = JSON.parse(/\{.*\}/.exec(message as string)![0]) as Json;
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
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'moe-toolbox-')));
  buildBundle();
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
