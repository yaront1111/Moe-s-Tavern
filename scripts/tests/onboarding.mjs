// Real built daemon + MCP proxy, fresh project, no agent account or IDE required.
// First build packages/moe-daemon and packages/moe-proxy, then run:
// node scripts/tests/onboarding.mjs [extracted IDE bundle directory]
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// The launcher exports the seat's live usage receipt to every child; this file's fixture provider streams must never append to it (task-03418dc2).
delete process.env.MOE_USAGE_RECEIPT_FILE;
delete process.env.MOE_USAGE_CONTEXT_JSON;

const root =fileURLToPath(new URL('../../', import.meta.url));
const bundle = process.argv[2] && path.resolve(process.argv[2]);
const daemonEntry = bundle ? path.join(bundle, 'daemon/index.js') : path.join(root, 'packages/moe-daemon/dist/index.js');
const proxyEntry = bundle ? path.join(bundle, 'proxy/index.js') : path.join(root, 'packages/moe-proxy/dist/index.js');
const manifest = bundle ? path.join(bundle, 'daemon/package.json') : path.join(root, 'packages/moe-daemon/package.json');
const expectedVersion = JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
assert.ok(fs.existsSync(daemonEntry), 'Build moe-daemon first');
assert.ok(fs.existsSync(proxyEntry), 'Build moe-proxy first');
if (bundle) {
  const cacheHelper = path.join(bundle, 'scripts/prompt-cache.mjs');
  for (const file of ['moe-agent-scratch.mjs', 'prompt-cache.mjs', 'prompt-cache-policy.mjs', 'prompt-cache-usage.mjs',
    'usage-receipt.mjs', 'usage-session.mjs', 'usage-report.mjs', 'analyze-usage.mjs', 'moe-account-lease.mjs', 'codex-account.mjs',
    'local-runner/certified-provider.json', 'local-runner/multipass.mjs', 'local-runner/doctor.mjs', 'local-runner/cli.mjs',
    'local-runner/vm-control.mjs']) {
    assert.ok(fs.existsSync(path.join(bundle, 'scripts', file)), `Missing bundled ${file}`);
  }
  // Usage validation precedes every read, so this touches no Multipass, ledger or daemon; ESM resolves the
  // whole static import closure before running, so exit 2 proves it all loads from the bundle.
  const control = spawnSync(process.execPath, [path.join(bundle, 'scripts/local-runner/vm-control.mjs')],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(control.status, 2, `Bundled vm-control.mjs did not refuse usage with exit 2 (status ${control.status}): ${control.stderr}`);
  assert.equal(control.stdout, '{"code":"VM_CONTROL_INPUT_INVALID"}\n', `Bundled vm-control.mjs usage refusal changed: ${control.stdout}`);
  // Compiled tests, fixtures and the test harness never ship; dependencies legitimately carry their own tests.
  const TEST_DIRS = new Set(['tests', '__tests__', 'fixtures', '__fixtures__', '__e2e__', '__acceptance__']);
  const found = [];
  const scan = (directory, relative) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        if (TEST_DIRS.has(entry.name)) found.push(name);
        else scan(path.join(directory, entry.name), name);
      } else if (/\.(test|spec)\.|testharness/i.test(entry.name)) found.push(name);
    }
  };
  for (const top of ['daemon', 'proxy', 'scripts']) scan(path.join(bundle, top), top);
  assert.deepEqual(found, [], `Bundled test artifact(s): ${found.join(', ')}`);
  const report = execFileSync(process.execPath, [cacheHelper, 'codex-stream'], {
    input: JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 900 } }),
    encoding: 'utf8', windowsHide: true,
  });
  assert.match(report, /provider=codex input=1000 read=900 write=unknown uncached=100 hit=90.0%/);
}
const require = createRequire(proxyEntry);
const WebSocket = require('ws');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-onboarding-'));
const project = path.join(scratch, 'project with spaces');
const profile = path.join(scratch, 'profile');
fs.mkdirSync(project);
fs.mkdirSync(profile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('MOE_')));
Object.assign(env, { HOME: profile, USERPROFILE: profile, NODE_ENV: 'production', LOG_LEVEL: 'warn' });
let daemon;
let proxy;
let board;
let diagnostics = '';
function capture(stream, label) {
  stream.on('data', chunk => { diagnostics = `${diagnostics}\n${label}: ${chunk}`.slice(-16000); });
}

async function until(check, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${label}`);
}

async function start() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  daemon = spawn(process.execPath, [daemonEntry, 'init', '--project', project, '--port', String(port)],
    { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  capture(daemon.stdout, 'daemon');
  capture(daemon.stderr, 'daemon stderr');
  let spawnError;
  daemon.once('error', error => { spawnError = error; });
  return until(async () => {
    if (spawnError) throw spawnError;
    assert.equal(daemon.exitCode, null, 'Daemon exited before becoming healthy');
    const infoPath = path.join(project, '.moe/daemon.json');
    if (!fs.existsSync(infoPath)) return false;
    let info;
    try { info = JSON.parse(fs.readFileSync(infoPath, 'utf8')); } catch { return false; }
    assert.equal(path.resolve(info.projectPath), project);
    let response;
    try { response = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(1000) }); }
    catch { return false; }
    if (!response.ok) return false;
    const health = await response.json();
    assert.equal(health.version, expectedVersion, 'Health must report the installed package version');
    return info;
  }, 'fresh daemon health');
}

function connectProxy() {
  proxy = spawn(process.execPath, [proxyEntry], {
    env: { ...env, MOE_PROJECT_PATH: project }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  capture(proxy.stderr, 'proxy stderr');
  let sequence = 0;
  let proxyFailure;
  const pending = new Map();
  createInterface({ input: proxy.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch (error) { fail(error); return; }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(`${request.label}: ${JSON.stringify(message.error)}`));
    else request.resolve(message.result);
  });
  const fail = error => {
    proxyFailure = error;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  proxy.on('error', fail);
  proxy.on('exit', code => fail(new Error(`Proxy exited: ${code}`)));
  return (method, params = {}) => new Promise((resolve, reject) => {
    if (proxyFailure) { reject(proxyFailure); return; }
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP timeout: ${method}`));
    }, 15_000);
    pending.set(id, { resolve, reject, timer, label: params.name || method });
    proxy.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function stop() {
  if (board) { board.terminate(); board = undefined; }
  try {
    if (proxy) {
      const current = proxy;
      proxy = undefined;
      if (current.exitCode === null && current.signalCode === null) {
        current.kill();
        await until(() => current.exitCode !== null || current.signalCode !== null, 'proxy stop');
      }
    }
  } finally {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      execFileSync(process.execPath, [daemonEntry, 'stop', '--project', project],
        { env, windowsHide: true, timeout: 15_000, stdio: 'pipe' });
      await until(() => daemon.exitCode !== null || daemon.signalCode !== null, 'supervisor stop');
    }
  }
}

// Exercise the packaged CLI and the same MCP connection that a Codex seat
// uses. Only the provider itself is simulated. No login or model call occurs.
async function checkCodexGovernor(call, taskId) {
  const workerId = 'governor-onboarding';
  const { team } = await call('create_team', { name: 'Governor', role: 'governor' });
  await call('join_team', { teamId: team.id, workerId, workerType: 'CODEX' });
  const redirect = await call('claim_next_task', {
    workerId, workerType: 'CODEX', statuses: ['PLANNING'], taskId, requiresCodexAccount: true,
  });
  assert.equal(redirect.hasNext, false);
  assert.equal(redirect.nextAction.tool, 'moe.enter_governance');
  const entry = await call('enter_governance', { workerId });
  assert.equal(entry.status, 'GOVERNING');
  const channel = entry.channels.find(c => c.name === 'governors');
  assert.deepEqual(entry.nextAction.args.channels, [channel.id]);

  const mock = path.join(profile, 'mock-codex.mjs');
  fs.writeFileSync(mock, `import assert from 'node:assert/strict';
    import path from 'node:path';
    assert.equal(path.basename(path.dirname(process.env.CODEX_HOME)), 'codex-accounts');
    assert.ok(process.argv.includes('cli_auth_credentials_store=file'));
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    if (process.argv.includes('status')) console.error('Logged in using ChatGPT');
  `);
  const account = (...args) => execFileSync(process.execPath, [daemonEntry, 'accounts', ...args], {
    env: { ...env, MOE_CODEX_BIN: mock, OPENAI_API_KEY: 'fixture' },
    encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const lease = () => call('lease_account', { workerId, provider: 'codex' });
  assert.deepEqual(await lease(), { provider: 'codex', rotation: false, reason: null });
  const first = account('add', '--provider', 'codex', '--label', 'First');
  const second = account('add', '--provider', 'codex', '--label', 'Second');
  assert.equal((await lease()).needsSignIn, true);
  for (const id of [first, second]) account('login', id);
  assert.equal((await lease()).accountId, first);
  account('use', second);
  assert.equal((await lease()).accountId, second);
  const usage = await call('report_account_usage', {
    workerId, accountId: second,
    windows: { five_hour: { percent: 93, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
  });
  assert.ok(usage.recorded && usage.blockedUntil);
  assert.equal((await lease()).accountId, first);
  await call('chat_send', { channel: '#workers', workerId: 'onboarding-architect', content: '@governors review the handoff' });
  const poll = await call('chat_wait', { ...entry.nextAction.args, timeoutMs: 1000 });
  assert.ok(poll.messages.some(m => m.content === '@governors review the handoff'));
  const governor = (await call('list_workers')).workers.find(w => w.workerId === workerId);
  assert.equal(governor.status, 'GOVERNING');
  assert.equal(governor.currentTaskId, null);
  console.log('PASS Codex accounts and governor: sign-in, selection, quota handoff, cross-channel mention, no task claimed');
}

try {
  const info = await start();
  let rpc = connectProxy();
  const initialized = await rpc('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'onboarding-smoke', version: '1.0.0' },
  });
  assert.ok(initialized.serverInfo.name);
  assert.equal(initialized.serverInfo.version, expectedVersion, 'MCP must report the installed package version');
  if (!bundle) {
    const configPath = path.join(profile, '.moe/config.json');
    assert.ok(fs.existsSync(configPath), 'Source initialization must register this installation');
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).version, expectedVersion);
  }
  const tools = await rpc('tools/list');
  assert.ok(tools.tools.some(tool => tool.name === 'moe.create_task'));
  const call = async (name, args = {}) => {
    const result = await rpc('tools/call', { name: `moe.${name}`, arguments: args });
    assert.ok(!result.isError, `Tool failed: ${name}`);
    return JSON.parse(result.content.find(item => item.type === 'text').text);
  };
  const { epic } = await call('create_epic', { title: 'First project' });
  const { task } = await call('create_task', {
    epicId: epic.id, title: 'Document the project', definitionOfDone: ['README describes the project'],
  });
  assert.equal(task.status, 'BACKLOG');
  await call('set_task_status', { taskId: task.id, status: 'PLANNING' });
  const { team } = await call('create_team', { name: 'First architect', role: 'architect' });
  await call('join_team', { teamId: team.id, workerId: 'onboarding-architect' });
  await checkCodexGovernor(call, task.id);
  const claim = await call('claim_next_task', {
    workerId: 'onboarding-architect', statuses: ['PLANNING'], taskId: task.id,
  });
  assert.equal(claim.task.id, task.id);
  const { routing } = await call('get_context', { taskId: task.id, workerId: 'onboarding-architect' });
  const defaults = routing.tierDefaults.light;
  assert.equal(defaults.codexModel, 'gpt-6-luna');
  assert.equal(defaults.model, 'claude-opus-5-5');
  const { launch } = await call('submit_plan', { taskId: task.id, workerId: 'onboarding-architect', steps: [{
    description: 'Write project overview', affectedFiles: ['README.md'], newFiles: ['README.md'],
  }] });
  assert.deepEqual(launch, {
    tier: 'light', model: defaults.model, effort: defaults.effort,
    codex: { model: defaults.codexModel, effort: defaults.effort },
  });
  let context = await call('get_context', { taskId: task.id });
  assert.equal(context.task.status, 'AWAITING_APPROVAL', 'CONTROL must wait for approval');
  board = new WebSocket(`ws://127.0.0.1:${info.port}/ws`);
  await once(board, 'open');
  // CQ-F MODIFY_RAIL prop-5e7763ed (human-approved 2026-10-25): revision-less human plan approval is deleted.
  board.send(JSON.stringify({
    type: 'APPROVE_TASK', payload: { taskId: task.id, expectedPlanRevision: context.servedContext.planRevision },
  }));
  await until(async () => {
    context = await call('get_context', { taskId: task.id });
    return context.task.status === 'WORKING';
  }, 'board approval');
  const doctor = execFileSync(process.execPath, [daemonEntry, 'doctor', '--project', project],
    { env, windowsHide: true, timeout: 15_000, encoding: 'utf8' });
  assert.ok(doctor.length > 0);
  await stop();
  await start();
  rpc = connectProxy();
  const persisted = await call('get_context', { taskId: task.id });
  assert.equal(persisted.task.id, task.id);
  assert.equal(persisted.task.status, 'WORKING');
  const workerId = 'onboarding-worker';
  const worker = await call('create_team', { name: 'First worker', role: 'worker' });
  await call('join_team', { teamId: worker.team.id, workerId, workerType: 'CODEX' });
  const work = await call('claim_next_task', { workerId, statuses: ['WORKING'], taskId: task.id, workerType: 'CODEX' });
  assert.deepEqual(work.launch, launch, 'The approved plan and worker claim must agree after restart');
  console.log('PASS onboarding: fresh init, health, MCP, epic/task, architect claim, plan approval, doctor, restart persistence, worker model and effort');
} catch (error) {
  console.error('Fixture daemon/proxy diagnostics:', diagnostics || '(none)');
  throw error;
} finally {
  await stop();
  assert.equal(path.dirname(scratch), path.resolve(os.tmpdir()));
  assert.ok(path.basename(scratch).startsWith('moe-onboarding-'));
  fs.rmSync(scratch, { recursive: true, force: true });
}
