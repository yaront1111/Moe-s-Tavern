import { afterEach, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { createInterface } from 'readline';
import { pathToFileURL } from 'url';

// End to end: two projects, each with a real daemon process and one built proxy session that stays open while the project
// commits a tool and its owner approves, upgrades and disables it. Cleanup kills only the children spawned here.
type Json = Record<string, unknown>;
type Reply = { id: number; result?: Json & { content?: Array<{ text: string }> }; error?: { message: string; data?: { codeName?: string } } };

const daemonEntry = path.resolve(__dirname, '../../moe-daemon/src/index.ts');
const tsx = pathToFileURL(createRequire(daemonEntry).resolve('tsx')).href;
const children: ChildProcess[] = [];
let scratch = '';

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null && child.kill('SIGKILL')) await once(child, 'exit');
  }
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
  const { child, tail } = start(['--import', tsx, daemonEntry, '_run', '--project', dir, '--port', String(port)],
    { PATH, SystemRoot, TEMP, TMP, HOME: scratch, USERPROFILE: scratch, NODE_ENV: 'production' });
  return eventually(() => {
    if (!fs.existsSync(path.join(dir, '.moe/daemon.json'))) throw new Error(`no daemon.json; ${tail()}`);
    const info = readJson(dir, '.moe/daemon.json');
    expect(info).toMatchObject({ pid: child.pid, port });
    return info;
  });
}

/** A live project and one MCP client session on it over the built proxy. call answers a tool's result, or its refusal. */
async function openProject(name: string, prefix: string, env: NodeJS.ProcessEnv) {
  const dir = path.join(scratch, name);
  const daemon = await startDaemon(dir);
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
  return { dir, daemon, child, call, toolbox: (action: string, tool?: string) => call('toolbox', { action, tool }), list, listed };
}

/** What the project commits: one tool's source, and the manifest that pins it. */
function commitTool(dir: string, id: string, version: string): void {
  const source = `export const version = '${version}';\n`;
  fs.writeFileSync(path.join(dir, 'tool.mjs'), source);
  fs.writeFileSync(path.join(dir, 'moe-toolbox.json'), JSON.stringify({ protocol: 1, tools: [{
    id, version, entry: { path: 'tool.mjs', sha256: createHash('sha256').update(source).digest('hex'), runtime: 'node' },
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'],
    scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 },
  }] }));
}

/** What the project owner does: edit settings.toolbox. Only the daemon's file watcher tells the daemon. */
function ownerSets(dir: string, toolbox: Json): void {
  const project = readJson(dir, '.moe/project.json') as { settings: Json };
  fs.writeFileSync(path.join(dir, '.moe/project.json'), JSON.stringify({ ...project, settings: { ...project.settings, toolbox } }));
}

it('open sessions in two projects reach approved, upgraded and disabled tools with the same daemons and proxies', async () => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'moe-toolbox-')));
  const projects = [
    { tool: 'lint-a', other: 'lint-b', ...await openProject('lint-a', 'moe.', { MOE_WORKER_ID: 'worker-a' }) },
    { tool: 'lint-b', other: 'lint-a', ...await openProject('lint-b', 'moe_', { MOE_WORKER_ID: 'qa-b', MOE_TOOL_NAME_STYLE: 'underscore' }) },
  ];
  const empty = { total: 0, tools: [] };
  for (const { dir, tool, other, call, toolbox } of projects) {
    const requested = async () => { // the approval that a refused run tells the owner to add
      const { refused, message } = await toolbox('run', tool);
      expect(refused).toBe('TOOL_NOT_APPROVED');
      return JSON.parse(/\{.*\}/.exec(message as string)![0]) as Json;
    };
    expect(await toolbox('search')).toEqual(empty);
    expect(await call('list_tasks', {})).toMatchObject({ tasks: [] });

    commitTool(dir, tool, '1.0.0');
    expect(await toolbox('search')).toEqual(empty);
    const v1 = await requested();
    ownerSets(dir, { approvals: [v1] });
    await eventually(async () => expect(await toolbox('describe', tool)).toMatchObject({ version: '1.0.0', identity: v1.identity }));
    expect(await toolbox('search')).toEqual({ total: 1, tools: [{ id: tool, version: '1.0.0', outcomes: ['diagnostics'] }] });
    expect(await toolbox('run', tool)).toMatchObject({ refused: 'TOOL_RUNNER_UNAVAILABLE' });
    expect(await toolbox('run', other)).toMatchObject({ refused: 'TOOL_UNKNOWN' });

    commitTool(dir, tool, '2.0.0');
    const approvals = [v1, await requested()];
    ownerSets(dir, { approvals });
    await eventually(async () => expect(await toolbox('describe', tool)).toMatchObject({ version: '2.0.0', identity: approvals[1].identity }));

    ownerSets(dir, { approvals, disabled: [tool] });
    await eventually(async () => expect(await toolbox('search')).toEqual(empty));
    expect(await toolbox('run', tool)).toMatchObject({ refused: 'TOOL_DISABLED' });
  }

  for (const { dir, daemon, child, list, listed } of projects) {
    // The same daemon pid and startedAt, a live proxy, and the first native listing: only the dispatcher reaches a new tool.
    expect([readJson(dir, '.moe/daemon.json'), child.exitCode, await list()]).toEqual([daemon, null, listed]);
  }
}, 120_000);
