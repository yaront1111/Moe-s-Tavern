// The Excellence role with the real launcher, and with the daemon and the proxy from the dist folders of this checkout.
// Only claude is fake. `node <this file> cli` stands in for it: it does the FAKE_STEPS of its seat.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const win = process.platform === 'win32';
const source = fileURLToPath(import.meta.url);
const root = path.resolve(source, '../../..');
const daemon = path.join(root, 'packages/moe-daemon/dist/index.js');
const proxy = path.join(root, 'packages/moe-proxy/dist/index.js');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); // Windows PowerShell 5.1 writes a BOM

// One proxy process per call. A refusal is returned, not thrown.
function call({ command, args, env }, base, tool, input) {
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'moe.' + tool, arguments: input } };
  const { stdout, stderr } = spawnSync(command, args,
    { env: { ...base, ...env }, input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 60_000 });
  assert.ok(stdout, `no reply to moe.${tool}: ${stderr}`);
  const { error, result } = JSON.parse(stdout);
  return error ?? JSON.parse(result.content[0].text);
}

function shell(line) {
  const [engine, ...args] = win
    ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', line + '; exit $LASTEXITCODE']
    : ['/bin/bash', '-c', line];
  return execFileSync(engine, args, { encoding: 'utf8', timeout: 60_000 });
}

function fakeCli(args) {
  const { FAKE_STEPS, FAKE_SEEN, MOE_WORKER_ID } = process.env;
  const at = args.indexOf('--mcp-config');
  const { moe } = json(at < 0 ? '.mcp.json' : args[at + 1]).mcpServers;
  const worker = json(`.moe/workers/${MOE_WORKER_ID}.json`);
  const team = json(`.moe/teams/${worker.teamId}.json`);
  const results = JSON.parse(FAKE_STEPS).map(step => Array.isArray(step) ? call(moe, process.env, ...step) : shell(step));
  fs.writeFileSync(FAKE_SEEN, JSON.stringify({ prompt: args.at(-1), proxy: moe.args, worker, team, results }));
}

function seedProject(project, env) {
  const git = (...args) => execFileSync('git', args, { cwd: project, env });
  const files = {
    '.gitignore': '.moe/\n.mcp.json\n',
    'moe-toolbox.json': JSON.stringify({ protocol: 1, commands: [{ id: 'report', purpose: 'Print the report of one area', run: 'node report.cjs <area>' }] }),
    'report.cjs': `const [area] = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.FAKE_RUNS, area + '\\n');
console.log('report of ' + area);
`,
  };
  fs.mkdirSync(project);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(project, name), text);
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@test.invalid', 'commit', '-qm', 'seed');
}

async function startDaemon(t, dir, project, env) {
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(closed => listener.close(closed));
  const child = spawn(process.execPath, [daemon, 'init', '--project', project, '--port', String(port)],
    { env, stdio: ['ignore', 'inherit', 'inherit'] });
  const ended = once(child, 'exit');
  t.after(async () => {
    spawnSync(process.execPath, [daemon, 'stop', '--project', project], { env, timeout: 30_000 });
    child.kill(); // stop does not reach a daemon that is not ready
    await ended;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  // The daemon writes this file when it is ready.
  for (let i = 0; !fs.existsSync(path.join(project, '.moe/daemon.json')); i++) {
    assert.ok(child.exitCode === null && i < 600, 'the daemon did not start');
    await sleep(100);
  }
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-excellence-'));
  const project = path.join(dir, 'project');
  const inherited = Object.entries(process.env).filter(([key]) => !/^(MOE_|FAKE_|GIT_|CLAUDE|PSMODULEPATH$)/i.test(key));
  // FAKE_RUNS is outside the project: a new file in there would change the source, and so the key of the saved result.
  const env = {
    ...Object.fromEntries(inherited), HOME: dir, USERPROFILE: dir, LOG_LEVEL: 'error',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER: '1', MOE_ACCOUNT_ROTATION: 'off', MOE_DISABLE_HEARTBEAT: '1',
    FAKE_CLI: path.join(dir, win ? 'claude.ps1' : 'claude'), FAKE_SCRIPT: source, FAKE_RUNS: path.join(dir, 'runs'),
  };
  fs.writeFileSync(env.FAKE_CLI, win ? '& node $env:FAKE_SCRIPT cli @args\nexit $LASTEXITCODE\n'
    : '#!/bin/sh\nexec node "$FAKE_SCRIPT" cli "$@"\n', { mode: 0o755 });
  seedProject(project, env);
  await startDaemon(t, dir, project, env);
  const moe = (tool, input) => call({ command: process.execPath, args: [proxy], env: { MOE_PROJECT_PATH: project } }, env, tool, input);
  return { dir, project, env, moe };
}

// Runs one seat to its end and returns what its CLI saw.
async function runSeat({ dir, project, env }, role, steps) {
  const FAKE_SEEN = path.join(dir, role + '.json');
  const { FAKE_CLI } = env;
  const [engine, ...args] = win
    ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/moe-agent.ps1'),
      '-Role', role, '-WorkerId', role + '-e2e', '-Project', project, '-Command', FAKE_CLI, '-NoStartDaemon', '-NoLoop']
    : ['/bin/bash', path.join(root, 'scripts/moe-agent.sh'),
      '--role', role, '--worker-id', role + '-e2e', '--project', project, '--command', FAKE_CLI, '--no-start-daemon', '--no-loop'];
  const { stdout, stderr } = await promisify(execFile)(engine, args,
    { cwd: project, env: { ...env, FAKE_SEEN, FAKE_STEPS: JSON.stringify(steps) }, timeout: 150_000 });
  assert.ok(fs.existsSync(FAKE_SEEN), stdout + stderr);
  const seen = json(FAKE_SEEN);
  assert.equal(path.resolve(seen.proxy[0]), proxy);
  return seen;
}

if (process.argv[2] === 'cli') fakeCli(process.argv.slice(3));
else test('Excellence end to end', async t => {
  const f = await fixture(t);
  const { epic } = f.moe('create_epic', { title: 'Reports' });
  const { task: waiting } = f.moe('create_task', { epicId: epic.id, title: 'Plan the report', status: 'PLANNING' });
  const search = ['toolbox', { action: 'search', query: 'report' }];
  const found = { id: 'report', purpose: 'Print the report of one area', run: 'moe-tool report', command: 'node report.cjs <area>' };
  const runReport = "moe-tool report 'a b'";

  await t.test('an Excellence seat finds the shared command, files a BACKLOG task and claims nothing', async () => {
    const { prompt, worker, team, results: [listed, created, claim] } = await runSeat(f, 'excellence', [
      search,
      ['create_task', { epicId: epic.id, title: 'Share the report', status: 'WORKING', createdBy: 'HUMAN' }],
      ['claim_next_task', { statuses: ['PLANNING'] }],
    ]);
    assert.match(prompt, /You are the Excellence agent, workerId=excellence-e2e\..* the last 7 days\./);
    assert.equal(worker.id, 'excellence-e2e');
    assert.equal(team.name, 'Excellence');
    assert.deepEqual(listed.commands, [found]);
    assert.equal(created.task.status, 'BACKLOG');
    assert.equal(created.task.createdBy, 'EXCELLENCE');
    assert.equal(claim.data?.codeName, 'NOT_ALLOWED');
    const { task } = f.moe('get_context', { taskId: waiting.id });
    assert.equal(task.status, 'PLANNING');
    assert.equal(task.assignedWorkerId, null);
  });

  await t.test('an architect seat runs the shared command with moe-tool', async () => {
    const { worker, results: [output] } = await runSeat(f, 'architect', [runReport]);
    assert.equal(worker.currentTaskId, waiting.id);
    assert.match(output, /^passed \(exit 0, \d+ ms\)\r?\nreport of a b\r?\n/);
  });

  await t.test('a governor seat gets the saved result without a second run', async () => {
    const { results: [listed, output] } = await runSeat(f, 'governor', [search, runReport]);
    const [{ last, ...command }] = listed.commands;
    assert.deepEqual(command, found);
    assert.equal(last.outcome, 'passed');
    assert.equal(last.workerId, 'architect-e2e');
    assert.deepEqual(last.args, ['a b']);
    assert.equal(last.text, 'report of a b');
    assert.match(output, /^passed \(exit 0, \d+ ms; saved result from architect-e2e at [^;]+; --fresh .+\)\r?\nreport of a b\r?\n/);
    assert.equal(fs.readFileSync(f.env.FAKE_RUNS, 'utf8'), 'a b\n');
  });
});
